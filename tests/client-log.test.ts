import { describe, it, expect, afterEach } from 'vitest'
import https from 'node:https'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { startServer, ca, type RunningServer } from './helpers/server'

const post = (url: string, body: string, type = 'application/json') => new Promise<number>((ok, fail) => {
  const r = https.request(url, { method: 'POST', ca: ca(), headers: { 'content-type': type, 'content-length': Buffer.byteLength(body) } }, (res) => { res.resume(); ok(res.statusCode!) })
  r.on('error', fail); r.end(body)
})

// iPhone у двух знакомых: страница и видео загрузились, дальше — ничего. Консоли на телефоне нет:
// просмотрщик сам присылает короткий снимок состояния (ошибки, видео, шейдеры) — без личных данных.
describe('диагностика просмотра с телефона', () => {
  let s: RunningServer
  afterEach(async () => { await s?.stop() })

  it('снимок пишется строкой в client-errors.log; большой — 413; мусор — 400', async () => {
    s = await startServer()
    const url = `${s.base}/api/v1/client-log`
    expect(await post(url, JSON.stringify({ kind: 'snapshot', token: 'Pv3hVyymv3jT', info: { video: 'rs=4 0×0', gl: 'WebGL 2.0' } }))).toBe(204)
    expect(await post(url, JSON.stringify({ kind: 'x'.repeat(10), info: { big: 'y'.repeat(9000) } }))).toBe(413)
    expect(await post(url, 'не json', 'text/plain')).toBe(400)
    const log = readFileSync(join(s.storage, 'client-errors.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    expect(log).toHaveLength(1)
    expect(log[0]).toMatchObject({ kind: 'snapshot', token: 'Pv3hVyymv3jT', info: { video: 'rs=4 0×0' } })
    expect(log[0].ua).toBeTypeOf('string')
    expect(log[0].ip).toBeUndefined()
  })
})
