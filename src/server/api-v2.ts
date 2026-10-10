// API v2 — основа мобильного приложения (docs/mobile/04-api.md): аккаунты и ники, каталог, права, покупки через
// магазины, промокоды, рефералы, выдача на время. Сообщения пока идут через v1 (тот же конвейер); v1 понимает
// Authorization: Bearer — так сервер знает автора и проверяет права.
import express from 'express'
import { timingSafeEqual } from 'node:crypto'
import type { Accounts, Account } from './accounts'
import type { Entitlements } from './entitlements'
import { VerifyError, type StoreVerifier } from './store-verify'
import { CATALOG, FREE_FEATURES, featuresOf, isSku } from '../shared/catalog'
import { RateLimiter, clientAddress, isPrivateAddress, limitKey } from './limits'

export interface V2Config {
  adminToken: string
  /** «sku:дней» — что получают оба при регистрации по реферальной ссылке; пусто — без бонуса */
  referralGrant: string
  /** сколько приглашённых одного аккаунта дают бонус (защита от накрутки) */
  referralMax: number
  /** аккаунтов с одного адреса в час (своя сеть — без ограничения, как у сообщений) */
  accountsPerHour: number
  limitLan: boolean
  /** права проверяются при отправке (HOLO_MONETIZATION=on) — приложение рисует замки только тогда */
  enforced: boolean
  /** тестовые чеки «fake:…» (HOLO_STORE_VERIFIER=fake): эмулятор и разработка */
  testPurchases: boolean
}

export const bearer = (req: express.Request) => /^Bearer\s+(\S+)$/.exec(req.get('authorization') ?? '')?.[1]

