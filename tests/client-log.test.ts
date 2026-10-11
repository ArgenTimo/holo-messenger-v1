import { describe, it, expect, afterEach } from 'vitest'
import https from 'node:https'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { startServer, ca, type RunningServer } from './helpers/server'

const post = (url: string, body: string, type = 'application/json') => new Promise<number>((ok, fail) => {
  const r = https.request(url, { method: 'POST', ca: ca(), headers: { 'content-type': type, 'content-length': Buffer.byteLength(body) } }, (res) => { res.resume(); ok(res.statusCode!) })
  r.on('error', fail); r.end(body)
})

// Two friends' iPhones: the page and the video loaded, then nothing. There is no console on the phone:
// the viewer sends a short state snapshot itself (errors, video, shaders) — no personal data.
describe('viewer diagnostics from a phone', () => {
  let s: RunningServer
  afterEach(async () => { await s?.stop() })

  it('the snapshot is written as one line to client-errors.log; too large — 413; garbage — 400', async () => {
    s = await startServer()
    const url = `${s.base}/api/v1/client-log`
    expect(await post(url, JSON.stringify({ kind: 'snapshot', token: 'Pv3hVyymv3jT', info: { video: 'rs=4 0×0', gl: 'WebGL 2.0' } }))).toBe(204)
    expect(await post(url, JSON.stringify({ kind: 'x'.repeat(10), info: { big: 'y'.repeat(9000) } }))).toBe(413)
    expect(await post(url, 'not json', 'text/plain')).toBe(400)
    const log = readFileSync(join(s.storage, 'client-errors.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    expect(log).toHaveLength(1)
    expect(log[0]).toMatchObject({ kind: 'snapshot', token: 'Pv3hVyymv3jT', info: { video: 'rs=4 0×0' } })
    expect(log[0].ua).toBeTypeOf('string')
    expect(log[0].ip).toBeUndefined()
  })
})
