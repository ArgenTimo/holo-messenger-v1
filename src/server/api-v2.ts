// API v2 — the base of the mobile app (docs/mobile/04-api.md): accounts and nicks, catalog, entitlements, purchases through
// the stores, promo codes, referrals, time-limited grants. Holo messages still go through v1 (same pipeline); v1 understands
// Authorization: Bearer — that is how the server knows the author and checks entitlements.
import express from 'express'
import { timingSafeEqual } from 'node:crypto'
import { NICK_RE, type Accounts, type Account } from './accounts'
import { TOKEN_RE } from './tokens'
import type { Entitlements } from './entitlements'
import { VerifyError, type StoreVerifier } from './store-verify'
import { CATALOG, FREE_FEATURES, featuresOf, isSku } from '../shared/catalog'
import { RateLimiter, clientAddress, isPrivateAddress, limitKey } from './limits'

export interface V2Config {
  adminToken: string
  /** "sku:days" — what both sides get for a referral; empty — no bonus */
  referralGrant: string
  /** how many invitees of one account earn a bonus (anti-farming) */
  referralMax: number
  /** accounts per address per hour (local network unlimited, as for messages) */
  accountsPerHour: number
  limitLan: boolean
  /** entitlements are checked at send time (HOLO_MONETIZATION=on) — the app draws locks only then */
  enforced: boolean
  /** test receipts "fake:…" (HOLO_STORE_VERIFIER=fake): emulator and development */
  testPurchases: boolean
}

export const bearer = (req: express.Request) => /^Bearer\s+(\S+)$/.exec(req.get('authorization') ?? '')?.[1]

