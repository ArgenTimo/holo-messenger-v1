// Entitlements (docs/mobile/06-monetization.md): what an account has unlocked — the free set + active records.
// A record says where it came from (purchase, grant, promo code, referral), until when (or forever) and what
// confirms it (ref: store transaction id, promo code…). Checked on the server at send time, not in the UI.
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { FREE_FEATURES, featuresOf, type Feature } from '../shared/catalog'

export type Source = 'purchase' | 'grant' | 'promo' | 'referral'

export interface Entitlement {
  sku: string
  source: Source
  granted_at: string
  /** absent — forever (one-time purchase); present — until this time (subscription, grant, promo, referral) */
  expires_at?: string
  /** what confirms it: store transaction, promo code, invitee id… — also the guard against repeats */
  ref?: string
}

export interface Promo {
  code: string
  sku: string
  days: number
  max_uses: number
  /** after this date the code can no longer be redeemed */
  valid_until?: string
  redeemed_by: string[]
}

const DAY = 86400_000

function readJson<T>(path: string, fallback: T): T {
  try { return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : fallback } catch { return fallback }
}
function writeJson(path: string, v: unknown) {
  const tmp = `${path}.tmp`
  writeFileSync(tmp, JSON.stringify(v, null, 2))
  renameSync(tmp, path)
}

export class Entitlements {
  private dir: string
  private promosPath: string
  /** store transactions: "store:id" → account; one purchase never unlocks two accounts */
  private txPath: string

  constructor(root: string) {
    this.dir = join(root, 'entitlements')
    mkdirSync(this.dir, { recursive: true })
    this.promosPath = join(this.dir, '_promos.json')
    this.txPath = join(this.dir, '_transactions.json')
  }

  private path(accountId: string) { return join(this.dir, `${accountId}.json`) }

  list(accountId: string): Entitlement[] { return readJson<Entitlement[]>(this.path(accountId), []) }

  /** Account deletion: its entitlements go (the person cancels the subscription in the store) */
  removeAll(accountId: string) { rmSync(this.path(accountId), { force: true }) }

  active(accountId: string | undefined, now = Date.now()): Entitlement[] {
    if (!accountId) return []
    return this.list(accountId).filter((e) => !e.expires_at || Date.parse(e.expires_at) > now)
  }

  /** The free set + everything from active records */
  features(accountId: string | undefined, now = Date.now()): Feature[] {
    const set = new Set<Feature>(FREE_FEATURES)
    for (const e of this.active(accountId, now)) for (const f of featuresOf(e.sku)) set.add(f)
    return [...set]
  }

  has(accountId: string | undefined, f: Feature, now = Date.now()) { return this.features(accountId, now).includes(f) }

  /** Add a record. With ref — no duplicates: the same purchase/code a second time changes nothing */
  add(accountId: string, e: Omit<Entitlement, 'granted_at'>, now = Date.now()): Entitlement {
    const list = this.list(accountId)
    const same = e.ref ? list.find((x) => x.source === e.source && x.ref === e.ref) : undefined
    if (same) return same
    const rec: Entitlement = { ...e, granted_at: new Date(now).toISOString() }
    writeJson(this.path(accountId), [...list, rec])
    return rec
  }

  grantDays(accountId: string, sku: string, source: Source, days: number, ref?: string, now = Date.now()) {
    return this.add(accountId, { sku, source, expires_at: new Date(now + days * DAY).toISOString(), ...(ref ? { ref } : {}) }, now)
  }

  /** Whose store transaction it is. The first to present it owns it */
  claimTransaction(key: string, accountId: string): boolean {
    const tx = readJson<Record<string, string>>(this.txPath, {})
    if (tx[key] && tx[key] !== accountId) return false
    if (!tx[key]) { tx[key] = accountId; writeJson(this.txPath, tx) }
    return true
  }

  // ---- promo codes ----
  promos(): Record<string, Promo> { return readJson<Record<string, Promo>>(this.promosPath, {}) }

  createPromo(p: Omit<Promo, 'redeemed_by'>): Promo {
    const all = this.promos()
    const promo: Promo = { ...p, code: p.code.toUpperCase(), redeemed_by: [] }
    all[promo.code] = promo
    writeJson(this.promosPath, all)
    return promo
  }

  /** 'ok' | 'unknown' — no such code | 'used' — this account already redeemed it | 'exhausted' — out of uses or expired */
  redeem(code: string, accountId: string, now = Date.now()): { result: 'ok' | 'unknown' | 'used' | 'exhausted'; entitlement?: Entitlement } {
    const all = this.promos()
    const p = all[String(code).trim().toUpperCase()]
    if (!p) return { result: 'unknown' }
    if (p.redeemed_by.includes(accountId)) return { result: 'used' }
    if (p.redeemed_by.length >= p.max_uses || (p.valid_until && Date.parse(p.valid_until) < now)) return { result: 'exhausted' }
    p.redeemed_by.push(accountId)
    writeJson(this.promosPath, all)
    return { result: 'ok', entitlement: this.grantDays(accountId, p.sku, 'promo', p.days, `promo:${p.code}`, now) }
  }
}
