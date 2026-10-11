import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import https from 'node:https'
import { startServer, postForm, getJson, waitStatus, ca, type RunningServer } from './helpers/server'
import { PRESETS } from '../src/shared/effects'
import { CATALOG, FREE_FEATURES, featuresOf } from '../src/shared/catalog'

// Groundwork for the mobile app (2026-10-10, docs/mobile): accounts with a nick; rights (what was bought/granted)
// are stored and checked on the server — not in the UI. Monetization is enabled by a setting; off by default.

/** JSON request to API v2 */
function api(base: string, method: string, path: string, body?: unknown, token?: string, headers: Record<string, string> = {}): Promise<{ status: number; json: any }> {
  return new Promise((ok, fail) => {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    const req = https.request(base + path, {
      method, ca: ca(),
      headers: { ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    }, (res) => {
      let s = ''
      res.on('data', (c) => (s += c))
      res.on('end', () => { let json: any = {}; try { json = JSON.parse(s) } catch { /* empty */ } ok({ status: res.statusCode!, json }) })
    })
    req.on('error', fail)
    req.end(data)
  })
}
const video = () => ({ name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
const send = (base: string, fields: Record<string, string>, token?: string) =>
  postFormAuth(base + '/api/v1/messages', { mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7', ...fields }, token)

function postFormAuth(url: string, fields: Record<string, string>, token?: string) {
  if (!token) return postForm(url, fields, video())
  // postForm has no headers: our own multipart with Authorization
  const boundary = 'b' + Math.random().toString(16).slice(2)
  const v = video()
  const body = Buffer.concat([
    ...Object.entries(fields).map(([k, val]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${val}\r\n`)),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="video"; filename="${v.filename}"\r\nContent-Type: ${v.type}\r\n\r\n`), v.data, Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  return new Promise<{ status: number; json: any }>((ok, fail) => {
    const req = https.request(url, { method: 'POST', ca: ca(), headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': body.length, authorization: `Bearer ${token}` } }, (res) => {
      let s = ''; res.on('data', (c) => (s += c)); res.on('end', () => ok({ status: res.statusCode!, json: JSON.parse(s || '{}') }))
    })
    req.on('error', fail); req.end(body)
  })
}

describe('catalog', () => {
  it('free: standard quality and basic effects; products grant rights', () => {
    expect(FREE_FEATURES).toContain('quality:standard')
    expect(FREE_FEATURES).toContain('effect:hologram_classic')
    expect(FREE_FEATURES).not.toContain('quality:ultra')
    for (const p of CATALOG) expect(featuresOf(p.sku).length, p.sku).toBeGreaterThan(0)
    expect(featuresOf('pro')).toEqual(expect.arrayContaining(['quality:max', 'quality:ultra', 'effect:burn']))
  })
})

describe('accounts and rights', () => {
  let s: RunningServer
  afterEach(async () => { await s?.stop() })

  it('an account per device: token; the nick is unique and validated; profile by nick', async () => {
    s = await startServer()
    const a = await api(s.base, 'POST', '/api/v2/accounts', {})
    expect(a.status).toBe(201)
    expect(a.json.token).toMatch(/^[A-Za-z0-9_-]{32,}$/)
    expect(a.json.referral_code).toBeTruthy()
    expect((await api(s.base, 'PATCH', '/api/v2/me', { nick: 'Anya_01' }, a.json.token)).status).toBe(200)
    const b = await api(s.base, 'POST', '/api/v2/accounts', {})
    expect((await api(s.base, 'PATCH', '/api/v2/me', { nick: 'anya_01' }, b.json.token)).status, 'nick taken case-insensitively').toBe(409)
    expect((await api(s.base, 'PATCH', '/api/v2/me', { nick: 'a' }, b.json.token)).status).toBe(422)
    expect((await api(s.base, 'PATCH', '/api/v2/me', { nick: 'ök' }, b.json.token)).status).toBe(422)
    const prof = await api(s.base, 'GET', '/api/v2/users/anya_01')
    expect(prof.json).toEqual({ nick: 'anya_01' })
    expect((await api(s.base, 'GET', '/api/v2/me')).status, 'no token').toBe(401)
    expect((await api(s.base, 'GET', '/api/v2/me', undefined, 'x'.repeat(40))).status, 'foreign token').toBe(401)
    // the token is not stored on disk — only its hash
    const raw = readFileSync(`${s.storage}/accounts/${a.json.account_id}.json`, 'utf8')
    expect(raw).not.toContain(a.json.token)
  })

  it('monetization off (default): everything as before — any quality and effect', async () => {
    s = await startServer()
    const r = await send(s.base, { effect_id: 'burn', effect: JSON.stringify(PRESETS.burn), mode: 'volumetric', quality: 'max' })
    expect(r.status).toBe(202)
  })

  it('monetization on: locked content — 402 locked at the server level; free content is allowed', async () => {
    s = await startServer({ HOLO_MONETIZATION: 'on' })
    const anon = await send(s.base, { effect_id: 'burn', effect: JSON.stringify(PRESETS.burn) })
    expect(anon.status).toBe(402)
    expect(anon.json.code).toBe('locked')
    expect(anon.json.features).toContain('effect:burn')
    expect(anon.json.products).toEqual(expect.arrayContaining(['pro']))
    const q = await postForm(`${s.base}/api/v1/previews`, { mode: 'volumetric', quality: 'max' }, video())
    expect(q.status).toBe(402)
    expect((await send(s.base, {})).status, 'free').toBe(202)
  })

  it('a store purchase (test verifier) grants rights; repeating the same purchase creates no duplicates', async () => {
    s = await startServer({ HOLO_MONETIZATION: 'on', HOLO_STORE_VERIFIER: 'fake' })
    const a = await api(s.base, 'POST', '/api/v2/accounts', {})
    const t = a.json.token
    expect((await send(s.base, { effect_id: 'burn', effect: JSON.stringify(PRESETS.burn) }, t)).status).toBe(402)
    const p = await api(s.base, 'POST', '/api/v2/purchases', { store: 'google', product_id: 'pack.fire', receipt: 'fake:txn-1:pack.fire' }, t)
    expect(p.status).toBe(200)
    expect(p.json.features).toEqual(expect.arrayContaining(['effect:burn']))
    expect((await api(s.base, 'POST', '/api/v2/purchases', { store: 'google', product_id: 'pack.fire', receipt: 'fake:txn-1:pack.fire' }, t)).status).toBe(200)
    const me = await api(s.base, 'GET', '/api/v2/me/entitlements', undefined, t)
    expect(me.json.entitlements.filter((e: any) => e.sku === 'pack.fire')).toHaveLength(1)
    expect((await send(s.base, { effect_id: 'burn', effect: JSON.stringify(PRESETS.burn) }, t)).status).toBe(202)
    // receipt for a different product — rejected
    expect((await api(s.base, 'POST', '/api/v2/purchases', { store: 'google', product_id: 'pro', receipt: 'fake:txn-2:pack.fire' }, t)).status).toBe(422)
    // real stores without keys — an honest refusal, not "bought for free"
    expect((await api(s.base, 'POST', '/api/v2/purchases', { store: 'apple', product_id: 'pro', receipt: 'x' }, t)).status).toBe(422)
  })

  it('a timed grant (admin), a promo code and a referral link — rights that expire', async () => {
    s = await startServer({ HOLO_MONETIZATION: 'on', HOLO_ADMIN_TOKEN: 'admin-secret-token-123', HOLO_REFERRAL_GRANT: 'pro:7' })
    // a free message to "activate" the invitee
    const a = await api(s.base, 'POST', '/api/v2/accounts', {})
    await api(s.base, 'PATCH', '/api/v2/me', { nick: 'tester' }, a.json.token)
    // admin: not without a token
    expect((await api(s.base, 'POST', '/api/v2/admin/grants', { nick: 'tester', sku: 'quality.max', days: 3 })).status).toBe(401)
    const g = await api(s.base, 'POST', '/api/v2/admin/grants', { nick: 'tester', sku: 'quality.max', days: 3 }, 'admin-secret-token-123')
    expect(g.status).toBe(201)
    const ent = (await api(s.base, 'GET', '/api/v2/me/entitlements', undefined, a.json.token)).json
    const max = ent.entitlements.find((e: any) => e.sku === 'quality.max')
    expect(max.source).toBe('grant')
    expect(Date.parse(max.expires_at) - Date.now()).toBeGreaterThan(2.9 * 86400_000)
    expect(ent.features).toContain('quality:max')
    // promo code: create (admin), redeem; not twice by the same account; redemption limit
    expect((await api(s.base, 'POST', '/api/v2/admin/promos', { code: 'FIRE24', sku: 'pack.fire', days: 1, max_uses: 1 }, 'admin-secret-token-123')).status).toBe(201)
    expect((await api(s.base, 'POST', '/api/v2/promo/redeem', { code: 'fire24' }, a.json.token)).status).toBe(200)
    expect((await api(s.base, 'POST', '/api/v2/promo/redeem', { code: 'FIRE24' }, a.json.token)).status).toBe(409)
    const b = await api(s.base, 'POST', '/api/v2/accounts', {})
    expect((await api(s.base, 'POST', '/api/v2/promo/redeem', { code: 'FIRE24' }, b.json.token)).status, 'redemption limit').toBe(410)
    // referral: the bonus is not given on sign-up (accounts are free — that was used to farm "Pro"), but when the invitee
    // sends their first message (security review, 2026-10-10); once per invitee
    const hasPro = async (tok: string) => (await api(s.base, 'GET', '/api/v2/me/entitlements', undefined, tok)).json
      .entitlements.filter((x: any) => x.sku === 'pro' && x.source === 'referral').length
    const c = await api(s.base, 'POST', '/api/v2/accounts', { referral_code: a.json.referral_code })
    expect(c.status).toBe(201)
    expect(await hasPro(c.json.token), 'sign-up by itself gives nothing').toBe(0)
    expect(await hasPro(a.json.token)).toBe(0)
    const sentMsg = await send(s.base, {}, c.json.token)
    expect(sentMsg.status).toBe(202)
    expect(await hasPro(c.json.token)).toBe(1)
    expect(await hasPro(a.json.token)).toBe(1)
    await send(s.base, {}, c.json.token) // second message — the bonus is not repeated
    expect(await hasPro(a.json.token)).toBe(1)
    expect((await api(s.base, 'POST', '/api/v2/accounts', { referral_code: 'NOPE' })).status).toBe(422)
  })

  it('the referral bonus for the inviter — no more than the lifetime cap', async () => {
    s = await startServer({ HOLO_REFERRAL_GRANT: 'pro:7', HOLO_REFERRAL_MAX: '2' })
    const a = await api(s.base, 'POST', '/api/v2/accounts', {})
    for (let i = 0; i < 3; i++) {
      const c = await api(s.base, 'POST', '/api/v2/accounts', { referral_code: a.json.referral_code })
      expect((await send(s.base, {}, c.json.token)).status).toBe(202)
    }
    const e = (await api(s.base, 'GET', '/api/v2/me/entitlements', undefined, a.json.token)).json
    expect(e.entitlements.filter((x: any) => x.source === 'referral')).toHaveLength(2)
  }, 60000)

  it('once is one-time only for the recipient: the author views as often as they like', async () => {
    s = await startServer()
    const r = await send(s.base, { lifetime: 'once' })
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready')
    const m = (u: string, h: Record<string, string> = {}) => api(s.base, 'GET', `/api/v1/bundles/${r.json.token}/manifest.json`, undefined, undefined, h)
    for (let i = 0; i < 3; i++) expect((await m('', { 'x-holo-author': r.json.delete_key })).status).toBe(200)
    const rec = JSON.parse(readFileSync(`${s.storage}/messages/${r.json.id}.json`, 'utf8'))
    expect(rec.views, 'author views are not counted').toBe(0)
    expect((await m('')).status).toBe(200)
    expect(JSON.parse(readFileSync(`${s.storage}/messages/${r.json.id}.json`, 'utf8')).views).toBe(1)
    // a foreign key — an ordinary viewer
    expect((await m('', { 'x-holo-author': 'wrong' })).status).toBe(200)
    expect(JSON.parse(readFileSync(`${s.storage}/messages/${r.json.id}.json`, 'utf8')).views).toBe(2)
    expect((await getJson(`${s.base}/api/v1/messages/${r.json.id}/status`)).status).toBe(200)
  })
})
