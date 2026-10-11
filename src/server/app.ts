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
import { HEIGHT_RANGE, LIFT_RANGE, DEPTH_AMOUNT_RANGE, DEFAULT_DEPTH_AMOUNT, DEPTH_SCALE_MAX, DEFAULT_HEIGHT_M, SHAPES, SHAPE_VIEW_RANGE, DEFAULT_SHAPE_VIEW, isShape, type Lifetime, type Mode, type Shape, type ShapeView } from '../shared/manifest'
import { sniffContainer, untrustedInput } from '../worker/sniff'
import { probeArgs, measureDuration } from '../worker/ffmpeg'
import { checkGpu, availableQualities } from '../worker/models'
import { QUALITIES, isQuality, type Quality } from '../shared/quality'
import { SUBJECTS, isSubject, type Subject } from '../shared/subject'
import { withUrls } from '../shared/ecosystem'
import { dict } from './dict'
import { Devices, makePushSender } from './push'
import { pickLang, parseAcceptLanguage, isRtl, isLang, LOCALES, type Lang } from '../shared/locales'
import { MIN_DURATION_S, MAX_DURATION_S } from '../worker/pipeline'

const CLIENT_DIR = resolve(process.env.HOLO_CLIENT_DIR || 'dist/client') // the same variable as the build (vite.config.ts)

/** UI dictionary (the same files the pages use) — src/server/dict.ts */
const locale = dict

const SENDER_NAME_MAX = 40

/** Recipient's 404 page: everything inline (no third-party resources, docs/09), theme follows the system */
// light theme: the same accent as the pages (ui/base.css) — white text on it 5.0:1 (#0b84d0 was 4.0)
const NOT_FOUND_CSS = `:root{--bg:#07090d;--text:#eef3f8;--muted:#8d99a8;--accent:#5ec8ff;--ink:#04121c;color-scheme:dark}:root[data-theme=light]{--bg:#f3f5f8;--text:#0e1621;--muted:#566272;--accent:#0a74b8;--ink:#fff;color-scheme:light}@media(prefers-color-scheme:light){:root:not([data-theme=dark]){--bg:#f3f5f8;--text:#0e1621;--muted:#566272;--accent:#0a74b8;--ink:#fff;color-scheme:light}}html,body{margin:0;min-height:100%;background:var(--bg);color:var(--text);font:16px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}main{max-width:420px;margin:0 auto;padding:18vh 20px 40px;display:grid;gap:16px;justify-items:center;text-align:center}.coin{width:96px;height:96px;border-radius:50%;background:radial-gradient(circle at 50% 40%,#bfeeff 0 12%,#2a3038 14% 62%,#7fd8ff 64% 66%,#2a3038 68%);box-shadow:0 0 50px rgba(94,200,255,.35);opacity:.6}h1{font-size:22px;margin:8px 0 0}p{margin:0;color:var(--muted)}.cta{display:inline-block;margin-top:8px;padding:14px 26px;border-radius:999px;background:var(--accent);color:var(--ink);font-weight:600;text-decoration:none}.pitch{font-size:14px}.ask{color:var(--text)}`

