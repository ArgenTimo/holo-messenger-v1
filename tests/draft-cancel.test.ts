import { describe, it, expect, afterEach } from 'vitest'
import https from 'node:https'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { startServer, postForm, getJson, waitStatus, ca, type RunningServer } from './helpers/server'
import { PRESETS } from '../src/shared/effects'

const video = () => ({ name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
const del = (url: string) => new Promise<number>((ok, fail) => https.request(url, { method: 'DELETE', ca: ca() }, (r) => { r.resume(); ok(r.statusCode!) }).on('error', fail).end())

// Complaint 2026-10-09: switch to volume — "Standard" starts; pick "Max" — you wait for the unneeded Standard to finish.
// There is one queue; the studio cancels drafts the person no longer looks at, and the chosen one starts at once.
describe('draft cancellation', () => {
  let s: RunningServer
  afterEach(async () => { await s?.stop() })

  it('the running and the queued drafts are cancelled, the next one starts at once', async () => {
    s = await startServer({ HOLO_WORKER_DELAY_MS: '20000' })
    const a = await postForm(`${s.base}/api/v1/previews`, { mode: 'volumetric' }, video())
    const b = await postForm(`${s.base}/api/v1/previews`, { mode: 'flat' }, video())
    await waitStatus(s.base, a.json.id, (j) => j.status === 'processing')
    expect(await del(`${s.base}/api/v1/previews/${b.json.id}`)).toBe(204) // was waiting in the queue
    expect(await del(`${s.base}/api/v1/previews/${a.json.id}`)).toBe(204) // was already running
    const t0 = Date.now()
    const c = await postForm(`${s.base}/api/v1/previews`, { mode: 'volumetric', quality: 'standard' }, video())
    await waitStatus(s.base, c.json.id, (j) => j.status === 'processing', 5000) // does not wait 20 s for the cancelled one
    expect(Date.now() - t0).toBeLessThan(5000)
    for (const id of [a.json.id, b.json.id]) {
      const st = await getJson(`${s.base}/api/v1/messages/${id}/status`)
      expect(st.json.status).toBe('failed')
      expect(existsSync(join(s.storage, 'bundles', id))).toBe(false)
      expect(existsSync(join(s.storage, 'uploads', `${id}.src`))).toBe(false)
    }
  }, 60000)

  it('a sent message cannot be cancelled as a draft; an unknown id — 404', async () => {
    s = await startServer()
    const p = await postForm(`${s.base}/api/v1/previews`, { mode: 'flat' }, video())
    await waitStatus(s.base, p.json.id, (j) => j.status === 'ready')
    await postForm(`${s.base}/api/v1/messages`, { preview_id: p.json.id, mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7' })
    expect(await del(`${s.base}/api/v1/previews/${p.json.id}`)).toBe(404)
    expect(await del(`${s.base}/api/v1/previews/m_0000000000000000`)).toBe(404)
    expect((await getJson(`${s.base}/api/v1/messages/${p.json.id}/status`)).json.status).toBe('ready')
  }, 60000)
})
