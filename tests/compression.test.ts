import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { startServer, postForm, get, waitStatus, type RunningServer } from './helpers/server'
import { PRESETS } from '../src/shared/effects'

// Pages are now a single file (~650 KB, see vite.config.ts) — they must be compressed over mobile networks.
// Video is not compressed and is served in ranges, as before (Range — for seeking and iOS).
describe('response compression', () => {
  let s: RunningServer
  afterEach(async () => { await s?.stop() })

  it('recipient page — gzip; atlas — uncompressed, Range → 206', async () => {
    s = await startServer()
    const r = await postForm(`${s.base}/api/v1/messages`, { mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7' },
      { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready')
    const page = await get(`${s.base}/m/${r.json.token}`, { 'Accept-Encoding': 'gzip' })
    expect(page.status).toBe(200)
    expect(page.headers['content-encoding']).toBe('gzip')
    const atlas = await get(`${s.base}/api/v1/bundles/${r.json.token}/atlas.mp4`, { 'Accept-Encoding': 'gzip', Range: 'bytes=0-99' })
    expect(atlas.status).toBe(206)
    expect(atlas.headers['content-encoding']).toBeUndefined()
    expect(atlas.body.length).toBe(100)
  })
})
