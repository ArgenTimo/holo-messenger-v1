import { describe, it, expect, afterEach } from 'vitest'
import https from 'node:https'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { startServer, postForm, getJson, waitStatus, ca, type RunningServer } from './helpers/server'
import { PRESETS } from '../src/shared/effects'

const video = () => ({ name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
const del = (url: string) => new Promise<number>((ok, fail) => https.request(url, { method: 'DELETE', ca: ca() }, (r) => { r.resume(); ok(r.statusCode!) }).on('error', fail).end())

// Жалоба 2026-10-09: включил объём — пошло «обычное», выбрал «Максимум» — ждёшь, пока достроится ненужное обычное.
// Очередь одна; черновики, которые человек уже не смотрит, студия отменяет, и выбранный идёт сразу.
describe('отмена черновика', () => {
  let s: RunningServer
  afterEach(async () => { await s?.stop() })

  it('идущий и ждущий в очереди отменяются, следующий начинается сразу', async () => {
    s = await startServer({ HOLO_WORKER_DELAY_MS: '20000' })
    const a = await postForm(`${s.base}/api/v1/previews`, { mode: 'volumetric' }, video())
    const b = await postForm(`${s.base}/api/v1/previews`, { mode: 'flat' }, video())
    await waitStatus(s.base, a.json.id, (j) => j.status === 'processing')
    expect(await del(`${s.base}/api/v1/previews/${b.json.id}`)).toBe(204) // ждал в очереди
    expect(await del(`${s.base}/api/v1/previews/${a.json.id}`)).toBe(204) // уже шёл
    const t0 = Date.now()
    const c = await postForm(`${s.base}/api/v1/previews`, { mode: 'volumetric', quality: 'standard' }, video())
    await waitStatus(s.base, c.json.id, (j) => j.status === 'processing', 5000) // не ждёт 20 с отменённого
    expect(Date.now() - t0).toBeLessThan(5000)
    for (const id of [a.json.id, b.json.id]) {
      const st = await getJson(`${s.base}/api/v1/messages/${id}/status`)
      expect(st.json.status).toBe('failed')
      expect(existsSync(join(s.storage, 'bundles', id))).toBe(false)
      expect(existsSync(join(s.storage, 'uploads', `${id}.src`))).toBe(false)
    }
  }, 60000)

  it('отправленное сообщение черновиком не отменить; чужой id — 404', async () => {
    s = await startServer()
    const p = await postForm(`${s.base}/api/v1/previews`, { mode: 'flat' }, video())
    await waitStatus(s.base, p.json.id, (j) => j.status === 'ready')
    await postForm(`${s.base}/api/v1/messages`, { preview_id: p.json.id, mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7' })
    expect(await del(`${s.base}/api/v1/previews/${p.json.id}`)).toBe(404)
    expect(await del(`${s.base}/api/v1/previews/m_0000000000000000`)).toBe(404)
    expect((await getJson(`${s.base}/api/v1/messages/${p.json.id}/status`)).json.status).toBe('ready')
  }, 60000)
})
