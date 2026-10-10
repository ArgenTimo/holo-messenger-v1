import express from 'express'
import multer from 'multer'
import compression from 'compression'
import QRCode from 'qrcode'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Config } from './config'
import { Store, type MessageRecord } from './store'
import { Queue, CANCELLED } from './queue'
import { sweep, isExpired, expire, LIFE } from './lifecycle'
import { RateLimiter, clientAddress, isPrivateAddress, limitKey } from './limits'
import { CARD, silhouetteCard, genericCard } from './card'
import { Accounts } from './accounts'
import { Entitlements } from './entitlements'
import { makeVerifier } from './store-verify'
import { registerV2, bearer } from './api-v2'
import { registerInternal } from './internal-api'
import { Social } from './social'
import { EventBus } from './events'
import { registerSocial } from './api-social'
import { productsFor, type Feature } from '../shared/catalog'
import { timingSafeEqual } from 'node:crypto'
import { ProxyUrlStrategy, type FileUrlStrategy } from './file-url'
import { newDeleteKey, newId, newToken, ID_RE, TOKEN_RE } from './tokens'
import { DEFAULT_EFFECT, PRESETS, isEffectId, validateEffectParams, type EffectParams } from '../shared/effects'
import { HEIGHT_RANGE, LIFT_RANGE, DEFAULT_HEIGHT_M, SHAPES, SHAPE_VIEW_RANGE, DEFAULT_SHAPE_VIEW, isShape, type Lifetime, type Mode, type Shape, type ShapeView } from '../shared/manifest'
import { sniffContainer, untrustedInput } from '../worker/sniff'
import { probeArgs, measureDuration } from '../worker/ffmpeg'
import { checkGpu, availableQualities } from '../worker/models'
import { QUALITIES, isQuality, type Quality } from '../shared/quality'
import { SUBJECTS, isSubject, type Subject } from '../shared/subject'
import { pickLang, parseAcceptLanguage, isRtl, isLang, type Lang } from '../shared/locales'
import { MIN_DURATION_S, MAX_DURATION_S } from '../worker/pipeline'

const CLIENT_DIR = resolve('dist/client')

const LOCALE_DIR = resolve('src/client/i18n/locales')
const locales = new Map<string, Record<string, string>>()
/** Словарь интерфейса (те же файлы, что у страниц); нет файла — пусто, и возьмётся английский */
function locale(lang: Lang): Record<string, string> {
  if (!locales.has(lang)) {
    try { locales.set(lang, JSON.parse(readFileSync(join(LOCALE_DIR, `${lang}.json`), 'utf8'))) } catch { locales.set(lang, {}) }
  }
  return locales.get(lang)!
}

const SENDER_NAME_MAX = 40

/** Страница 404 получателя: всё внутри (без сторонних ресурсов, docs/09), тема — по системе */
const NOT_FOUND_CSS = `:root{--bg:#07090d;--text:#eef3f8;--muted:#8d99a8;--accent:#5ec8ff;--ink:#04121c;color-scheme:dark}@media(prefers-color-scheme:light){:root{--bg:#f3f5f8;--text:#0e1621;--muted:#566272;--accent:#0b84d0;--ink:#fff;color-scheme:light}}html,body{margin:0;min-height:100%;background:var(--bg);color:var(--text);font:16px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}main{max-width:420px;margin:0 auto;padding:18vh 20px 40px;display:grid;gap:16px;justify-items:center;text-align:center}.coin{width:96px;height:96px;border-radius:50%;background:radial-gradient(circle at 50% 40%,#bfeeff 0 12%,#2a3038 14% 62%,#7fd8ff 64% 66%,#2a3038 68%);box-shadow:0 0 50px rgba(94,200,255,.35);opacity:.6}h1{font-size:22px;margin:8px 0 0}p{margin:0;color:var(--muted)}.cta{display:inline-block;margin-top:8px;padding:14px 26px;border-radius:999px;background:var(--accent);color:var(--ink);font-weight:600;text-decoration:none}.pitch{font-size:14px}`

