import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { clientAddress, isPrivateAddress, limitKey, RateLimiter } from '../src/server/limits'
import { startServer, postForm, type RunningServer } from './helpers/server'
import { PRESETS } from '../src/shared/effects'

// Per-address limits (docs/09): 10 messages an hour, 30 a day, 2 concurrent jobs; over the limit — 429
// with an honest wait time. The service is open to the internet via ngrok and does heavy GPU work.
describe('client address', () => {
  it('behind a local ngrok — the last X-Forwarded-For address (appended by ngrok, cannot be forged)', () => {
    expect(clientAddress('127.0.0.1', '203.0.113.7')).toBe('203.0.113.7')
    expect(clientAddress('::ffff:127.0.0.1', '6.6.6.6, 203.0.113.7')).toBe('203.0.113.7')
    expect(clientAddress('::1', undefined)).toBe('::1')
  })
  it('directly from the network — the connection address; X-Forwarded-For from others is not trusted', () => {
    expect(clientAddress('192.168.1.20', '203.0.113.7')).toBe('192.168.1.20')
    expect(clientAddress('::ffff:198.51.100.4', undefined)).toBe('198.51.100.4')
  })
  it('through the tunnel with a broken X-Forwarded-For — not "local network" but a shared limited key', () => {
    for (const xff of ['garbage', '', ' , ', '127.0.0.1, not-an-ip']) {
      const a = clientAddress('127.0.0.1', xff)
      expect(isPrivateAddress(a), JSON.stringify(xff)).toBe(false)
    }
    // the tunnel appended a "local network" address (should not happen, but must not go unlimited either)
    expect(isPrivateAddress(clientAddress('127.0.0.1', '1.2.3.4, 192.168.0.5'))).toBe(false)
  })
  it('IPv6 — per /64 block: changing the address within the provider block gives no new limit', () => {
    const a = limitKey(clientAddress('127.0.0.1', '2a02:26f7:cb02:5297:1111:2222:3333:4444'))
    const b = limitKey(clientAddress('127.0.0.1', '2a02:26f7:cb02:5297:aaaa::1'))
    const c = limitKey(clientAddress('127.0.0.1', '2a02:26f7:cb02:5298::1'))
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(limitKey('203.0.113.7')).toBe('203.0.113.7')
    expect(limitKey(clientAddress('127.0.0.1', '2a02:26f7:cb02:5297::'))).toBe(a) // compressed notation — the same block
  })

  it('local networks', () => {
    for (const a of ['127.0.0.1', '::1', '10.1.2.3', '172.16.0.1', '172.31.255.1', '192.168.100.5', 'fd12::1', 'fe80::1']) expect(isPrivateAddress(a), a).toBe(true)
    for (const a of ['8.8.8.8', '172.32.0.1', '203.0.113.7', '2a02:26f7::1']) expect(isPrivateAddress(a), a).toBe(false)
  })
})

describe('counter', () => {
  it('10 an hour, 30 a day — sliding windows; the answer says how long to wait', () => {
    const lim = new RateLimiter({ hour: 10, day: 30 })
    const t0 = Date.parse('2026-10-09T12:00:00Z')
    for (let i = 0; i < 10; i++) expect(lim.take('a', t0 + i * 1000).ok).toBe(true)
    const no = lim.take('a', t0 + 20_000)
    expect(no.ok).toBe(false)
    expect(no.retryAfterS).toBeGreaterThan(3500)
    expect(no.retryAfterS).toBeLessThanOrEqual(3600)
    expect(lim.take('b', t0 + 20_000).ok, 'another address — its own count').toBe(true)
    expect(lim.take('a', t0 + 3601_000).ok, 'an hour later — allowed again').toBe(true)
  })
  it('peek — a check before accepting the file, does not count the attempt', () => {
    const lim = new RateLimiter({ hour: 1, day: 30 })
    const t0 = Date.parse('2026-10-09T12:00:00Z')
    expect(lim.peek('a', t0).ok).toBe(true)
    expect(lim.peek('a', t0).ok).toBe(true)
    expect(lim.take('a', t0).ok).toBe(true)
    expect(lim.peek('a', t0 + 1000).ok).toBe(false)
  })
})

describe('limits on the server', () => {
  let s: RunningServer
  afterEach(async () => { await s?.stop() })
  const video = () => ({ name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
  const send = () => postForm(`${s.base}/api/v1/messages`, { mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7' }, video())

  it('over the limit — 429 with a code and wait time; the local network is unlimited by default', async () => {
    s = await startServer({ HOLO_LIMIT_HOUR: '2', HOLO_LIMIT_LAN: '1', HOLO_LIMIT_ACTIVE: '10' }) // testing the hourly limit, not the concurrent one
    expect((await send()).status).toBe(202)
    expect((await send()).status).toBe(202)
    const r = await send()
    expect(r.status).toBe(429)
    expect(r.json.code).toBe('rate_limited')
    expect(r.json.retry_after_s).toBeGreaterThan(0)
    expect(Number(r.headers['retry-after'])).toBe(r.json.retry_after_s)
    await s.stop()
    s = await startServer({ HOLO_LIMIT_HOUR: '2', HOLO_LIMIT_ACTIVE: '1' }) // by default the local network is not limited
    for (let i = 0; i < 3; i++) expect((await send()).status).toBe(202)
  }, 120000)

  it('concurrent jobs per address — no more than the limit', async () => {
    s = await startServer({ HOLO_LIMIT_ACTIVE: '2', HOLO_LIMIT_LAN: '1', HOLO_WORKER_DELAY_MS: '20000' })
    expect((await postForm(`${s.base}/api/v1/previews`, { mode: 'flat' }, video())).status).toBe(202)
    expect((await postForm(`${s.base}/api/v1/previews`, { mode: 'flat' }, video())).status).toBe(202)
    const r = await postForm(`${s.base}/api/v1/previews`, { mode: 'flat' }, video())
    expect(r.status).toBe(429)
    expect(r.json.code).toBe('busy')
  }, 120000)
})