export function createApp(cfg: Config) {
  const store = new Store(cfg.storage)
  const queue = new Queue(store, cfg.workerDelayMs, { local: cfg.localWorker, leaseMs: cfg.leaseMs })
  // accounts and entitlements are the base of the mobile app (docs/mobile); the web works without an account too
  const accounts = new Accounts(cfg.storage)
  const ents = new Entitlements(cfg.storage)
  queue.recover()
  // Data lifetime (docs/09): cleanup at startup and every 10 minutes; running jobs are left alone
  const tidy = () => {
    try {
      const r = sweep(store, Date.now(), (id) => queue.isBusy(id))
      if (r.expired + r.drafts + r.records) console.log(`[life] expired ${r.expired}, drafts ${r.drafts}, records ${r.records}`)
      const media = social.sweepMedia()
      if (media) console.log(`[life] unsent media ${media}`)
    } catch (e) { console.error(`[life] cleanup: ${(e as Error).message}`) }
  }

  /** A published message by token, if not expired; an expired one is deleted right here without waiting for cleanup */
  const live = (token: string) => {
    const r = TOKEN_RE.test(token) ? store.byTokenRead(token) : undefined
    if (r && isExpired(r)) { expire(store, r); return undefined }
    return r
  }
  const files: FileUrlStrategy = new ProxyUrlStrategy()

  const app = express()
  app.disable('x-powered-by')
  app.set('etag', false)
  // pages are single files of ~650 KB (vite.config.ts): compressed over mobile networks; video is not compressed (not text)
  app.use(compression())
  // external workers on other machines (rented GPUs): only when their tokens are set
  if (cfg.workerTokens.length) registerInternal(app, { tokens: cfg.workerTokens, queue, store, leaseMs: cfg.leaseMs, tmpDir: join(cfg.storage, 'incoming'), maxBundleMb: 200 })
  const v2 = registerV2(app, {
    cfg: { adminToken: cfg.adminToken, referralGrant: cfg.referralGrant, referralMax: cfg.referralMax, accountsPerHour: cfg.accountsPerHour, limitLan: cfg.limits.lan, enforced: cfg.monetization === 'on', testPurchases: cfg.storeVerifier === 'fake' },
    accounts, ents, verifier: makeVerifier(cfg.storeVerifier),
    hidden: (viewer, target) => social.blockedBetween(viewer, target),
  })
  // social: friends, chats, messages, events (docs/mobile/04)
  const social = new Social(cfg.storage)
  const events = new EventBus()
  const sock = registerSocial(app, {
    accounts, social, events, store, publicUrl: (t) => `${cfg.publicBaseUrl}/m/${t}`, maxMediaMb: 25, adminToken: cfg.adminToken, limitLan: cfg.limits.lan,
    devices: new Devices(cfg.storage), push: makePushSender(cfg.push, cfg.storage),
    // account deletion: its holo messages go physically (running ones are cancelled), entitlements go
    onDeleteAccount: (id) => {
      for (const r of store.all()) {
        if (r.author_account !== id || r.deleted_at) continue
        if (queue.isBusy(r.id)) queue.cancel(r.id)
        expire(store, { ...r, published: true }, Date.now())
      }
      ents.removeAll(id)
    },
  })
  queue.onFinish = (id, status) => { try { sock.holoFinished(id, status) } catch (e) { console.error(`[social] holo ready: ${(e as Error).message}`) } }
  tidy() // cleanup runs once both messages and social exist
  setInterval(tidy, 10 * 60_000).unref()

  /** Entitlements: with monetization on, locked items get 402 locked plus what unlocks them (docs/mobile/06). Checked here, not in the UI */
  function lockedOrNull(req: express.Request, want: Feature[]): Feature[] {
    if (cfg.monetization !== 'on') return []
    const acc = accounts.byToken(bearer(req))
    return want.filter((f) => !ents.has(acc?.id, f))
  }
  function failLocked(fail: Fail, features: Feature[]) {
    fail(402, { error: 'locked: a purchase or grant is required', code: 'locked', features, products: [...new Set(features.flatMap(productsFor))] })
  }
  const A = cfg.app
  /** The app in the stores: the iOS banner (offers to install/open by itself) and data for the splash buttons */
  function appMeta(token: string, esc: (x: string) => string): string {
    if (!A.iosUrl && !A.androidUrl) return ''
    const url = `${cfg.publicBaseUrl}/m/${token}`
    return (A.iosId ? `<meta name="apple-itunes-app" content="app-id=${esc(A.iosId)}, app-argument=${esc(url)}">` : '') +
      `<meta name="holo-app" content="${esc(JSON.stringify({ ios: A.iosUrl, android: A.androidUrl, androidPackage: A.androidPackage }))}">`
  }

  /** The author views their own message any number of times: once is one-time only for the recipient (docs/mobile/01) */
  function isAuthor(req: express.Request, r: MessageRecord): boolean {
    const key = req.get('x-holo-author') ?? ''
    if (key && key.length === r.delete_key.length && timingSafeEqual(Buffer.from(key), Buffer.from(r.delete_key))) return true
    const acc = accounts.byToken(bearer(req))
    return !!acc && acc.id === r.author_account
  }

  /**
   * A one-time message sent to a chat: who may view it now. A member among the recipients, still in the chat,
   * whose hour after the first view has not passed. Otherwise — a refusal response and undefined.
   */
  function chatOnceViewer(req: express.Request, res: express.Response, r: MessageRecord): string | undefined {
    const deny = (status: number, code: string, error: string) => void res.status(status).set('Cache-Control', 'no-store').json({ error, code })
    const acc = accounts.byToken(bearer(req))
    const conv = r.audience_chat ? social.conversation(r.audience_chat) : undefined
    if (!acc || !r.audience!.includes(acc.id) || (r.audience_chat && !(conv && social.member(conv, acc.id)))) {
      return deny(403, 'members_only', 'one-time chat message — open it in the app')
    }
    const seen = r.viewers?.[acc.id]
    if (seen && Date.now() - Date.parse(seen) >= LIFE.onceAfterView) return deny(410, 'viewed', 'you have already viewed this one-time message')
    return acc.id
  }

  // GPU for the models: checked at startup; without it messages are built on the fallback path
  let gpu: boolean | 'not checked' = 'not checked'
  if (cfg.segmentation === 'rvm' || cfg.depth === 'sapiens') {
    void checkGpu().then((g) => {
      gpu = g
      if (!g) console.warn('[server] WARNING: models have no GPU (CUDA unavailable) — messages will take the fallback path. Did the NVIDIA driver update without a reboot? Reboot the computer.')
    })
  }

  // other HOLO products (shared/ecosystem.ts): mock list, addresses from HOLO_ECOSYSTEM
  const ecosystem = withUrls(cfg.ecosystem)
  app.get('/api/v1/ecosystem', (_req, res) => { res.set('Cache-Control', 'max-age=300').json({ products: ecosystem }) })

  app.get('/api/v1/health', (_req, res) => {
    res.json({ ok: true, public_base_url: cfg.publicBaseUrl, segmentation: cfg.segmentation, depth: cfg.depth, gpu, qualities: cfg.depth === 'sapiens' ? availableQualities() : ['standard'] })
  })

  // ---------- POST /api/v1/messages ----------
  const upload = multer({ dest: store.uploadsDir, limits: { fileSize: cfg.maxUploadMb * 1024 * 1024, files: 1, fields: 24 } })
  const publicUrl = (token: string) => `${cfg.publicBaseUrl}/m/${token}`

  const withUpload = (handler: (req: express.Request, res: express.Response) => Promise<void>, kind?: 'message' | 'draft'): express.RequestHandler => (req, res, next) => {
    // already over the limit — refuse before accepting the file (gate counts it later, after parsing the form)
    if (kind && overLimitBeforeUpload(req, res, kind)) return
    upload.single('video')(req, res, (err: unknown) => {
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({ error: `file larger than ${cfg.maxUploadMb} MB` })
        return
      }
      if (err) return next(err)
      handler(req, res).catch(next).finally(() => releaseSlot(res))
    })
  }

  // ---------- per-address limits (docs/09) ----------
  const L = cfg.limits
  const messageLimit = new RateLimiter({ hour: L.hour, day: L.day })
  const draftLimit = new RateLimiter({ hour: L.draftsHour, day: L.draftsDay })
  const ultraLimit = new RateLimiter({ hour: L.ultraDay, day: L.ultraDay })
  const jobOwner = new Map<string, string>() // job id → address, in memory only
  /** Whether this address may have one more message/draft. If not — 429 is already sent and null is returned. */
  // Slots for jobs not yet queued: between the check and queueing there is the video check (ffprobe),
  // and concurrent requests would otherwise all pass (security review, 2026-10-10). The slot is taken in gate,
  // released when the job is queued (the queue counts it from then) or the handler finishes — following the handler, not
  // the connection: dropping the connection after upload used to free the slot while the handler still queued the job.
  interface Slot { addr: string; ultra: boolean }
  const slots = new Set<Slot>()
  const holdSlot = (req: express.Request, slot: Slot) => {
    slots.add(slot)
    req.res!.locals.slot = slot
  }
  /** The job is queued (the queue counts it from here) or the handler finished */
  const releaseSlot = (res: express.Response) => { if (res.locals.slot) slots.delete(res.locals.slot) }

  function gate(req: express.Request, fail: Fail, kind: 'message' | 'draft', makesJob: boolean, ultra = false): string | null {
    // "Ultra" holds the only GPU queue for up to half an hour: one at a time per server — for everyone, local network included
    if (makesJob && ultra && queue.ultraCount() + [...slots].filter((s) => s.ultra).length >= 1) {
      fail(429, { error: 'an "Ultra" is already being processed — try later or choose "Max"', code: 'ultra_busy' })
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
      if (active >= L.active) { fail(429, { error: 'your messages are already being processed — wait for them', code: 'busy' }); return null }
    }
    if (makesJob && ultra) {
      const u = ultraLimit.take(addr)
      if (!u.ok) {
        ;(fail as FailWithHeaders)(429, { error: `"Ultra" from your address — at most ${L.ultraDay} a day`, code: 'rate_limited', retry_after_s: u.retryAfterS }, { 'Retry-After': String(u.retryAfterS) })
        return null
      }
    }
    const r = (kind === 'message' ? messageLimit : draftLimit).take(addr)
    if (!r.ok) {
      ;(fail as FailWithHeaders)(429, { error: `too many from your address — try again in ${Math.ceil(r.retryAfterS / 60)} min`, code: 'rate_limited', retry_after_s: r.retryAfterS }, { 'Retry-After': String(r.retryAfterS) })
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
    res.status(429).json({ error: `too many from your address — try again in ${Math.ceil(r.retryAfterS / 60)} min`, code: 'rate_limited', retry_after_s: r.retryAfterS })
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
    if (b.shape !== 'silhouette' && b.mode === 'volumetric') errors.push('shape: shapes are for flat mode only')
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
    if (b.mode !== 'volumetric') errors.push('quality: quality is for volumetric mode only')
    else if (!availableQualities().includes(b.quality)) errors.push(`quality: ${b.quality} unavailable — no model weights`)
    return b.quality
  }

  /** what to cut out: auto by default (not stored in the record) */
  const parseSubject = (b: Record<string, string>, errors: string[]): Subject | undefined => {
    if (b.subject === undefined || b.subject === '' || b.subject === 'auto') return undefined
    if (!isSubject(b.subject)) { errors.push(`subject: ${SUBJECTS.join(' | ')}`); return undefined }
    return b.subject
  }

  const parseFrameZoom = (b: Record<string, string>, errors: string[]) => {
    const z = b.frame_zoom === undefined || b.frame_zoom === '' ? 0 : Number(b.frame_zoom)
    if (!Number.isFinite(z) || z < 0 || z > 1) { errors.push('frame_zoom: 0–1 (0 — whole frame, 1 — fill)'); return 0 }
    return z
  }

  /** "how 3D": none — 1 (not stored) */
  const parseDepthAmount = (b: Record<string, string>, errors: string[]): number | undefined => {
    if (b.depth_amount === undefined || b.depth_amount === '') return undefined
    const v = Number(b.depth_amount)
    if (!Number.isFinite(v) || v < DEPTH_AMOUNT_RANGE[0] || v > DEPTH_AMOUNT_RANGE[1]) { errors.push(`depth_amount: ${DEPTH_AMOUNT_RANGE[0]}–${DEPTH_AMOUNT_RANGE[1]}`); return undefined }
    return v === DEFAULT_DEPTH_AMOUNT ? undefined : v
  }

  const parseLift = (b: Record<string, string>, errors: string[]) => {
    const lift = b.lift_m === undefined || b.lift_m === '' ? 0 : Number(b.lift_m)
    if (!Number.isFinite(lift) || lift < LIFT_RANGE[0] || lift > LIFT_RANGE[1]) errors.push(`lift_m: ${LIFT_RANGE[0]}–${LIFT_RANGE[1]}`)
    return lift
  }

  /** Check the uploaded video. true — fine; otherwise the response is already sent. */
  async function acceptVideo(tmp: string, fail: Fail): Promise<boolean> {
    // for tests: a slow video check (like HOLO_WORKER_DELAY_MS — a slow worker); 0 by default
    if (cfg.acceptDelayMs) await new Promise((r) => setTimeout(r, cfg.acceptDelayMs))
    // Type by content (docs/09). Neither the extension nor Content-Type is considered.
    const container = sniffContainer(tmp)
    if (!container) { fail(415, { error: 'unsupported file type: webm or mp4 required', code: 'unsupported' }); return false }
    const probeOpts = { signal: AbortSignal.timeout(10_000) }
    const input = untrustedInput(tmp, container)
    const info = await probeArgs(input, probeOpts).catch(() => undefined)
    if (!info?.video) { fail(415, { error: 'file cannot be read as video', code: 'not_video' }); return false }
    if (!info.audio) { fail(422, { errors: ['video: the recording has no audio'], code: 'no_audio' }); return false }
    const duration = await measureDuration(input, info, probeOpts).catch(() => 0)
    if (duration < MIN_DURATION_S - 0.25 || duration > MAX_DURATION_S + 0.5) {
      fail(422, { errors: [`video: duration ${duration.toFixed(1)} s, allowed ${MIN_DURATION_S}–${MAX_DURATION_S} s`], code: 'duration' })
      return false
    }
    return true
  }

  function newRecord(fields: Pick<MessageRecord, 'mode' | 'effect' | 'lifetime' | 'height_m'> & { lift_m?: number; shape?: Shape; shape_view?: ShapeView; quality?: Quality; frame_zoom?: number; subject?: Subject; depth_amount?: number; published: boolean; lang?: Lang; sender_name?: string; author_account?: string }): MessageRecord {
    let token = newToken()
    while (store.tokenTaken(token)) token = newToken()
    return { id: newId(), token, delete_key: newDeleteKey(), status: 'queued', progress: 0, created_at: new Date().toISOString(), views: 0, ...fields }
  }

  const sent = (res: express.Response, rec: MessageRecord) =>
    // The link is issued immediately, before processing finishes (docs/08)
    res.status(202).json({ id: rec.id, status: rec.status, token: rec.token, url: publicUrl(rec.token), qr_url: `/api/v1/messages/${rec.id}/qr`, delete_key: rec.delete_key })

  app.post('/api/v1/messages', withUpload(async (req, res) => {
    const tmp = req.file?.path
    const fail = failer(req, res)
    const b = req.body ?? {}
    const addr = gate(req, fail, 'message', !b.preview_id, !b.preview_id && b.quality === 'ultra')
    if (addr === null) return
    const errors: string[] = []
    // sender's language — for the link card; strictly from the language list
    const lang = b.lang === undefined || b.lang === '' ? undefined : isLang(b.lang) ? b.lang : (errors.push('lang: unknown language'), undefined)
    // the name as typed: no control characters or surrounding spaces, at most 40; always shown as text
    const sender_name = typeof b.sender_name === 'string' ? b.sender_name.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim() : ''
    if (sender_name.length > SENDER_NAME_MAX) errors.push(`sender_name: at most ${SENDER_NAME_MAX} characters`)
    const named = sender_name ? { sender_name } : {}
    if (b.mode !== 'flat' && b.mode !== 'volumetric') errors.push('mode: flat | volumetric')
    if (!isEffectId(b.effect_id)) errors.push('effect_id: unknown effect')
    let params: unknown
    try { params = JSON.parse(b.effect ?? '') } catch { errors.push('effect: not JSON') }
    if (params !== undefined) errors.push(...validateEffectParams(params))
    if (!['once', 'days_7', 'days_30'].includes(b.lifetime)) errors.push('lifetime: once | days_7 | days_30')
    const height = parseHeight(b, errors)
    const lift = parseLift(b, errors)
    const depth_amount = parseDepthAmount(b, errors)
    const shape = parseShape(b, errors)
    const shape_view = parseShapeView(b, errors)
    // quality applies at processing time: when publishing a draft it was already chosen at creation
    const quality = b.preview_id === undefined ? parseQuality(b, errors) : undefined
    const frame_zoom = b.preview_id === undefined ? parseFrameZoom(b, errors) : undefined
    const subject = b.preview_id === undefined ? parseSubject(b, errors) : undefined
    if (!errors.length) {
      const locked = lockedOrNull(req, [`effect:${b.effect_id}` as Feature, ...(quality ? [`quality:${quality}` as Feature] : [])])
      if (locked.length) return failLocked(fail, locked)
    }
    const author = accounts.byToken(bearer(req))
    const authored = author ? { author_account: author.id } : {}

    // Publishing a draft: the bundle is already being built or ready; the effect is applied at viewing (decision 1)
    if (b.preview_id !== undefined) {
      const draft = typeof b.preview_id === 'string' && ID_RE.test(b.preview_id) ? store.read(b.preview_id) : undefined
      if (!draft) errors.push('preview_id: draft not found')
      else if (draft.mode !== b.mode) errors.push('preview_id: the draft was built in another mode')
      if (errors.length) return fail(422, { errors })
      if (draft!.published !== false) return fail(409, { error: 'this draft has already been sent' })
      if (draft!.status === 'failed') return fail(422, { errors: [`preview_id: ${draft!.reason ?? 'processing failed'}`] })
      const rec = store.update(draft!.id, { published: true, published_at: new Date().toISOString(), effect: { id: b.effect_id, params: params as EffectParams }, lifetime: b.lifetime as Lifetime, height_m: height, lift_m: lift, depth_amount, shape, shape_view, ...(lang ? { lang } : {}), ...named, ...authored })!
      if (author) v2.rewardReferral(author.id)
      return void sent(res, rec)
    }

    if (!tmp) errors.push('video: required')
    if (errors.length) return fail(422, { errors })
    if (!(await acceptVideo(tmp!, fail))) return
    const rec = newRecord({ mode: b.mode as Mode, effect: { id: b.effect_id, params: params as EffectParams }, lifetime: b.lifetime as Lifetime, height_m: height, lift_m: lift, ...(depth_amount ? { depth_amount } : {}), shape, shape_view, quality, frame_zoom, ...(subject ? { subject } : {}), published: true, ...(lang ? { lang } : {}), ...named, ...authored })
    renameSync(tmp!, store.sourcePath(rec.id))
    store.write(rec)
    queue.push(rec.id)
    jobOwner.set(rec.id, addr)
    releaseSlot(res)
    if (author) v2.rewardReferral(author.id) // the invitee "became real"
    sent(res, rec)
  }, 'message'))

  // ---------- draft: the volume is built before sending, the sender sees the result ----------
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
    if (!tmp) errors.push('video: required')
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

  // The studio cancels drafts the person no longer looks at: there is one queue, the chosen one must not wait for unwanted ones
  app.delete('/api/v1/previews/:id', (req, res) => {
    const id = String(req.params.id)
    const r = ID_RE.test(id) ? store.read(id) : undefined
    if (!r || r.published !== false) return void res.status(404).json({ error: 'draft not found' })
    if (r.status === 'queued' || r.status === 'processing') {
      queue.cancel(id)
      store.update(id, { status: 'failed', reason: CANCELLED, reason_code: 'cancelled' })
      rmSync(store.sourcePath(id), { force: true })
    }
    rmSync(store.bundleDir(id), { recursive: true, force: true })
    res.status(204).end()
  })

  // ---------- status and QR ----------
  const byId = (req: express.Request, res: express.Response) => {
    const id = String(req.params.id)
    const r = ID_RE.test(id) ? store.read(id) : undefined
    if (!r) res.status(404).json({ error: 'message not found' })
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
    if (r.published === false) return void res.status(404).json({ error: 'the draft has not been sent yet' })
    const png = await QRCode.toBuffer(publicUrl(r.token), { type: 'png', width: 512, margin: 4, errorCorrectionLevel: 'M' })
    res.set('Content-Type', 'image/png').set('Cache-Control', 'no-store').send(png)
  })

  // ---------- bundle by token ----------
  const byToken = (req: express.Request, res: express.Response) => {
    const r = live(String(req.params.token))
    if (!r) res.status(404).json({ error: 'message not found' })
    return r
  }

  /** Bundle manifest. Effect and height come from the record: they can be chosen after processing too (the effect is not baked in, decision 1). */
  function sendManifest(res: express.Response, r: MessageRecord, atlasUrl: string, cache: string) {
    res.set('Cache-Control', 'no-store')
    if (r.status === 'failed') return void res.status(410).json({ status: 'failed', reason: r.reason, reason_code: r.reason_code })
    if (r.status !== 'ready' || !store.hasBundle(r.id)) return void res.status(409).json({ status: r.status, progress: r.progress })
    const manifest = JSON.parse(readFileSync(join(store.bundleDir(r.id), 'manifest.json'), 'utf8'))
    manifest.atlas.url = atlasUrl
    manifest.effect = r.effect
    // relief proportional to the figure: the height can be chosen after processing too
    const g = manifest.geometry
    if (g.world_height_m > 0 && r.height_m !== g.world_height_m) g.depth_scale = g.depth_scale * r.height_m / g.world_height_m
    // "how 3D" — the sender's multiplier, kept within the format's range
    if (r.depth_amount) g.depth_scale = Math.min(DEPTH_SCALE_MAX, g.depth_scale * r.depth_amount)
    g.world_height_m = r.height_m
    manifest.geometry.lift_m = r.lift_m ?? 0
    manifest.shape = r.shape ?? 'silhouette'
    manifest.shape_view = r.shape_view ?? DEFAULT_SHAPE_VIEW
    // sender fields come only from the record, whatever is in the file
    delete manifest.sender_name
    delete manifest.once
    if (r.sender_name) manifest.sender_name = r.sender_name // optional field: the "… sends you a hologram" splash
    if (r.lifetime === 'once') manifest.once = true // the recipient must know the message will disappear
    const body = JSON.stringify(manifest)
    res.set('Cache-Control', cache)
    res.set('ETag', `"${createHash('sha256').update(body).digest('hex').slice(0, 16)}"`)
    res.type('application/json').send(body)
  }

  function sendAtlas(res: express.Response, r: MessageRecord, cache: string) {
    if (r.status !== 'ready' || !store.hasBundle(r.id)) return void res.status(409).json({ status: r.status })
    // sendFile handles Range/206 itself — the browser requests ranges when seeking
    res.sendFile(join(store.bundleDir(r.id), 'atlas.mp4'), { dotfiles: 'allow', headers: { 'Content-Type': 'video/mp4', 'Cache-Control': cache } })
  }

  const publicCache = (r: MessageRecord) => (r.lifetime === 'once' ? 'no-store' : 'max-age=3600')

  // A view is counted when the manifest is served, not the page: messenger link previews open the page by themselves (docs/09)
  app.get('/api/v1/bundles/:token/manifest.json', (req, res) => {
    const r = byToken(req, res)
    if (!r) return
    const ready = r.status === 'ready' && store.hasBundle(r.id)
    // one-time in a chat (docs/mobile/01): each recipient once (an hour for reloads), never without an account
    if (ready && r.lifetime === 'once' && r.audience && !isAuthor(req, r)) {
      const acc = chatOnceViewer(req, res, r)
      if (!acc) return
      const now = new Date().toISOString()
      if (!r.viewers?.[acc]) store.update(r.id, { views: (r.views ?? 0) + 1, viewers: { ...r.viewers, [acc]: now }, ...(r.first_viewed_at ? {} : { first_viewed_at: now }) })
      return sendManifest(res, store.read(r.id)!, files.urlFor(r.token, 'atlas.mp4'), publicCache(r))
    }
    // the view is recorded before responding: otherwise a quick reload would see the old count
    if (ready && !isAuthor(req, r)) store.update(r.id, { views: (r.views ?? 0) + 1, ...(r.first_viewed_at ? {} : { first_viewed_at: new Date().toISOString() }) })
    sendManifest(res, r, files.urlFor(r.token, 'atlas.mp4'), publicCache(r))
  })

  app.get('/api/v1/bundles/:token/atlas.mp4', (req, res) => {
    const r = byToken(req, res)
    if (!r) return
    // one-time in a chat: the atlas only for whoever is viewing now (opened the manifest, the hour has not passed) and the author.
    // Otherwise the video could be downloaded by the chat token, bypassing "once" and without an account
    if (r.lifetime === 'once' && r.audience && !isAuthor(req, r)) {
      const acc = chatOnceViewer(req, res, r)
      if (!acc) return
      if (!r.viewers?.[acc]) return void res.status(409).set('Cache-Control', 'no-store').json({ error: 'open the manifest first', code: 'not_opened' })
    }
    sendAtlas(res, r, publicCache(r))
  })

  // A draft — by id, only for the sender (only they know the id), no caching
  app.get('/api/v1/previews/:id/manifest.json', (req, res) => {
    const r = byId(req, res)
    // after sending — by token only: the recipient sees the id in the manifest, while one-time (S6) lives on the token
    if (r?.published !== false) return void (r && res.status(404).json({ error: 'the draft has already been sent' }))
    if (r) sendManifest(res, r, `/api/v1/previews/${r.id}/atlas.mp4`, 'no-store')
  })

  app.get('/api/v1/previews/:id/atlas.mp4', (req, res) => {
    const r = byId(req, res)
    if (r?.published !== false) return void (r && res.status(404).json({ error: 'the draft has already been sent' }))
    if (r) sendAtlas(res, r, 'no-store')
  })

  // ---------- app: Universal Links (iOS) and App Links (Android) open /m/* in the app ----------
  // Until the app is in the stores (not set in config) — 404: the phone doesn't even try
  app.get('/.well-known/apple-app-site-association', (_req, res) => {
    if (!A.iosTeamId || !A.iosBundle) return void res.status(404).end()
    res.type('application/json').json({ applinks: { details: [{ appIDs: [`${A.iosTeamId}.${A.iosBundle}`], components: [{ '/': '/m/*' }] }] } })
  })
  app.get('/.well-known/assetlinks.json', (_req, res) => {
    if (!A.androidPackage || !A.androidSha256.length) return void res.status(404).end()
    res.json([{ relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app', package_name: A.androidPackage, sha256_cert_fingerprints: A.androidSha256 } }])
  })

  // ---------- recipient page ----------
  app.get('/m/:token', (req, res) => {
    const token = String(req.params.token)
    const r = live(token)
    res.set('X-Robots-Tag', 'noindex').set('Referrer-Policy', 'no-referrer').set('Cache-Control', 'no-store')
    if (!r) {
      // the server's only own page — in the browser's language (UI dictionaries)
      const lang = pickLang(parseAcceptLanguage(req.get('accept-language')))
      const d = { ...locale('en'), ...locale(lang) }
      const esc = (x: string) => x.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)
      // an expired link is an entry point for a new person: in the service's style with a main "record your own" button.
      // The person may have chosen another language or theme on this site: the page applies them itself (the texts of all
      // languages are inline — a few lines each), otherwise the browser language and the system theme
      // the body explains why (it does not repeat the heading «not found»)
      const keys = ['view.notFoundTitle', 'view.notFoundWhy', 'view.askAgain', 'view.recordOwn', 'rec.pitch'] as const
      const texts = Object.fromEntries(LOCALES.map((l) => { const x = { ...locale('en'), ...locale(l.code) }; return [l.code, keys.map((k) => x[k] ?? '')] }))
      const json = JSON.stringify(texts).replace(/</g, '\\u003c')
      const script = `(function(){try{var T=${json},s=document.documentElement,th=localStorage.getItem('holo.theme');if(th==='light'||th==='dark')s.dataset.theme=th;var l=localStorage.getItem('holo.lang');if(!l||!T[l]||l===s.lang)return;var t=T[l],ids=['nf-title','nf-text','nf-ask','nf-cta','nf-pitch'];for(var i=0;i<ids.length;i++)document.getElementById(ids[i]).textContent=t[i];document.title=t[0];s.lang=l;s.dir=${JSON.stringify(LOCALES.filter((l) => isRtl(l.code)).map((l) => l.code))}.indexOf(l)>=0?'rtl':'ltr'}catch(e){}})()`
      return void res.status(404).type('html').send(`<!doctype html><html lang="${lang}" dir="${isRtl(lang) ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><meta name="robots" content="noindex"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(d['view.notFoundTitle'])}</title><style>${NOT_FOUND_CSS}</style></head><body><main><div class="coin" aria-hidden="true"></div><h1 id="nf-title">${esc(d['view.notFoundTitle'])}</h1><p id="nf-text">${esc(d['view.notFoundWhy'])}</p><p class="ask" id="nf-ask">${esc(d['view.askAgain'])}</p><a class="cta" id="nf-cta" href="/">${esc(d['view.recordOwn'])}</a><p class="pitch" id="nf-pitch">${esc(d['rec.pitch'])}</p></main><script>${script}</script></body></html>`)
    }
    const page = join(CLIENT_DIR, 'm.html')
    const html = existsSync(page)
      ? readFileSync(page, 'utf8')
      : '<!doctype html><html><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>Holo message</title></head><body>Client not built: npm run build</body></html>'
    // link card for messengers (Open Graph) — in the sender's language; the image by absolute URL
    const lang: Lang = r.lang ?? pickLang(parseAcceptLanguage(req.get('accept-language')))
    const d = { ...locale('en'), ...locale(lang) }
    const esc = (x: string) => x.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)
    // replacements are functions: String.replace interprets a replacement string ($' $` $& — pieces of the original page), and the name is someone else's text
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

  // Card image: the silhouette in the effect colour (cached next to the bundle); once and not-ready — generic, no person.
  // Not counted as a view — messenger bots fetch it.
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
          { atSeconds: Math.min(2, (m.duration_ms ?? 2000) / 2000), tint: p.tint, tint2: p.tint2, label: { name: r.sender_name, seconds: (m.duration_ms ?? 0) / 1000 } })
      }
      res.sendFile(file, { dotfiles: 'allow', headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=3600' } })
    } catch (e) { next(e) }
  })

  // ---------- diagnostics from phones ----------
  // There is no console on iPhone: the viewer sends a short snapshot (errors, video state, shaders).
  // Only what the page sent, plus the browser; no address. The file is capped so it can't be bloated.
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

  // ---------- client static files ----------
  // The studio page learns about the app in the stores too (a locked effect offers "Open in the HOLO app"):
  // only when HOLO_APP_* is set — otherwise the static file is served as is
  app.get(['/', '/index.html'], (req, res, next) => {
    if (!A.iosUrl && !A.androidUrl) return next()
    const file = join(CLIENT_DIR, 'index.html')
    if (!existsSync(file)) return next()
    const esc = (x: string) => x.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!)
    const meta = `<meta name="holo-app" content="${esc(JSON.stringify({ ios: A.iosUrl, android: A.androidUrl, androidPackage: A.androidPackage }))}">`
    res.set('Referrer-Policy', 'no-referrer').type('html').send(readFileSync(file, 'utf8').replace('</head>', () => `${meta}</head>`))
  })
  app.use(express.static(CLIENT_DIR, { index: 'index.html', setHeaders: (res) => res.set('Referrer-Policy', 'no-referrer') }))

  app.use((err: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err.status === 413) return void res.status(413).json({ error: 'request too large' })
    console.error(`[api] ${err.message}`)
    res.status(500).json({ error: 'internal error' })
  })

  return app
}
