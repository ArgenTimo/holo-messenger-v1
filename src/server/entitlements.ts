// Права (docs/mobile/06-monetization.md): что аккаунту открыто — бесплатное + активные записи.
// Запись — откуда пришло (покупка, выдача, промокод, реферал), до какого времени (или навсегда) и чем
// подтверждено (ref: id транзакции магазина, код промокода…). Проверка — на сервере при отправке, не в интерфейсе.
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { FREE_FEATURES, featuresOf, type Feature } from '../shared/catalog'

export type Source = 'purchase' | 'grant' | 'promo' | 'referral'

export interface Entitlement {
  sku: string
  source: Source
  granted_at: string
  /** нет — навсегда (разовая покупка); есть — до этого времени (подписка, выдача, промо, реферал) */
  expires_at?: string
  /** чем подтверждено: транзакция магазина, код промокода, id приглашённого… — по нему же защита от повторов */
  ref?: string
}

export interface Promo {
  code: string
  sku: string
  days: number
  max_uses: number
  /** после этой даты код не гасится */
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
  /** транзакции магазинов: «магазин:id» → аккаунт; одна покупка не открывает права двум аккаунтам */
  private txPath: string

  constructor(root: string) {
    this.dir = join(root, 'entitlements')
    mkdirSync(this.dir, { recursive: true })
    this.promosPath = join(this.dir, '_promos.json')
    this.txPath = join(this.dir, '_transactions.json')
  }

  private path(accountId: string) { return join(this.dir, `${accountId}.json`) }

  list(accountId: string): Entitlement[] { return readJson<Entitlement[]>(this.path(accountId), []) }

  /** Удаление аккаунта: его права — прочь (подписку человек отменяет в магазине) */
  removeAll(accountId: string) { rmSync(this.path(accountId), { force: true }) }

  active(accountId: string | undefined, now = Date.now()): Entitlement[] {
    if (!accountId) return []
    return this.list(accountId).filter((e) => !e.expires_at || Date.parse(e.expires_at) > now)
  }

  /** Бесплатное + всё из активных записей */
  features(accountId: string | undefined, now = Date.now()): Feature[] {
    const set = new Set<Feature>(FREE_FEATURES)
    for (const e of this.active(accountId, now)) for (const f of featuresOf(e.sku)) set.add(f)
    return [...set]
  }

  has(accountId: string | undefined, f: Feature, now = Date.now()) { return this.features(accountId, now).includes(f) }

  /** Добавить запись. С ref — без дублей: та же покупка/код второй раз ничего не меняет */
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

  /** Чья транзакция магазина. Первый, кто её предъявил, — владелец */
  claimTransaction(key: string, accountId: string): boolean {
    const tx = readJson<Record<string, string>>(this.txPath, {})
    if (tx[key] && tx[key] !== accountId) return false
    if (!tx[key]) { tx[key] = accountId; writeJson(this.txPath, tx) }
    return true
  }

  // ---- промокоды ----
  promos(): Record<string, Promo> { return readJson<Record<string, Promo>>(this.promosPath, {}) }

  createPromo(p: Omit<Promo, 'redeemed_by'>): Promo {
    const all = this.promos()
    const promo: Promo = { ...p, code: p.code.toUpperCase(), redeemed_by: [] }
    all[promo.code] = promo
    writeJson(this.promosPath, all)
    return promo
  }

  /** 'ok' | 'unknown' — нет такого | 'used' — этот аккаунт уже гасил | 'exhausted' — кончились погашения или срок */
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
