import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { startServer, postForm, waitStatus, type RunningServer } from './helpers/server'
import { QUALITIES, QUALITY } from '../src/shared/quality'
import { Store } from '../src/server/store'
import { Queue } from '../src/server/queue'
import { PRESETS } from '../src/shared/effects'

// "Ultra" holds the only GPU queue for up to 30 minutes (security review, 2026-10-10): from the internet it could
// keep the service busy. One "Ultra" per server, 3 a day per address, normal jobs go ahead of a waiting "Ultra".
const video = () => ({ name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })

describe('"Ultra" does not take over the service', () => {
  let s: RunningServer
  afterEach(async () => { await s?.stop() })
  const weights = () => {
    const w = mkdtempSync(join(mkdirSync('tests/.tmp', { recursive: true }) ?? 'tests/.tmp', 'w-'))
    for (const q of QUALITIES) writeFileSync(join(w, QUALITY[q].weights), '')
    return w
  }

  it('a second "Ultra" while the first is not done — 429 ultra_busy (also from the local network: capacity, not a per-address limit)', async () => {
    s = await startServer({ HOLO_WEIGHTS: weights(), HOLO_WORKER_DELAY_MS: '20000' })
    const a = await postForm(`${s.base}/api/v1/previews`, { mode: 'volumetric', quality: 'ultra' }, video())
    expect(a.status).toBe(202)
    const b = await postForm(`${s.base}/api/v1/previews`, { mode: 'volumetric', quality: 'ultra' }, video())
    expect(b.status).toBe(429)
    expect(b.json.code).toBe('ultra_busy')
    // standard quality — as always
    expect((await postForm(`${s.base}/api/v1/previews`, { mode: 'volumetric', quality: 'max' }, video())).status).toBe(202)
  }, 60000)

  // race: the check was at the entrance, but the job enters the queue after the video check (ffprobe) —
  // simultaneous requests both got through (security review, 2026-10-10)
  it('simultaneous "Ultra" requests — exactly one gets through', async () => {
    s = await startServer({ HOLO_WEIGHTS: weights(), HOLO_WORKER_DELAY_MS: '20000' })
    const rs = await Promise.all(Array.from({ length: 4 }, () => postForm(`${s.base}/api/v1/previews`, { mode: 'volumetric', quality: 'ultra' }, video())))
    expect(rs.map((r) => r.status).sort()).toEqual([202, 429, 429, 429])
  }, 60000)

  // the client drops the connection right after the upload: the slot used to be freed when the connection closed,
  // while the handler still queued the job — bypassing both the "Ultra" cap and the concurrency limit
  it('a request dropped after upload keeps its slot until its handler has finished', async () => {
    // the video check takes 3 s — the window in which dropping the connection used to free the slot
    s = await startServer({ HOLO_WEIGHTS: weights(), HOLO_WORKER_DELAY_MS: '20000', HOLO_ACCEPT_DELAY_MS: '3000' })
    const https = await import('node:https')
    const { ca } = await import('./helpers/server')
    const data = readFileSync('fixtures/long.webm')
    const boundary = 'b' + Math.random().toString(16).slice(2)
    const parts = [
      `--${boundary}\r\nContent-Disposition: form-data; name="mode"\r\n\r\nvolumetric\r\n`,
      `--${boundary}\r\nContent-Disposition: form-data; name="quality"\r\n\r\nultra\r\n`,
      `--${boundary}\r\nContent-Disposition: form-data; name="video"; filename="a.webm"\r\nContent-Type: video/webm\r\n\r\n`,
    ]
    const body = Buffer.concat([Buffer.from(parts.join('')), data, Buffer.from(`\r\n--${boundary}--\r\n`)])
    await new Promise<void>((done) => {
      const req = https.request(`${s.base}/api/v1/previews`, { method: 'POST', ca: ca(), headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': body.length } })
      req.on('error', () => {})
      req.end(body, () => setTimeout(() => { req.destroy(); done() }, 800)) // uploaded (file accepted) — then dropped
    })
    await new Promise((r) => setTimeout(r, 300))
    const second = await postForm(`${s.base}/api/v1/previews`, { mode: 'volumetric', quality: 'ultra' }, video())
    // either the first is still being checked and holds the slot, or it is already queued — in both cases the second fails
    expect(second.status).toBe(429)
    expect(second.json.code).toBe('ultra_busy')
  }, 60000)

  it('simultaneous drafts from one address — no more than the concurrent-processing limit', async () => {
    s = await startServer({ HOLO_WEIGHTS: weights(), HOLO_LIMIT_LAN: '1', HOLO_LIMIT_ACTIVE: '2', HOLO_WORKER_DELAY_MS: '20000' })
    const rs = await Promise.all(Array.from({ length: 5 }, () => postForm(`${s.base}/api/v1/previews`, { mode: 'flat' }, video())))
    expect(rs.filter((r) => r.status === 202)).toHaveLength(2)
    expect(rs.filter((r) => r.status === 429).every((r) => r.json.code === 'busy')).toBe(true)
  }, 60000)

  it('from one address — no more than 3 "Ultra" a day', async () => {
    s = await startServer({ HOLO_WEIGHTS: weights(), HOLO_LIMIT_LAN: '1', HOLO_LIMIT_ACTIVE: '10', HOLO_LIMIT_ULTRA_DAY: '2' })
    for (let i = 0; i < 2; i++) {
      const r = await postForm(`${s.base}/api/v1/previews`, { mode: 'volumetric', quality: 'ultra' }, video())
      expect(r.status, `#${i}`).toBe(202)
      await waitStatus(s.base, r.json.id, (j) => j.status === 'ready' || j.status === 'failed', 60000)
    }
    const r = await postForm(`${s.base}/api/v1/previews`, { mode: 'volumetric', quality: 'ultra' }, video())
    expect(r.status).toBe(429)
    expect(r.json.code).toBe('rate_limited')
  }, 120000)

  it('queue: normal messages are processed before a waiting "Ultra"', () => {
    const store = new Store(mkdtempSync(join('tests', '.tmp-q-')))
    const q = new Queue(store) as unknown as { pending: string[]; next(): string | undefined }
    const mk = (id: string, quality?: 'ultra' | 'max') => store.write({ id, token: id.slice(2, 14), delete_key: 'k', status: 'queued', progress: 0, mode: 'volumetric',
      effect: { id: 'clean', params: PRESETS.clean }, lifetime: 'days_7', height_m: 0.42, created_at: new Date().toISOString(), views: 0, ...(quality ? { quality } : {}) })
    mk('m_00000000000000a1', 'ultra'); mk('m_00000000000000b1'); mk('m_00000000000000b2', 'max')
    q.pending.push('m_00000000000000a1', 'm_00000000000000b1', 'm_00000000000000b2')
    expect([q.next(), q.next(), q.next()]).toEqual(['m_00000000000000b1', 'm_00000000000000b2', 'm_00000000000000a1'])
  })
})