export function registerV2(app: express.Express, d: { cfg: V2Config; accounts: Accounts; ents: Entitlements; verifier: StoreVerifier; hidden?: (viewer: string, target: string) => boolean }) {
  const { cfg, accounts, ents, verifier } = d
  const json = express.json({ limit: '4kb' })
  const accountLimit = new RateLimiter({ hour: cfg.accountsPerHour, day: cfg.accountsPerHour * 5 })

  const me = (req: express.Request, res: express.Response): Account | undefined => {
    const a = accounts.byToken(bearer(req))
    if (!a) res.status(401).json({ error: 'нужен токен аккаунта', code: 'unauthorized' })
    return a
  }
  const admin = (req: express.Request, res: express.Response) => {
    const t = bearer(req) ?? ''
    const ok = cfg.adminToken.length >= 16 && t.length === cfg.adminToken.length && timingSafeEqual(Buffer.from(t), Buffer.from(cfg.adminToken))
    if (!ok) res.status(401).json({ error: 'нужен токен администратора', code: 'unauthorized' })
    return ok
  }
  const entitlementsView = (id: string) => ({ features: ents.features(id), entitlements: ents.active(id) })

  // ---- аккаунт ----
  app.post('/api/v2/accounts', json, (req, res) => {
    const ip = clientAddress(req.socket.remoteAddress, req.get('x-forwarded-for'))
    if (cfg.limitLan || !isPrivateAddress(ip)) {
      const r = accountLimit.take(limitKey(ip))
      if (!r.ok) return void res.status(429).set('Retry-After', String(r.retryAfterS)).json({ error: 'слишком много аккаунтов с адреса', code: 'rate_limited', retry_after_s: r.retryAfterS })
    }
    const code = req.body?.referral_code
    const referrer = code === undefined ? undefined : typeof code === 'string' ? accounts.byReferralCode(code) : undefined
    if (code !== undefined && !referrer) return void res.status(422).json({ error: 'неизвестный реферальный код', code: 'invalid' })
    // реферал запоминается; бонус — когда приглашённый отправит первое сообщение (rewardReferral):
    // аккаунт бесплатен, и бонус за саму регистрацию набивали бы пачками
    const { account, token } = accounts.create(referrer?.id)
    res.status(201).json({ account_id: account.id, token, referral_code: account.referral_code })
  })

  app.get('/api/v2/me', (req, res) => {
    const a = me(req, res)
    if (a) res.json({ account_id: a.id, nick: a.nick ?? null, referral_code: a.referral_code })
  })

  app.patch('/api/v2/me', json, (req, res) => {
    const a = me(req, res)
    if (!a) return
    const r = accounts.setNick(a.id, req.body?.nick ?? '')
    if (r === 'invalid') return void res.status(422).json({ error: 'ник: 3–20 символов, латиница, цифры, _ и .', code: 'invalid' })
    if (r === 'taken') return void res.status(409).json({ error: 'ник занят', code: 'taken' })
    res.json({ nick: accounts.read(a.id)!.nick })
  })

  // профиль по нику — только ник: добавить в друзья (docs/mobile/01); больше о человеке ничего не отдаём
  app.get('/api/v2/users/:nick', (req, res) => {
    const a = accounts.byNick(String(req.params.nick))
    const viewer = accounts.byToken(bearer(req))
    // заблокировавший тебя (или заблокированный тобой) — «не найден», как будто его нет
    if (!a?.nick || a.banned_at || (viewer && d.hidden?.(viewer.id, a.id))) return void res.status(404).json({ error: 'не найдено', code: 'not_found' })
    res.json({ nick: a.nick })
  })

  // ---- каталог и права ----
  app.get('/api/v2/catalog', (_req, res) => { res.json({ free: FREE_FEATURES, products: CATALOG, enforced: cfg.enforced, test_purchases: cfg.testPurchases }) })

  app.get('/api/v2/me/entitlements', (req, res) => {
    const a = me(req, res)
    if (a) res.json(entitlementsView(a.id))
  })

  // ---- покупка через магазин: чек проверяет сервер у магазина ----
  app.post('/api/v2/purchases', json, async (req, res, next) => {
    try {
      const a = me(req, res)
      if (!a) return
      const { store, product_id, receipt } = req.body ?? {}
      if ((store !== 'apple' && store !== 'google') || !isSku(product_id) || typeof receipt !== 'string' || receipt.length > 20_000) {
        return void res.status(422).json({ error: 'store: apple | google, product_id из каталога, receipt', code: 'invalid' })
      }
      let v
      try { v = await verifier.verify(store, product_id, receipt) } catch (e) {
        if (e instanceof VerifyError) return void res.status(422).json({ error: e.message, code: e.code })
        throw e
      }
      if (v.productId !== product_id) return void res.status(422).json({ error: 'чек на другой продукт', code: 'mismatch' })
      const key = `${store}:${v.transactionId}`
      if (!ents.claimTransaction(key, a.id)) return void res.status(409).json({ error: 'покупка уже привязана к другому аккаунту', code: 'taken' })
      ents.add(a.id, { sku: product_id, source: 'purchase', ref: key, ...(v.expiresAt ? { expires_at: v.expiresAt } : {}) })
      res.json(entitlementsView(a.id))
    } catch (e) { next(e) }
  })

  app.post('/api/v2/promo/redeem', json, (req, res) => {
    const a = me(req, res)
    if (!a) return
    const r = ents.redeem(String(req.body?.code ?? ''), a.id)
    if (r.result === 'unknown') return void res.status(404).json({ error: 'нет такого промокода', code: 'not_found' })
    if (r.result === 'used') return void res.status(409).json({ error: 'промокод уже использован', code: 'used' })
    if (r.result === 'exhausted') return void res.status(410).json({ error: 'промокод закончился', code: 'exhausted' })
    res.json(entitlementsView(a.id))
  })

  // ---- администрирование: выдать на время, завести промокод ----
  app.post('/api/v2/admin/grants', json, (req, res) => {
    if (!admin(req, res)) return
    const { nick, account_id, sku, days } = req.body ?? {}
    const a = typeof nick === 'string' ? accounts.byNick(nick) : typeof account_id === 'string' ? accounts.read(account_id) : undefined
    if (!a) return void res.status(404).json({ error: 'аккаунт не найден', code: 'not_found' })
    if (!isSku(sku) || !(Number(days) > 0 && Number(days) <= 3650)) return void res.status(422).json({ error: 'sku из каталога, days 1..3650', code: 'invalid' })
    res.status(201).json(ents.grantDays(a.id, sku, 'grant', Number(days)))
  })

  app.post('/api/v2/admin/promos', json, (req, res) => {
    if (!admin(req, res)) return
    const { code, sku, days, max_uses, valid_until } = req.body ?? {}
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{3,32}$/.test(code) || !isSku(sku) || !(Number(days) > 0) || !(Number(max_uses) >= 1)) {
      return void res.status(422).json({ error: 'code 3–32 [A-Za-z0-9_-], sku из каталога, days > 0, max_uses ≥ 1', code: 'invalid' })
    }
    res.status(201).json(ents.createPromo({ code, sku, days: Number(days), max_uses: Number(max_uses), ...(typeof valid_until === 'string' ? { valid_until } : {}) }))
  })

  /**
   * Приглашённый отправил сообщение — бонус обоим (один раз на приглашённого; пригласившему — не больше
   * referralMax за всё время). Зовётся после успешной отправки сообщения автором с аккаунтом.
   */
  function rewardReferral(accountId: string) {
    const a = accounts.read(accountId)
    if (!a?.referred_by || a.referral_rewarded) return
    const [sku, days] = cfg.referralGrant.split(':')
    accounts.markRewarded(a.id)
    if (!isSku(sku) || !(Number(days) > 0) || accounts.rewardedCount(a.referred_by) > cfg.referralMax) return
    ents.grantDays(a.id, sku, 'referral', Number(days), `invited-by:${a.referred_by}`)
    ents.grantDays(a.referred_by, sku, 'referral', Number(days), `invited:${a.id}`)
  }

  return { featuresOf, rewardReferral }
}
