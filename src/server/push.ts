// Push notifications (docs/mobile/04, "Push"): the app registers its device (APNs / FCM token); when the person is not
// online (no events request in flight or recently), the server sends a short push: who and what — never the text itself.
// Delivery is behind PushSender, like purchase verification (store-verify.ts):
//   log    — development and tests: one JSON line per push in <storage>/push.log
//   stores — APNs and FCM; without keys an honest "not configured" (logged once), nothing is sent.
import { mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, existsSync, rmSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { isLang, type Lang } from '../shared/locales'

export type Platform = 'ios' | 'android'
export interface Device { token: string; platform: Platform; lang: Lang; created_at: string }
export interface PushMessage { title: string; body: string; data: Record<string, string> }
export type PushResult = 'ok' | 'invalid' | 'failed'

export interface PushSender {
  readonly name: string
  send(device: Device, m: PushMessage): Promise<PushResult>
}

export class LogPushSender implements PushSender {
  readonly name = 'log'
  constructor(private file: string) {}
  async send(device: Device, m: PushMessage): Promise<PushResult> {
    appendFileSync(this.file, JSON.stringify({ at: new Date().toISOString(), platform: device.platform, token: device.token.slice(0, 8), ...m }) + '\n')
    return 'ok'
  }
}

/**
 * Real stores. What is needed to switch them on (docs/mobile/04, "Push"):
 *  APNs: .p8 key, Key ID, Team ID, bundle id — HTTP/2 to api.push.apple.com, ES256 JWT, topic = bundle id.
 *  FCM:  service account of the Firebase project — HTTP v1 messages:send with an OAuth2 token.
 * An answer "token unregistered" (APNs 410 / FCM UNREGISTERED) → 'invalid': the device is forgotten.
 */
export class StoresPushSender implements PushSender {
  readonly name = 'stores'
  private warned = false
  async send(device: Device): Promise<PushResult> {
    if (!this.warned) { this.warned = true; console.warn(`[push] ${device.platform === 'ios' ? 'APNs' : 'FCM'} is not configured — pushes are not sent (docs/mobile/04)`) }
    return 'failed'
  }
}

export function makePushSender(kind: string, storage: string): PushSender {
  return kind === 'log' ? new LogPushSender(join(storage, 'push.log')) : new StoresPushSender()
}

export const PUSH_TOKEN_RE = /^[A-Za-z0-9:_\-.]{16,4096}$/

/** Devices of accounts: JSON file per account; one push token belongs to one account (the last who registered it) */
export class Devices {
  private dir: string
  private owner = new Map<string, string>()

  constructor(root: string) {
    this.dir = join(root, 'devices')
    mkdirSync(this.dir, { recursive: true })
    for (const f of readdirSync(this.dir)) {
      if (f.endsWith('.json')) for (const d of this.list(f.slice(0, -5))) this.owner.set(d.token, f.slice(0, -5))
    }
  }

  private path(a: string) { return join(this.dir, `${a}.json`) }
  list(a: string): Device[] {
    try { return existsSync(this.path(a)) ? JSON.parse(readFileSync(this.path(a), 'utf8')) : [] } catch { return [] }
  }
  private save(a: string, list: Device[]) {
    if (!list.length) { rmSync(this.path(a), { force: true }); return }
    const tmp = `${this.path(a)}.tmp`
    writeFileSync(tmp, JSON.stringify(list, null, 2))
    renameSync(tmp, this.path(a))
  }

  add(a: string, token: string, platform: Platform, lang: unknown) {
    const prev = this.owner.get(token)
    if (prev && prev !== a) this.remove(prev, token) // the phone changed hands (another account signed in)
    const list = this.list(a).filter((d) => d.token !== token)
    list.push({ token, platform, lang: isLang(lang) ? lang : 'en', created_at: new Date().toISOString() })
    this.save(a, list.slice(-10)) // at most 10 devices per account
    this.owner.set(token, a)
  }
  remove(a: string, token: string) {
    this.save(a, this.list(a).filter((d) => d.token !== token))
    if (this.owner.get(token) === a) this.owner.delete(token)
  }
  /** Account deleted or moved to a new phone: its old devices must not get pushes */
  removeAll(a: string) {
    for (const d of this.list(a)) this.owner.delete(d.token)
    rmSync(this.path(a), { force: true })
  }
}
