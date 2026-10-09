import express from 'express'
import multer from 'multer'
import QRCode from 'qrcode'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Config } from './config'
import { Store, type MessageRecord } from './store'
import { Queue } from './queue'
import { ProxyUrlStrategy, type FileUrlStrategy } from './file-url'
import { newDeleteKey, newId, newToken, ID_RE, TOKEN_RE } from './tokens'
import { isEffectId, validateEffectParams, type EffectParams } from '../shared/effects'
import { HEIGHT_RANGE, DEFAULT_HEIGHT_M, type Lifetime, type Mode } from '../shared/manifest'
import { sniffContainer, untrustedInput } from '../worker/sniff'
import { probeArgs, measureDuration } from '../worker/ffmpeg'
import { MIN_DURATION_S, MAX_DURATION_S } from '../worker/pipeline'

const CLIENT_DIR = resolve('dist/client')

export function createApp(cfg: Config) {
  const store = new Store(cfg.storage)
  const queue = new Queue(store, cfg.workerDelayMs)
  queue.recover()
  const files: FileUrlStrategy = new ProxyUrlStrategy()

  const app = express()
  app.disable('x-powered-by')
  app.set('etag', false)

  app.get('/api/v1/health', (_req, res) => {
    res.json({ ok: true, public_base_url: cfg.publicBaseUrl, segmentation: cfg.segmentation, depth: cfg.depth })
  })

  // ---------- POST /api/v1/messages ----------
  const upload = multer({ dest: store.uploadsDir, limits: { fileSize: cfg.maxUploadMb * 1024 * 1024, files: 1, fields: 10 } })
  const publicUrl = (token: string) => `${cfg.publicBaseUrl}/m/${token}`

  app.post('/api/v1/messages', (req, res, next) => {
    upload.single('video')(req, res, (err: unknown) => {
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({ error: `файл больше ${cfg.maxUploadMb} МБ` })
        return
      }
      if (err) return next(err)
      createMessage(req, res).catch(next)
    })
  })

  async function createMessage(req: express.Request, res: express.Response) {
    const tmp = req.file?.path
    const fail = (status: number, body: object) => { if (tmp) rmSync(tmp, { force: true }); res.status(status).json(body) }
    const b = req.body ?? {}
    const errors: string[] = []
    if (b.mode !== 'flat' && b.mode !== 'volumetric') errors.push('mode: flat | volumetric')
    if (!isEffectId(b.effect_id)) errors.push('effect_id: неизвестный эффект')
    let params: unknown
    try { params = JSON.parse(b.effect ?? '') } catch { errors.push('effect: не JSON') }
    if (params !== undefined) errors.push(...validateEffectParams(params))
    if (!['once', 'days_7', 'days_30'].includes(b.lifetime)) errors.push('lifetime: once | days_7 | days_30')
    const height = b.height_m === undefined || b.height_m === '' ? DEFAULT_HEIGHT_M : Number(b.height_m)
    if (!Number.isFinite(height) || height < HEIGHT_RANGE[0] || height > HEIGHT_RANGE[1]) errors.push(`height_m: ${HEIGHT_RANGE[0]}–${HEIGHT_RANGE[1]}`)
    if (!tmp) errors.push('video: обязательно')
    if (errors.length) return fail(422, { errors })

    // Тип — по содержимому (docs/09). Ни расширение, ни Content-Type не учитываются.
    const container = sniffContainer(tmp!)
    if (!container) return fail(415, { error: 'неподдерживаемый тип файла: нужен webm или mp4' })
    const probeOpts = { signal: AbortSignal.timeout(10_000) }
    const input = untrustedInput(tmp!, container)
    const info = await probeArgs(input, probeOpts).catch(() => undefined)
    if (!info?.video) return fail(415, { error: 'файл не читается как видео' })
    if (!info.audio) return fail(422, { errors: ['video: в записи нет звука'] })
    const duration = await measureDuration(input, info, probeOpts).catch(() => 0)
    if (duration < MIN_DURATION_S - 0.25 || duration > MAX_DURATION_S + 0.5) {
      return fail(422, { errors: [`video: длительность ${duration.toFixed(1)} с, допустимо ${MIN_DURATION_S}–${MAX_DURATION_S} с`] })
    }

    let token = newToken()
    while (store.byTokenRead(token)) token = newToken()
    const rec: MessageRecord = {
      id: newId(), token, delete_key: newDeleteKey(), status: 'queued', progress: 0,
      mode: b.mode as Mode, effect: { id: b.effect_id, params: params as EffectParams }, lifetime: b.lifetime as Lifetime,
      height_m: height, created_at: new Date().toISOString(), views: 0,
    }
    renameSync(tmp!, store.sourcePath(rec.id))
    store.write(rec)
    queue.push(rec.id)
    // Ссылка выдаётся сразу, до окончания обработки (docs/08)
    res.status(202).json({ id: rec.id, status: rec.status, token, url: publicUrl(token), qr_url: `/api/v1/messages/${rec.id}/qr`, delete_key: rec.delete_key })
  }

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
    res.set('Cache-Control', 'no-store').json({ id: r.id, status: r.status, progress: r.progress, ...(r.status === 'failed' ? { reason: r.reason } : {}) })
  })

  app.get('/api/v1/messages/:id/qr', async (req, res) => {
    const r = byId(req, res)
    if (!r) return
    const png = await QRCode.toBuffer(publicUrl(r.token), { type: 'png', width: 512, margin: 4, errorCorrectionLevel: 'M' })
    res.set('Content-Type', 'image/png').set('Cache-Control', 'no-store').send(png)
  })

  // ---------- бандл по токену ----------
  const byToken = (req: express.Request, res: express.Response) => {
    const token = String(req.params.token)
    const r = TOKEN_RE.test(token) ? store.byTokenRead(token) : undefined
    if (!r) res.status(404).json({ error: 'сообщение не найдено' })
    return r
  }

  app.get('/api/v1/bundles/:token/manifest.json', (req, res) => {
    const r = byToken(req, res)
    if (!r) return
    res.set('Cache-Control', 'no-store')
    if (r.status === 'failed') return void res.status(410).json({ status: 'failed', reason: r.reason })
    if (r.status !== 'ready' || !store.hasBundle(r.id)) return void res.status(409).json({ status: r.status, progress: r.progress })
    const manifest = JSON.parse(readFileSync(join(store.bundleDir(r.id), 'manifest.json'), 'utf8'))
    manifest.atlas.url = files.urlFor(r.token, 'atlas.mp4')
    const body = JSON.stringify(manifest)
    // Одноразовость (сжигание на выдаче манифеста) — этап S6. Здесь только заголовки по docs/08.
    res.set('Cache-Control', r.lifetime === 'once' ? 'no-store' : 'max-age=3600')
    res.set('ETag', `"${createHash('sha256').update(body).digest('hex').slice(0, 16)}"`)
    res.type('application/json').send(body)
  })

  app.get('/api/v1/bundles/:token/atlas.mp4', (req, res) => {
    const r = byToken(req, res)
    if (!r) return
    if (r.status !== 'ready' || !store.hasBundle(r.id)) return void res.status(409).json({ status: r.status })
    // sendFile отдаёт Range/206 сам — браузер запрашивает диапазоны при перемотке
    res.sendFile(join(store.bundleDir(r.id), 'atlas.mp4'), { dotfiles: 'allow', headers: { 'Content-Type': 'video/mp4', 'Cache-Control': r.lifetime === 'once' ? 'no-store' : 'max-age=3600' } })
  })

  // ---------- страница получателя ----------
  app.get('/m/:token', (req, res) => {
    const token = String(req.params.token)
    const r = TOKEN_RE.test(token) ? store.byTokenRead(token) : undefined
    res.set('X-Robots-Tag', 'noindex').set('Referrer-Policy', 'no-referrer').set('Cache-Control', 'no-store')
    if (!r) return void res.status(404).type('html').send('<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex"><title>Сообщение не найдено</title><p>Сообщение не найдено или уже удалено.')
    const page = join(CLIENT_DIR, 'm.html')
    const html = existsSync(page)
      ? readFileSync(page, 'utf8')
      : '<!doctype html><html><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>Голо-сообщение</title></head><body>Клиент не собран: npm run build</body></html>'
    res.type('html').send(html.replace('</head>', `<meta name="holo-token" content="${token}"></head>`))
  })

  // ---------- статика клиента ----------
  app.use(express.static(CLIENT_DIR, { index: 'index.html', setHeaders: (res) => res.set('Referrer-Policy', 'no-referrer') }))

  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error(`[api] ${err.message}`)
    res.status(500).json({ error: 'внутренняя ошибка' })
  })

  return app
}