export function createApp(cfg: Config) {
  const store = new Store(cfg.storage)
  const queue = new Queue(store, cfg.workerDelayMs, { local: cfg.localWorker, leaseMs: cfg.leaseMs })
  // аккаунты и права — основа мобильного приложения (docs/mobile); веб работает и без аккаунта
  const accounts = new Accounts(cfg.storage)
  const ents = new Entitlements(cfg.storage)
  queue.recover()
  // Жизнь данных (docs/09): уборка при старте и раз в 10 минут; идущую обработку не трогаем
  const tidy = () => {
    try {
      const r = sweep(store, Date.now(), (id) => queue.isBusy(id))
      if (r.expired + r.drafts + r.records) console.log(`[life] истекло ${r.expired}, черновиков ${r.drafts}, записей ${r.records}`)
      const media = social.sweepMedia()
      if (media) console.log(`[life] неотправленных медиа ${media}`)
    } catch (e) { console.error(`[life] уборка: ${(e as Error).message}`) }
  }

  /** Опубликованное по токену, если не истекло; истёкшее удаляется прямо здесь, не дожидаясь уборки */
  const live = (token: string) => {
    const r = TOKEN_RE.test(token) ? store.byTokenRead(token) : undefined
    if (r && isExpired(r)) { expire(store, r); return undefined }
    return r
  }
  const files: FileUrlStrategy = new ProxyUrlStrategy()

  const app = express()
  app.disable('x-powered-by')
  app.set('etag', false)
  // страницы — одним файлом ~650 КБ (vite.config.ts): по мобильной сети — сжатыми; видео не сжимается (не текст)
  app.use(compression())
  // внешние воркеры на других машинах (арендованные GPU): только если заданы их токены
  if (cfg.workerTokens.length) registerInternal(app, { tokens: cfg.workerTokens, queue, store, leaseMs: cfg.leaseMs, tmpDir: join(cfg.storage, 'incoming'), maxBundleMb: 200 })
  const v2 = registerV2(app, {
    cfg: { adminToken: cfg.adminToken, referralGrant: cfg.referralGrant, referralMax: cfg.referralMax, accountsPerHour: cfg.accountsPerHour, limitLan: cfg.limits.lan, enforced: cfg.monetization === 'on', testPurchases: cfg.storeVerifier === 'fake' },
    accounts, ents, verifier: makeVerifier(cfg.storeVerifier),
    hidden: (viewer, target) => social.blockedBetween(viewer, target),
  })
  // общение: друзья, беседы, сообщения, события (docs/mobile/04)
  const social = new Social(cfg.storage)
  const events = new EventBus()
  const sock = registerSocial(app, {
    accounts, social, events, store, publicUrl: (t) => `${cfg.publicBaseUrl}/m/${t}`, maxMediaMb: 25, adminToken: cfg.adminToken, limitLan: cfg.limits.lan,
    // удаление аккаунта: его голо-сообщения — физически (идущие — отменить), права — прочь
    onDeleteAccount: (id) => {
      for (const r of store.all()) {
        if (r.author_account !== id || r.deleted_at) continue
        if (queue.isBusy(r.id)) queue.cancel(r.id)
        expire(store, { ...r, published: true }, Date.now())
      }
      ents.removeAll(id)
    },
  })
  queue.onFinish = (id, status) => { try { sock.holoFinished(id, status) } catch (e) { console.error(`[social] голо готово: ${(e as Error).message}`) } }
  tidy() // уборка — после того, как есть и сообщения, и общение
  setInterval(tidy, 10 * 60_000).unref()

  /** Права: при включённой монетизации закрытое — 402 locked с тем, что открывает (docs/mobile/06). Проверка — здесь, не в интерфейсе */
  function lockedOrNull(req: express.Request, want: Feature[]): Feature[] {
    if (cfg.monetization !== 'on') return []
    const acc = accounts.byToken(bearer(req))
    return want.filter((f) => !ents.has(acc?.id, f))
  }
  function failLocked(fail: Fail, features: Feature[]) {
    fail(402, { error: 'закрыто: нужна покупка или выдача', code: 'locked', features, products: [...new Set(features.flatMap(productsFor))] })
  }
  const A = cfg.app
  /** Приложение в магазинах: баннер iOS (сам предлагает установить/открыть) и данные для кнопок на заставке */
  function appMeta(token: string, esc: (x: string) => string): string {
    if (!A.iosUrl && !A.androidUrl) return ''
    const url = `${cfg.publicBaseUrl}/m/${token}`
    return (A.iosId ? `<meta name="apple-itunes-app" content="app-id=${esc(A.iosId)}, app-argument=${esc(url)}">` : '') +
      `<meta name="holo-app" content="${esc(JSON.stringify({ ios: A.iosUrl, android: A.androidUrl, androidPackage: A.androidPackage }))}">`
  }

  /** Автор смотрит своё сколько угодно: once одноразовое только для получателя (docs/mobile/01) */
  function isAuthor(req: express.Request, r: MessageRecord): boolean {
    const key = req.get('x-holo-author') ?? ''
    if (key && key.length === r.delete_key.length && timingSafeEqual(Buffer.from(key), Buffer.from(r.delete_key))) return true
    const acc = accounts.byToken(bearer(req))
    return !!acc && acc.id === r.author_account
  }

  /**
   * Одноразовое, отправленное в беседу: кто его сейчас может смотреть. Участник из получателей, всё ещё в беседе,
   * и его час после первого просмотра не прошёл. Нет — ответ отказом и undefined.
   */
  function chatOnceViewer(req: express.Request, res: express.Response, r: MessageRecord): string | undefined {
    const deny = (status: number, code: string, error: string) => void res.status(status).set('Cache-Control', 'no-store').json({ error, code })
    const acc = accounts.byToken(bearer(req))
    const conv = r.audience_chat ? social.conversation(r.audience_chat) : undefined
    if (!acc || !r.audience!.includes(acc.id) || (r.audience_chat && !(conv && social.member(conv, acc.id)))) {
      return deny(403, 'members_only', 'одноразовое сообщение беседы — откройте в приложении')
    }
    const seen = r.viewers?.[acc.id]
    if (seen && Date.now() - Date.parse(seen) >= LIFE.onceAfterView) return deny(410, 'viewed', 'вы уже посмотрели это одноразовое сообщение')
    return acc.id
  }

  // GPU для моделей: проверяется при старте; без неё сообщения собираются на запасном пути
  let gpu: boolean | 'не проверялось' = 'не проверялось'
  if (cfg.segmentation === 'rvm' || cfg.depth === 'sapiens') {
    void checkGpu().then((g) => {
      gpu = g
      if (!g) console.warn('[server] ВНИМАНИЕ: модели без GPU (CUDA недоступна) — сообщения пойдут на запасном пути. Драйвер NVIDIA обновился без перезагрузки? Перезагрузите компьютер.')
    })
  }

  app.get('/api/v1/health', (_req, res) => {
    res.json({ ok: true, public_base_url: cfg.publicBaseUrl, segmentation: cfg.segmentation, depth: cfg.depth, gpu, qualities: cfg.depth === 'sapiens' ? availableQualities() : ['standard'] })
  })

  // ---------- POST /api/v1/messages ----------
  const upload = multer({ dest: store.uploadsDir, limits: { fileSize: cfg.maxUploadMb * 1024 * 1024, files: 1, fields: 24 } })
  const publicUrl = (token: string) => `${cfg.publicBaseUrl}/m/${token}`

  const withUpload = (handler: (req: express.Request, res: express.Response) => Promise<void>, kind?: 'message' | 'draft'): express.RequestHandler => (req, res, next) => {
    // уже за лимитом — отказ до приёма файла (засчитывает потом gate, после разбора формы)
    if (kind && overLimitBeforeUpload(req, res, kind)) return
    upload.single('video')(req, res, (err: unknown) => {
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({ error: `файл больше ${cfg.maxUploadMb} МБ` })
        return
      }
      if (err) return next(err)
      handler(req, res).catch(next).finally(() => releaseSlot(res))
    })
  }

  // ---------- лимиты по адресу (docs/09) ----------
  const L = cfg.limits
  const messageLimit = new RateLimiter({ hour: L.hour, day: L.day })
  const draftLimit = new RateLimiter({ hour: L.draftsHour, day: L.draftsDay })
  const ultraLimit = new RateLimiter({ hour: L.ultraDay, day: L.ultraDay })
  const jobOwner = new Map<string, string>() // id обработки → адрес, только в памяти
  /** Можно ли этому адресу ещё одно сообщение/черновик. Нельзя — 429 уже отправлен, вернёт null. */
  // Места под задачи, которые ещё не в очереди: между проверкой и постановкой в очередь — проверка видео (ffprobe),
  // и одновременные запросы иначе проходили все (проверка безопасности, 2026-10-10). Место берётся в gate,
  // отдаётся, когда задача встала в очередь (её считает очередь) или обработчик закончил — по его ходу, а не по
  // соединению: обрыв соединения после загрузки раньше освобождал место, а обработчик всё равно ставил задачу.
  interface Slot { addr: string; ultra: boolean }
  const slots = new Set<Slot>()
  const holdSlot = (req: express.Request, slot: Slot) => {
    slots.add(slot)
    req.res!.locals.slot = slot
  }
  /** Задача встала в очередь (дальше её считает очередь) или обработчик закончил */
  const releaseSlot = (res: express.Response) => { if (res.locals.slot) slots.delete(res.locals.slot) }

  function gate(req: express.Request, fail: Fail, kind: 'message' | 'draft', makesJob: boolean, ultra = false): string | null {
    // «Ультра» держит единственную очередь GPU до получаса: на сервере одна за раз — для всех, и для своей сети
    if (makesJob && ultra && queue.ultraCount() + [...slots].filter((s) => s.ultra).length >= 1) {
      fail(429, { error: 'сейчас уже считается «Ультра» — попробуйте позже или выберите «Максимум»', code: 'ultra_busy' })
      return null
    }
    const ip = clientAddress(req.socket.remoteAddress, req.get('x-forwarded-for'))
    if (!L.lan && isPrivateAddress(ip)) {
      if (makesJob) holdSlot(req, { addr: ip, ultra })
      return ip
    }
    const addr = limitKey(ip)
    if (makesJob) {
      let active = [...slots].filter((s) => s.addr === addr).length
      for (const [id, a] of jobOwner) if (a === addr) { if (queue.isBusy(id)) active++; else jobOwner.delete(id) }
      if (active >= L.active) { fail(429, { error: 'уже обрабатываются ваши сообщения — дождитесь их', code: 'busy' }); return null }
    }
    if (makesJob && ultra) {
      const u = ultraLimit.take(addr)
      if (!u.ok) {
        ;(fail as FailWithHeaders)(429, { error: `«Ультра» с вашего адреса — не чаще ${L.ultraDay} в сутки`, code: 'rate_limited', retry_after_s: u.retryAfterS }, { 'Retry-After': String(u.retryAfterS) })
        return null
      }
    }
    const r = (kind === 'message' ? messageLimit : draftLimit).take(addr)
    if (!r.ok) {
      ;(fail as FailWithHeaders)(429, { error: `слишком много с вашего адреса — попробуйте через ${Math.ceil(r.retryAfterS / 60)} мин`, code: 'rate_limited', retry_after_s: r.retryAfterS }, { 'Retry-After': String(r.retryAfterS) })
      return null
    }
    if (makesJob) holdSlot(req, { addr, ultra })
    return addr
  }

  function overLimitBeforeUpload(req: express.Request, res: express.Response, kind: 'message' | 'draft'): boolean {
    const ip = clientAddress(req.socket.remoteAddress, req.get('x-forwarded-for'))
    if (!L.lan && isPrivateAddress(ip)) return false
    const r = (kind === 'message' ? messageLimit : draftLimit).peek(limitKey(ip))
    if (r.ok) return false
    res.set({ 'Retry-After': String(r.retryAfterS), Connection: 'close' })
    res.status(429).json({ error: `слишком много с вашего адреса — попробуйте через ${Math.ceil(r.retryAfterS / 60)} мин`, code: 'rate_limited', retry_after_s: r.retryAfterS })
    return true
  }

  type Fail = (status: number, body: object) => void
  type FailWithHeaders = (status: number, body: object, headers?: Record<string, string>) => void
  const failer = (req: express.Request, res: express.Response): Fail => ((status: number, body: object, headers?: Record<string, string>) => {
    if (req.file?.path) rmSync(req.file.path, { force: true })
    if (headers) res.set(headers)
    res.status(status).json(body)
  }) as FailWithHeaders

  const parseHeight = (b: Record<string, string>, errors: string[]) => {
    const height = b.height_m === undefined || b.height_m === '' ? DEFAULT_HEIGHT_M : Number(b.height_m)
    if (!Number.isFinite(height) || height < HEIGHT_RANGE[0] || height > HEIGHT_RANGE[1]) errors.push(`height_m: ${HEIGHT_RANGE[0]}–${HEIGHT_RANGE[1]}`)
    return height
  }

  const parseShape = (b: Record<string, string>, errors: string[]): Shape => {
    if (b.shape === undefined || b.shape === '') return 'silhouette'
    if (!isShape(b.shape)) { errors.push(`shape: ${SHAPES.join(' | ')}`); return 'silhouette' }
    if (b.shape !== 'silhouette' && b.mode === 'volumetric') errors.push('shape: форма — только для плоского режима')
    return b.shape
  }

  const parseShapeView = (b: Record<string, string>, errors: string[]): ShapeView => {
    const num = (k: string, def: number, [lo, hi]: readonly [number, number]) => {
      const v = b[k] === undefined || b[k] === '' ? def : Number(b[k])
      if (!Number.isFinite(v) || v < lo || v > hi) { errors.push(`${k}: ${lo}–${hi}`); return def }
      return v
    }
    return {
      x: num('shape_x', DEFAULT_SHAPE_VIEW.x, SHAPE_VIEW_RANGE.offset),
      y: num('shape_y', DEFAULT_SHAPE_VIEW.y, SHAPE_VIEW_RANGE.offset),
      zoom: num('shape_zoom', DEFAULT_SHAPE_VIEW.zoom, SHAPE_VIEW_RANGE.zoom),
    }
  }

  const parseQuality = (b: Record<string, string>, errors: string[]): Quality => {
    if (b.quality === undefined || b.quality === '' || b.quality === 'standard') return 'standard'
    if (!isQuality(b.quality)) { errors.push(`quality: ${QUALITIES.join(' | ')}`); return 'standard' }
    if (b.mode !== 'volumetric') errors.push('quality: качество — только для объёмного режима')
    else if (!availableQualities().includes(b.quality)) errors.push(`quality: ${b.quality} недоступно — нет весов модели`)
    return b.quality
  }

  /** что вырезать: по умолчанию auto (не пишется в запись) */
  const parseSubject = (b: Record<string, string>, errors: string[]): Subject | undefined => {
    if (b.subject === undefined || b.subject === '' || b.subject === 'auto') return undefined
    if (!isSubject(b.subject)) { errors.push(`subject: ${SUBJECTS.join(' | ')}`); return undefined }
    return b.subject
  }

  const parseFrameZoom = (b: Record<string, string>, errors: string[]) => {
    const z = b.frame_zoom === undefined || b.frame_zoom === '' ? 0 : Number(b.frame_zoom)
    if (!Number.isFinite(z) || z < 0 || z > 1) { errors.push('frame_zoom: 0–1 (0 — весь кадр, 1 — заполнение)'); return 0 }
    return z
  }

  const parseLift = (b: Record<string, string>, errors: string[]) => {
    const lift = b.lift_m === undefined || b.lift_m === '' ? 0 : Number(b.lift_m)
    if (!Number.isFinite(lift) || lift < LIFT_RANGE[0] || lift > LIFT_RANGE[1]) errors.push(`lift_m: ${LIFT_RANGE[0]}–${LIFT_RANGE[1]}`)
    return lift
  }

  /** Проверка загруженного видео. true — годится; иначе ответ уже отправлен. */
  async function acceptVideo(tmp: string, fail: Fail): Promise<boolean> {
    // для проверок: медленная проверка видео (как HOLO_WORKER_DELAY_MS — медленный воркер); по умолчанию 0
    if (cfg.acceptDelayMs) await new Promise((r) => setTimeout(r, cfg.acceptDelayMs))
    // Тип — по содержимому (docs/09). Ни расширение, ни Content-Type не учитываются.
    const container = sniffContainer(tmp)
    if (!container) { fail(415, { error: 'неподдерживаемый тип файла: нужен webm или mp4', code: 'unsupported' }); return false }
    const probeOpts = { signal: AbortSignal.timeout(10_000) }
    const input = untrustedInput(tmp, container)
    const info = await probeArgs(input, probeOpts).catch(() => undefined)
    if (!info?.video) { fail(415, { error: 'файл не читается как видео', code: 'not_video' }); return false }
    if (!info.audio) { fail(422, { errors: ['video: в записи нет звука'], code: 'no_audio' }); return false }
    const duration = await measureDuration(input, info, probeOpts).catch(() => 0)
    if (duration < MIN_DURATION_S - 0.25 || duration > MAX_DURATION_S + 0.5) {
      fail(422, { errors: [`video: длительность ${duration.toFixed(1)} с, допустимо ${MIN_DURATION_S}–${MAX_DURATION_S} с`], code: 'duration' })
      return false
    }
    return true
  }

  function newRecord(fields: Pick<MessageRecord, 'mode' | 'effect' | 'lifetime' | 'height_m'> & { lift_m?: number; shape?: Shape; shape_view?: ShapeView; quality?: Quality; frame_zoom?: number; subject?: Subject; published: boolean; lang?: Lang; sender_name?: string; author_account?: string }): MessageRecord {
    let token = newToken()
    while (store.tokenTaken(token)) token = newToken()
    return { id: newId(), token, delete_key: newDeleteKey(), status: 'queued', progress: 0, created_at: new Date().toISOString(), views: 0, ...fields }
  }

  const sent = (res: express.Response, rec: MessageRecord) =>
    // Ссылка выдаётся сразу, до окончания обработки (docs/08)
    res.status(202).json({ id: rec.id, status: rec.status, token: rec.token, url: publicUrl(rec.token), qr_url: `/api/v1/messages/${rec.id}/qr`, delete_key: rec.delete_key })

  app.post('/api/v1/messages', withUpload(async (req, res) => {
    const tmp = req.file?.path
    const fail = failer(req, res)
    const b = req.body ?? {}
    const addr = gate(req, fail, 'message', !b.preview_id, !b.preview_id && b.quality === 'ultra')
    if (addr === null) return
    const errors: string[] = []
    // язык отправителя — для карточки ссылки; строго по списку языков
    const lang = b.lang === undefined || b.lang === '' ? undefined : isLang(b.lang) ? b.lang : (errors.push('lang: неизвестный язык'), undefined)
    // имя — что ввёл человек: без управляющих символов и пробелов по краям, не длиннее 40; показывается как текст
    const sender_name = typeof b.sender_name === 'string' ? b.sender_name.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim() : ''
    if (sender_name.length > SENDER_NAME_MAX) errors.push(`sender_name: не длиннее ${SENDER_NAME_MAX} символов`)
    const named = sender_name ? { sender_name } : {}
    if (b.mode !== 'flat' && b.mode !== 'volumetric') errors.push('mode: flat | volumetric')
    if (!isEffectId(b.effect_id)) errors.push('effect_id: неизвестный эффект')
    let params: unknown
    try { params = JSON.parse(b.effect ?? '') } catch { errors.push('effect: не JSON') }
    if (params !== undefined) errors.push(...validateEffectParams(params))
    if (!['once', 'days_7', 'days_30'].includes(b.lifetime)) errors.push('lifetime: once | days_7 | days_30')
    const height = parseHeight(b, errors)
    const lift = parseLift(b, errors)
    const shape = parseShape(b, errors)
    const shape_view = parseShapeView(b, errors)
    // качество считается при обработке: у публикации черновика оно уже выбрано при его создании
    const quality = b.preview_id === undefined ? parseQuality(b, errors) : undefined
    const frame_zoom = b.preview_id === undefined ? parseFrameZoom(b, errors) : undefined
    const subject = b.preview_id === undefined ? parseSubject(b, errors) : undefined
    if (!errors.length) {
      const locked = lockedOrNull(req, [`effect:${b.effect_id}` as Feature, ...(quality ? [`quality:${quality}` as Feature] : [])])
      if (locked.length) return failLocked(fail, locked)
    }
    const author = accounts.byToken(bearer(req))
    const authored = author ? { author_account: author.id } : {}

    // Публикация черновика: бандл уже строится или готов, эффект накладывается на просмотре (решение 1)
    if (b.preview_id !== undefined) {
      const draft = typeof b.preview_id === 'string' && ID_RE.test(b.preview_id) ? store.read(b.preview_id) : undefined
      if (!draft) errors.push('preview_id: черновик не найден')
      else if (draft.mode !== b.mode) errors.push('preview_id: черновик построен в другом режиме')
      if (errors.length) return fail(422, { errors })
      if (draft!.published !== false) return fail(409, { error: 'этот черновик уже отправлен' })
      if (draft!.status === 'failed') return fail(422, { errors: [`preview_id: ${draft!.reason ?? 'обработка не удалась'}`] })
      const rec = store.update(draft!.id, { published: true, published_at: new Date().toISOString(), effect: { id: b.effect_id, params: params as EffectParams }, lifetime: b.lifetime as Lifetime, height_m: height, lift_m: lift, shape, shape_view, ...(lang ? { lang } : {}), ...named, ...authored })!
      if (author) v2.rewardReferral(author.id)
      return void sent(res, rec)
    }

    if (!tmp) errors.push('video: обязательно')
    if (errors.length) return fail(422, { errors })
    if (!(await acceptVideo(tmp!, fail))) return
    const rec = newRecord({ mode: b.mode as Mode, effect: { id: b.effect_id, params: params as EffectParams }, lifetime: b.lifetime as Lifetime, height_m: height, lift_m: lift, shape, shape_view, quality, frame_zoom, ...(subject ? { subject } : {}), published: true, ...(lang ? { lang } : {}), ...named, ...authored })
    renameSync(tmp!, store.sourcePath(rec.id))
    store.write(rec)
    queue.push(rec.id)
    jobOwner.set(rec.id, addr)
    releaseSlot(res)
    if (author) v2.rewardReferral(author.id) // приглашённый «состоялся»
    sent(res, rec)
  }, 'message'))

  // ---------- черновик: объём строится до отправки, отправитель видит результат ----------
  app.post('/api/v1/previews', withUpload(async (req, res) => {
    const tmp = req.file?.path
    const fail = failer(req, res)
    const b = req.body ?? {}
    const addr = gate(req, fail, 'draft', true, b.quality === 'ultra')
    if (addr === null) return
    const errors: string[] = []
    if (b.mode !== 'flat' && b.mode !== 'volumetric') errors.push('mode: flat | volumetric')
    const height = parseHeight(b, errors)
    const quality = parseQuality(b, errors)
    {
      const locked = errors.length ? [] : lockedOrNull(req, [`quality:${quality ?? 'standard'}` as Feature])
      if (locked.length) return failLocked(fail, locked)
    }
    const frame_zoom = parseFrameZoom(b, errors)
    const subject = parseSubject(b, errors)
    if (!tmp) errors.push('video: обязательно')
    if (errors.length) return fail(422, { errors })
    if (!(await acceptVideo(tmp!, fail))) return
    const rec = newRecord({ mode: b.mode as Mode, effect: { id: DEFAULT_EFFECT, params: PRESETS[DEFAULT_EFFECT] }, lifetime: 'days_7', height_m: height, quality, frame_zoom, ...(subject ? { subject } : {}), published: false })
    renameSync(tmp!, store.sourcePath(rec.id))
    store.write(rec)
    queue.push(rec.id)
    jobOwner.set(rec.id, addr)
    releaseSlot(res)
    res.status(202).json({ id: rec.id, status: rec.status })
  }, 'draft'))

  // Студия отменяет черновики, которые человек уже не смотрит: очередь одна, выбранное не должно ждать ненужное
  app.delete('/api/v1/previews/:id', (req, res) => {
    const id = String(req.params.id)
    const r = ID_RE.test(id) ? store.read(id) : undefined
    if (!r || r.published !== false) return void res.status(404).json({ error: 'черновик не найден' })
    if (r.status === 'queued' || r.status === 'processing') {
      queue.cancel(id)
      store.update(id, { status: 'failed', reason: CANCELLED, reason_code: 'cancelled' })
      rmSync(store.sourcePath(id), { force: true })
    }
    rmSync(store.bundleDir(id), { recursive: true, force: true })
    res.status(204).end()
  })

  // ---------- статус и QR ----------
  const byId = (req: express.Request, res: express.Response) => {
    const id = String(req.params.id)
    const r = ID_RE.test(id) ? store.read(id) : undefined
    if (!r) res.status(404).json({ error: 'сообщение не найдено' })
    return r
  }

  app.get('/api/v1/messages/:id/status', (req, res) => {
    const r = byId(req, res)
    if (!r) return
    res.set('Cache-Control', 'no-store').json({ id: r.id, status: r.status, progress: r.progress, ...(r.status === 'failed' ? { reason: r.reason, reason_code: r.reason_code } : {}) })
  })

  app.get('/api/v1/messages/:id/qr', async (req, res) => {
    const r = byId(req, res)
    if (!r) return
    if (r.published === false) return void res.status(404).json({ error: 'черновик ещё не отправлен' })
    const png = await QRCode.toBuffer(publicUrl(r.token), { type: 'png', width: 512, margin: 4, errorCorrectionLevel: 'M' })
    res.set('Content-Type', 'image/png').set('Cache-Control', 'no-store').send(png)
  })

  // ---------- бандл по токену ----------
  const byToken = (req: express.Request, res: express.Response) => {
    const r = live(String(req.params.token))
    if (!r) res.status(404).json({ error: 'сообщение не найдено' })
    return r
  }

  /** Манифест бандла. Эффект и высота — из записи: их выбирают и после обработки (эффект не запечён, решение 1). */
  function sendManifest(res: express.Response, r: MessageRecord, atlasUrl: string, cache: string) {
    res.set('Cache-Control', 'no-store')
    if (r.status === 'failed') return void res.status(410).json({ status: 'failed', reason: r.reason, reason_code: r.reason_code })
    if (r.status !== 'ready' || !store.hasBundle(r.id)) return void res.status(409).json({ status: r.status, progress: r.progress })
    const manifest = JSON.parse(readFileSync(join(store.bundleDir(r.id), 'manifest.json'), 'utf8'))
    manifest.atlas.url = atlasUrl
    manifest.effect = r.effect
    // рельеф — в пропорции к фигуре: высоту выбирают и после обработки
    const g = manifest.geometry
    if (g.world_height_m > 0 && r.height_m !== g.world_height_m) g.depth_scale = g.depth_scale * r.height_m / g.world_height_m
    g.world_height_m = r.height_m
    manifest.geometry.lift_m = r.lift_m ?? 0
    manifest.shape = r.shape ?? 'silhouette'
    manifest.shape_view = r.shape_view ?? DEFAULT_SHAPE_VIEW
    // поля отправителя — только из записи, что бы ни лежало в файле
    delete manifest.sender_name
    delete manifest.once
    if (r.sender_name) manifest.sender_name = r.sender_name // необязательное поле: заставка «Голограмма от …»
    if (r.lifetime === 'once') manifest.once = true // получатель должен знать, что сообщение исчезнет
    const body = JSON.stringify(manifest)
    res.set('Cache-Control', cache)
    res.set('ETag', `"${createHash('sha256').update(body).digest('hex').slice(0, 16)}"`)
    res.type('application/json').send(body)
  }

  function sendAtlas(res: express.Response, r: MessageRecord, cache: string) {
    if (r.status !== 'ready' || !store.hasBundle(r.id)) return void res.status(409).json({ status: r.status })
    // sendFile отдаёт Range/206 сам — браузер запрашивает диапазоны при перемотке
    res.sendFile(join(store.bundleDir(r.id), 'atlas.mp4'), { dotfiles: 'allow', headers: { 'Content-Type': 'video/mp4', 'Cache-Control': cache } })
  }

  const publicCache = (r: MessageRecord) => (r.lifetime === 'once' ? 'no-store' : 'max-age=3600')

  // Просмотр засчитывается на выдаче манифеста, не страницы: предпросмотр мессенджера открывает страницу сам (docs/09)
  app.get('/api/v1/bundles/:token/manifest.json', (req, res) => {
    const r = byToken(req, res)
    if (!r) return
    const ready = r.status === 'ready' && store.hasBundle(r.id)
    // одноразовое в беседе (docs/mobile/01): каждый получатель — один раз (час на перезагрузку), без аккаунта — нельзя
    if (ready && r.lifetime === 'once' && r.audience && !isAuthor(req, r)) {
      const acc = chatOnceViewer(req, res, r)
      if (!acc) return
      const now = new Date().toISOString()
      if (!r.viewers?.[acc]) store.update(r.id, { views: (r.views ?? 0) + 1, viewers: { ...r.viewers, [acc]: now }, ...(r.first_viewed_at ? {} : { first_viewed_at: now }) })
      return sendManifest(res, store.read(r.id)!, files.urlFor(r.token, 'atlas.mp4'), publicCache(r))
    }
    // просмотр записывается до ответа: после него быстрая перезагрузка видела бы старый счёт
    if (ready && !isAuthor(req, r)) store.update(r.id, { views: (r.views ?? 0) + 1, ...(r.first_viewed_at ? {} : { first_viewed_at: new Date().toISOString() }) })
    sendManifest(res, r, files.urlFor(r.token, 'atlas.mp4'), publicCache(r))
  })

  app.get('/api/v1/bundles/:token/atlas.mp4', (req, res) => {
    const r = byToken(req, res)
    if (!r) return
    // одноразовое в беседе: атлас — только тому, кто сейчас смотрит (открыл манифест, час не прошёл), и автору.
    // Иначе по токену из беседы видео скачивалось бы мимо «один раз» и без аккаунта
    if (r.lifetime === 'once' && r.audience && !isAuthor(req, r)) {
      const acc = chatOnceViewer(req, res, r)
      if (!acc) return
      if (!r.viewers?.[acc]) return void res.status(409).set('Cache-Control', 'no-store').json({ error: 'сначала манифест', code: 'not_opened' })
    }
    sendAtlas(res, r, publicCache(r))
  })

  // Черновик — по id, только отправителю (id знает только он), без кеша
  app.get('/api/v1/previews/:id/manifest.json', (req, res) => {
    const r = byId(req, res)
    // после отправки — только по токену: id виден получателю в манифесте, а одноразовость (S6) живёт на токене
    if (r?.published !== false) return void (r && res.status(404).json({ error: 'черновик уже отправлен' }))
    if (r) sendManifest(res, r, `/api/v1/previews/${r.id}/atlas.mp4`, 'no-store')
  })

  app.get('/api/v1/previews/:id/atlas.mp4', (req, res) => {
    const r = byId(req, res)
    if (r?.published !== false) return void (r && res.status(404).json({ error: 'черновик уже отправлен' }))
    if (r) sendAtlas(res, r, 'no-store')
  })

  // ---------- приложение: Universal Links (iOS) и App Links (Android) открывают /m/* в приложении ----------
  // Пока приложения нет в магазинах (не задано в настройках) — 404: телефон и не пытается
  app.get('/.well-known/apple-app-site-association', (_req, res) => {
    if (!A.iosTeamId || !A.iosBundle) return void res.status(404).end()
    res.type('application/json').json({ applinks: { details: [{ appIDs: [`${A.iosTeamId}.${A.iosBundle}`], components: [{ '/': '/m/*' }] }] } })
  })
  app.get('/.well-known/assetlinks.json', (_req, res) => {
    if (!A.androidPackage || !A.androidSha256.length) return void res.status(404).end()
    res.json([{ relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app', package_name: A.androidPackage, sha256_cert_fingerprints: A.androidSha256 } }])
  })

  // ---------- страница получателя ----------
  app.get('/m/:token', (req, res) => {
    const token = String(req.params.token)
    const r = live(token)
    res.set('X-Robots-Tag', 'noindex').set('Referrer-Policy', 'no-referrer').set('Cache-Control', 'no-store')
    if (!r) {
      // единственная страница самого сервера — на языке браузера (словари интерфейса)
      const lang = pickLang(parseAcceptLanguage(req.get('accept-language')))
      const d = { ...locale('en'), ...locale(lang) }
      const esc = (x: string) => x.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)
      // истёкшая ссылка — вход для нового человека: в стиле сервиса и с главной кнопкой «записать своё»
      return void res.status(404).type('html').send(`<!doctype html><html lang="${lang}" dir="${isRtl(lang) ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><meta name="robots" content="noindex"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(d['view.notFoundTitle'])}</title><style>${NOT_FOUND_CSS}</style></head><body><main><div class="coin" aria-hidden="true"></div><h1>${esc(d['view.notFoundTitle'])}</h1><p>${esc(d['view.notFound'])}</p><a class="cta" href="/">${esc(d['view.recordOwn'])}</a><p class="pitch">${esc(d['rec.pitch'])}</p></main></body></html>`)
    }
    const page = join(CLIENT_DIR, 'm.html')
    const html = existsSync(page)
      ? readFileSync(page, 'utf8')
      : '<!doctype html><html><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>Голо-сообщение</title></head><body>Клиент не собран: npm run build</body></html>'
    // карточка ссылки для мессенджеров (Open Graph) — на языке отправителя; картинка — абсолютной ссылкой
    const lang: Lang = r.lang ?? pickLang(parseAcceptLanguage(req.get('accept-language')))
    const d = { ...locale('en'), ...locale(lang) }
    const esc = (x: string) => x.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)
    // замены — функциями: строку-замену String.replace толкует ($' $` $& — куски исходной страницы), имя же — чужой текст
    const title = r.sender_name ? d['view.from'].replace('{name}', () => r.sender_name!) : d['meta.viewerTitle']
    const og = [
      ['og:type', 'website'], ['og:site_name', d['meta.senderTitle']], ['og:title', title], ['og:description', d['og.description']],
      ['og:image', `${cfg.publicBaseUrl}/api/v1/bundles/${token}/card.png`], ['og:image:width', String(CARD.w)], ['og:image:height', String(CARD.h)],
      ['og:locale', lang],
    ].map(([k, v]) => `<meta property="${k}" content="${esc(v)}">`).join('') +
      `<meta name="twitter:card" content="summary_large_image"><meta name="description" content="${esc(d['og.description'])}">`
    const out = html
      .replace(/<html lang="[^"]*"/, () => `<html lang="${lang}"`)
      .replace(/<title[^>]*>[^<]*<\/title>/, () => `<title data-i18n-title="meta.viewerTitle">${esc(title)}</title>`)
      .replace('</head>', () => `${og}<meta name="holo-token" content="${token}"><meta name="holo-public" content="${esc(cfg.publicBaseUrl)}">${appMeta(token, esc)}</head>`)
    res.type('html').send(out)
  })

  // Картинка карточки: силуэт в цвете эффекта (кешируется рядом с бандлом); once и неготовое — общая, без человека.
  // Просмотром не считается — её берут роботы мессенджеров.
  app.get('/api/v1/bundles/:token/card.png', async (req, res, next) => {
    try {
      const r = byToken(req, res)
      if (!r) return
      let file: string
      if (r.lifetime === 'once' || r.status !== 'ready' || !store.hasBundle(r.id)) file = await genericCard(cfg.storage)
      else {
        const m = JSON.parse(readFileSync(join(store.bundleDir(r.id), 'manifest.json'), 'utf8'))
        const p = r.effect.params
        file = await silhouetteCard(join(store.bundleDir(r.id), 'atlas.mp4'), join(store.bundleDir(r.id), `card-${CARD.version}-${r.effect.id}.png`),
          { atSeconds: Math.min(2, (m.duration_ms ?? 2000) / 2000), tint: p.tint, tint2: p.tint2 })
      }
      res.sendFile(file, { dotfiles: 'allow', headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=3600' } })
    } catch (e) { next(e) }
  })

  // ---------- диагностика с телефонов ----------
  // На iPhone нет консоли: просмотрщик присылает короткий снимок (ошибки, состояние видео, шейдеры).
  // Только то, что прислала страница, и браузер; без адреса. Файл ограничен, чтобы его нельзя было раздуть.
  const clientLog = join(cfg.storage, 'client-errors.log')
  app.post('/api/v1/client-log', express.text({ type: () => true, limit: '4kb' }), (req, res) => {
    let body: unknown
    try { body = JSON.parse(String(req.body)) } catch { return void res.status(400).end() }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return void res.status(400).end()
    if (existsSync(clientLog) && statSync(clientLog).size > 2_000_000) return void res.status(204).end()
    const line = JSON.stringify({ ...(body as object), t: new Date().toISOString(), ua: String(req.get('user-agent') ?? '').slice(0, 200) })
    appendFileSync(clientLog, line + '\n')
    res.status(204).end()
  })

  // ---------- статика клиента ----------
  app.use(express.static(CLIENT_DIR, { index: 'index.html', setHeaders: (res) => res.set('Referrer-Policy', 'no-referrer') }))

  app.use((err: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err.status === 413) return void res.status(413).json({ error: 'слишком большой запрос' })
    console.error(`[api] ${err.message}`)
    res.status(500).json({ error: 'внутренняя ошибка' })
  })

  return app
}