export function registerV2(app: express.Express, d: { cfg: V2Config; accounts: Accounts; ents: Entitlements; verifier: StoreVerifier; hidden?: (viewer: string, target: string) => boolean }) {
  const { cfg, accounts, ents, verifier } = d
  const json = express.json({ limit: '4kb' })
  const accountLimit = new RateLimiter({ hour: cfg.accountsPerHour, day: cfg.accountsPerHour * 5 })

  const me = (req: express.Request, res: express.Response): Account | undefined => {
    const a = accounts.byToken(bearer(req))
    if (!a) res.status(401).json({ error: 'account token required', code: 'unauthorized' })
    return a
  }
  const admin = (req: express.Request, res: express.Response) => {
    const t = bearer(req) ?? ''
    const ok = cfg.adminToken.length >= 16 && t.length === cfg.adminToken.length && timingSafeEqual(Buffer.from(t), Buffer.from(cfg.adminToken))
    if (!ok) res.status(401).json({ error: 'admin token required', code: 'unauthorized' })
    return ok
  }
  const entitlementsView = (id: string) => ({ features: ents.features(id), entitlements: ents.active(id) })

  // ---- account ----
  app.post('/api/v2/accounts', json, (req, res) => {
    const ip = clientAddress(req.socket.remoteAddress, req.get('x-forwarded-for'))
    if (cfg.limitLan || !isPrivateAddress(ip)) {
      const r = accountLimit.take(limitKey(ip))
      if (!r.ok) return void res.status(429).set('Retry-After', String(r.retryAfterS)).json({ error: 'too many accounts from this address', code: 'rate_limited', retry_after_s: r.retryAfterS })
    }
    const code = req.body?.referral_code
    const referrer = code === undefined ? undefined : typeof code === 'string' ? accounts.byReferralCode(code) : undefined
    if (code !== undefined && !referrer) return void res.status(422).json({ error: 'unknown referral code', code: 'invalid' })
    // the referral is remembered; the bonus comes when the invitee sends a first message (rewardReferral):
    // accounts are free, so a bonus for signing up alone would be farmed in bulk
    const { account, token } = accounts.create(referrer?.id)
    res.status(201).json({ account_id: account.id, token, referral_code: account.referral_code })
  })

  app.get('/api/v2/me', (req, res) => {
    const a = me(req, res)
    if (a) res.json({ account_id: a.id, nick: a.nick ?? null, referral_code: a.referral_code, add_policy: a.add_policy ?? 'everyone' })
  })

  // nick and/or privacy ("who can add me by nick": everyone | invite — only people with my invite link)
  app.patch('/api/v2/me', json, (req, res) => {
    const a = me(req, res)
    if (!a) return
    const b = req.body ?? {}
    if (b.add_policy !== undefined && b.add_policy !== 'everyone' && b.add_policy !== 'invite') return void res.status(422).json({ error: 'add_policy: everyone | invite', code: 'invalid' })
    if (b.nick === undefined && b.add_policy === undefined) return void res.status(422).json({ error: 'nick or add_policy', code: 'invalid' })
    if (b.nick !== undefined) {
      const r = accounts.setNick(a.id, b.nick)
      if (r === 'invalid') return void res.status(422).json({ error: 'nick: 3–20 characters, Latin letters, digits, _ and .', code: 'invalid' })
      if (r === 'taken') return void res.status(409).json({ error: 'nick is taken', code: 'taken' })
    }
    if (b.add_policy !== undefined) accounts.setAddPolicy(a.id, b.add_policy)
    const now = accounts.read(a.id)!
    res.json({ nick: now.nick ?? null, add_policy: now.add_policy ?? 'everyone' })
  })

  // Nick check while typing — always 200 (a free nick is not an error): valid — fits the rules; available — nobody has it
  // (choosing your own); found — someone you can see has it (adding a friend); invite_only — they accept only invite links
  app.get('/api/v2/nicks/:nick', (req, res) => {
    const nick = String(req.params.nick).trim().toLowerCase()
    const valid = NICK_RE.test(nick)
    const t = valid ? accounts.byNick(nick) : undefined
    const viewer = accounts.byToken(bearer(req))
    const found = !!t?.nick && !t.banned_at && !(viewer && d.hidden?.(viewer.id, t.id))
    res.set('Cache-Control', 'no-store').json({ nick, valid, available: valid && !t, found, ...(found && t!.add_policy === 'invite' ? { invite_only: true } : {}) })
  })

  // A public demo hologram for the welcome screen ("see it in your room" before signing up): HOLO_DEMO_TOKEN
  app.get('/api/v1/demo', (_req, res) => {
    const token = process.env.HOLO_DEMO_TOKEN ?? ''
    res.set('Cache-Control', 'max-age=300').json({ token: TOKEN_RE.test(token) ? token : null })
  })

  // profile by nick — just the nick: to add as a friend (docs/mobile/01); nothing else about the person is returned
  app.get('/api/v2/users/:nick', (req, res) => {
    const a = accounts.byNick(String(req.params.nick))
    const viewer = accounts.byToken(bearer(req))
    // someone who blocked you (or whom you blocked) is "not found", as if they didn't exist
    if (!a?.nick || a.banned_at || (viewer && d.hidden?.(viewer.id, a.id))) return void res.status(404).json({ error: 'not found', code: 'not_found' })
    res.json({ nick: a.nick })
  })

  // ---- catalog and entitlements ----
  app.get('/api/v2/catalog', (_req, res) => { res.json({ free: FREE_FEATURES, products: CATALOG, enforced: cfg.enforced, test_purchases: cfg.testPurchases }) })

  app.get('/api/v2/me/entitlements', (req, res) => {
    const a = me(req, res)
    if (a) res.json(entitlementsView(a.id))
  })

  // ---- store purchase: the server verifies the receipt with the store ----
  app.post('/api/v2/purchases', json, async (req, res, next) => {
    try {
      const a = me(req, res)
      if (!a) return
      const { store, product_id, receipt } = req.body ?? {}
      if ((store !== 'apple' && store !== 'google') || !isSku(product_id) || typeof receipt !== 'string' || receipt.length > 20_000) {
        return void res.status(422).json({ error: 'store: apple | google, product_id from the catalog, receipt', code: 'invalid' })
      }
      let v
      try { v = await verifier.verify(store, product_id, receipt) } catch (e) {
        if (e instanceof VerifyError) return void res.status(422).json({ error: e.message, code: e.code })
        throw e
      }
      if (v.productId !== product_id) return void res.status(422).json({ error: 'receipt is for another product', code: 'mismatch' })
      const key = `${store}:${v.transactionId}`
      if (!ents.claimTransaction(key, a.id)) return void res.status(409).json({ error: 'purchase is already linked to another account', code: 'taken' })
      ents.add(a.id, { sku: product_id, source: 'purchase', ref: key, ...(v.expiresAt ? { expires_at: v.expiresAt } : {}) })
      res.json(entitlementsView(a.id))
    } catch (e) { next(e) }
  })

  app.post('/api/v2/promo/redeem', json, (req, res) => {
    const a = me(req, res)
    if (!a) return
    const r = ents.redeem(String(req.body?.code ?? ''), a.id)
    if (r.result === 'unknown') return void res.status(404).json({ error: 'no such promo code', code: 'not_found' })
    if (r.result === 'used') return void res.status(409).json({ error: 'promo code already used', code: 'used' })
    if (r.result === 'exhausted') return void res.status(410).json({ error: 'promo code exhausted', code: 'exhausted' })
    res.json(entitlementsView(a.id))
  })

  // ---- administration: time-limited grants, creating promo codes ----
  app.post('/api/v2/admin/grants', json, (req, res) => {
    if (!admin(req, res)) return
    const { nick, account_id, sku, days } = req.body ?? {}
    const a = typeof nick === 'string' ? accounts.byNick(nick) : typeof account_id === 'string' ? accounts.read(account_id) : undefined
    if (!a) return void res.status(404).json({ error: 'account not found', code: 'not_found' })
    if (!isSku(sku) || !(Number(days) > 0 && Number(days) <= 3650)) return void res.status(422).json({ error: 'sku from the catalog, days 1..3650', code: 'invalid' })
    res.status(201).json(ents.grantDays(a.id, sku, 'grant', Number(days)))
  })

  app.post('/api/v2/admin/promos', json, (req, res) => {
    if (!admin(req, res)) return
    const { code, sku, days, max_uses, valid_until } = req.body ?? {}
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{3,32}$/.test(code) || !isSku(sku) || !(Number(days) > 0) || !(Number(max_uses) >= 1)) {
      return void res.status(422).json({ error: 'code 3–32 [A-Za-z0-9_-], sku from the catalog, days > 0, max_uses ≥ 1', code: 'invalid' })
    }
    res.status(201).json(ents.createPromo({ code, sku, days: Number(days), max_uses: Number(max_uses), ...(typeof valid_until === 'string' ? { valid_until } : {}) }))
  })

  /**
   * The invitee sent a message — a bonus for both (once per invitee; the inviter gets at most
   * referralMax all-time). Called after a message is sent successfully by an author with an account.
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
