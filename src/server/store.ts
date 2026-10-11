// Storage: one JSON record per message + a bundle directory. Files live on disk in HOLO_STORAGE (docs/10).
import { mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { Mode, Lifetime } from '../shared/manifest'
import type { Effect } from '../shared/effects'
import { ID_RE } from './tokens'

export type Status = 'queued' | 'processing' | 'ready' | 'failed'

export interface MessageRecord {
  id: string
  token: string
  delete_key: string
  status: Status
  progress: number
  reason?: string
  /** reason code (reason.<code> in the UI dictionaries): the text is shown in the person's language */
  reason_code?: string
  mode: Mode
  effect: Effect
  lifetime: Lifetime
  height_m: number
  /** lift above the projector, m */
  lift_m?: number
  /** relief multiplier chosen by the sender (DEPTH_AMOUNT_RANGE); none — 1 */
  depth_amount?: number
  /** shape of a flat message */
  shape?: import('../shared/manifest').Shape
  shape_view?: import('../shared/manifest').ShapeView
  /** framing: 0 — whole frame, 1 — fill (processing) */
  frame_zoom?: number
  /** volume quality */
  quality?: import('../shared/quality').Quality
  /** what is cut out: head, waist up, full body, object (shared/subject.ts); absent — auto */
  subject?: import('../shared/subject').Subject
  created_at: string
  views: number
  /** false — the sender's draft: processed, but not opened by link. No field — published. */
  published?: boolean
  /** when it was sent (a draft is published later than created): days_7/days_30 count from here */
  published_at?: string
  /** first view (manifest served): once lives one hour after it */
  first_viewed_at?: string
  /** bundle deleted on expiry; the record is kept 90 more days for complaint review (docs/09) */
  deleted_at?: string
  /** how many times processing was restarted after a server crash */
  recovered?: number
  /** the sender's UI language: the messenger link card uses it (the recipient most likely speaks it too) */
  lang?: import('../shared/locales').Lang
  /** sender name, if given: "Anna sends you a hologram" on the card and splash */
  sender_name?: string
  /** author's account (sent with a token): rights and "once only for the recipient" (docs/mobile) */
  author_account?: string
  /** a one-time message sent to a chat: its recipients — each views once, no viewing without an account */
  audience?: string[]
  /** chat the one-time message was sent to: whoever leaves it can no longer view */
  audience_chat?: string
  /** chats it was sent to (the "holo ready" event goes to their members) */
  chats?: string[]
  /** first view by each recipient in audience */
  viewers?: Record<string, string>
}

export class Store {
  readonly messagesDir: string
  readonly bundlesDir: string
  readonly uploadsDir: string
  private byToken = new Map<string, string>()

  constructor(readonly root: string) {
    this.messagesDir = join(root, 'messages')
    this.bundlesDir = join(root, 'bundles')
    this.uploadsDir = join(root, 'uploads')
    for (const d of [this.messagesDir, this.bundlesDir, this.uploadsDir]) mkdirSync(d, { recursive: true })
    for (const f of readdirSync(this.messagesDir)) {
      if (!f.endsWith('.json')) continue
      const r = this.read(f.slice(0, -5))
      if (r) this.byToken.set(r.token, r.id)
    }
  }

  private path(id: string) { return join(this.messagesDir, `${id}.json`) }

  read(id: string): MessageRecord | undefined {
    // the id comes from requests (/holo/:id/poster.jpg, holo_id in a chat message): only the record format reaches the disk
    if (typeof id !== 'string' || !ID_RE.test(id)) return undefined
    try { return JSON.parse(readFileSync(this.path(id), 'utf8')) } catch { return undefined }
  }

  /** Published only: a draft is not found by token. */
  byTokenRead(token: string): MessageRecord | undefined {
    const id = this.byToken.get(token)
    const r = id ? this.read(id) : undefined
    return r && r.published !== false && !r.deleted_at ? r : undefined
  }

  tokenTaken(token: string) { return this.byToken.has(token) }

  write(r: MessageRecord) {
    const tmp = this.path(r.id) + '.tmp'
    writeFileSync(tmp, JSON.stringify(r, null, 2))
    renameSync(tmp, this.path(r.id)) // atomic: the record is either the old one or the new one
    this.byToken.set(r.token, r.id)
  }

  update(id: string, patch: Partial<MessageRecord>): MessageRecord | undefined {
    const r = this.read(id)
    if (!r) return undefined
    const next = { ...r, ...patch }
    this.write(next)
    return next
  }

  bundleDir(id: string) { return join(this.bundlesDir, id) }
  sourcePath(id: string) { return join(this.uploadsDir, `${id}.src`) }

  all(): MessageRecord[] {
    return readdirSync(this.messagesDir).filter((f) => f.endsWith('.json')).map((f) => this.read(f.slice(0, -5))!).filter(Boolean)
  }

  hasBundle(id: string) { return existsSync(join(this.bundleDir(id), 'manifest.json')) }

  /** Message files — bundle, work directory, source; physically (docs/09: "not a flag in the database") */
  purgeFiles(id: string) {
    for (const p of [this.bundleDir(id), `${this.bundleDir(id)}.work`, this.sourcePath(id)]) rmSync(p, { recursive: true, force: true })
  }

  /** The whole record (and its files) */
  remove(id: string) {
    const r = this.read(id)
    this.purgeFiles(id)
    rmSync(this.path(id), { force: true })
    if (r) this.byToken.delete(r.token)
  }
}
