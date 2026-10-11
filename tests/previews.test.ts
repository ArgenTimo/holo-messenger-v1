import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { startServer, postForm, get, getJson, waitStatus, type RunningServer } from './helpers/server'
import { PRESETS } from '../src/shared/effects'

const video = () => ({ name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })

// Draft: the volume is built before sending; sending publishes the same bundle without reprocessing.
describe('drafts (volume preview for the sender)', () => {
  const servers: RunningServer[] = []
  const start = async () => { const s = await startServer(); servers.push(s); return s }
  afterEach(async () => { await Promise.all(servers.splice(0).map((s) => s.stop())) })

  it('the draft is processed, its bundle is served by id, progress is visible', async () => {
    const s = await start()
    const r = await postForm(`${s.base}/api/v1/previews`, { mode: 'volumetric', height_m: '0.42' }, video())
    expect(r.status).toBe(202)
    expect(r.json.id).toMatch(/^m_[0-9a-f]{16}$/)
    expect(r.json.token).toBeUndefined() // a draft has no link
    const { seen } = await waitStatus(s.base, r.json.id, (j) => j.status === 'ready')
    expect(seen).toContain('ready')
    const m = await getJson(`${s.base}/api/v1/previews/${r.json.id}/manifest.json`)
    expect(m.status).toBe(200)
    expect(m.json.mode).toBe('volumetric')
    const part = await get(`${s.base}${m.json.atlas.url}`, { Range: 'bytes=0-99' })
    expect(part.status).toBe(206)
  })

  it('sending by preview_id: the link at once, new effect and height, no re-upload', async () => {
    const s = await start()
    const p = await postForm(`${s.base}/api/v1/previews`, { mode: 'volumetric' }, video())
    await waitStatus(s.base, p.json.id, (j) => j.status === 'ready')
    const r = await postForm(`${s.base}/api/v1/messages`, {
      preview_id: p.json.id, mode: 'volumetric', effect_id: 'demon', effect: JSON.stringify(PRESETS.demon), lifetime: 'days_7', height_m: '0.6',
    })
    expect(r.status).toBe(202)
    expect(r.json.id).toBe(p.json.id)
    expect(r.json.url).toMatch(/\/m\/[2-9A-HJ-NP-Za-km-z]{12}$/)
    expect(r.json.status).toBe('ready')
    const m = await getJson(`${s.base}/api/v1/bundles/${r.json.token}/manifest.json`)
    expect(m.json.effect.id).toBe('demon')
    expect(m.json.geometry.world_height_m).toBe(0.6)
    // relief scales with the figure: the draft was computed at 0.42 m, sent at 0.6 m
    const draft = JSON.parse(readFileSync(join(s.storage, 'bundles', p.json.id, 'manifest.json'), 'utf8'))
    expect(m.json.geometry.depth_scale).toBeCloseTo(draft.geometry.depth_scale * 0.6 / draft.geometry.world_height_m, 6)
    expect(readdirSync(join(s.storage, 'uploads'))).toEqual([])
    // after sending, the bundle is not served by the draft id — only by token
    expect((await get(`${s.base}/api/v1/previews/${p.json.id}/manifest.json`)).status).toBe(404)
    // the same draft cannot be published twice
    const again = await postForm(`${s.base}/api/v1/messages`, {
      preview_id: p.json.id, mode: 'volumetric', effect_id: 'demon', effect: JSON.stringify(PRESETS.demon), lifetime: 'days_7',
    })
    expect(again.status).toBe(409)
  })

  it('a draft does not open by the recipient link until it is sent', async () => {
    const s = await start()
    const p = await postForm(`${s.base}/api/v1/previews`, { mode: 'volumetric' }, video())
    await waitStatus(s.base, p.json.id, (j) => j.status === 'ready')
    const rec = JSON.parse(readFileSync(join(s.storage, 'messages', `${p.json.id}.json`), 'utf8'))
    expect((await get(`${s.base}/api/v1/bundles/${rec.token}/manifest.json`)).status).toBe(404)
    expect((await get(`${s.base}/m/${rec.token}`)).status).toBe(404)
  })

  it('lift above the projector: lift_m goes into the manifest, outside 0–0.5 — 422', async () => {
    const s = await start()
    const fields = { mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7', height_m: '0.6' }
    const r = await postForm(`${s.base}/api/v1/messages`, { ...fields, lift_m: '0.15' }, video())
    expect(r.status).toBe(202)
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready')
    const m = await getJson(`${s.base}/api/v1/bundles/${r.json.token}/manifest.json`)
    expect(m.json.geometry).toMatchObject({ world_height_m: 0.6, lift_m: 0.15 })
    const bad = await postForm(`${s.base}/api/v1/messages`, { ...fields, lift_m: '0.9' }, video())
    expect(bad.status).toBe(422)
    expect(bad.json.errors.join()).toMatch(/lift_m/)
    // without the field — 0: old clients and old messages
    const plain = await postForm(`${s.base}/api/v1/messages`, fields, video())
    await waitStatus(s.base, plain.json.id, (j) => j.status === 'ready')
    expect((await getJson(`${s.base}/api/v1/bundles/${plain.json.token}/manifest.json`)).json.geometry.lift_m).toBe(0)
  })

  it('frame (frame_zoom 0..1) reaches processing; out of range — 422', async () => {
    const s = await start()
    const p = await postForm(`${s.base}/api/v1/previews`, { mode: 'flat', frame_zoom: '0.7' }, video())
    expect(p.status).toBe(202)
    expect(JSON.parse(readFileSync(join(s.storage, 'messages', `${p.json.id}.json`), 'utf8')).frame_zoom).toBe(0.7)
    const m = await postForm(`${s.base}/api/v1/messages`, { mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7', frame_zoom: '1' }, video())
    expect(JSON.parse(readFileSync(join(s.storage, 'messages', `${m.json.id}.json`), 'utf8')).frame_zoom).toBe(1)
    const bad = await postForm(`${s.base}/api/v1/previews`, { mode: 'flat', frame_zoom: '1.5' }, video())
    expect(bad.status).toBe(422)
    expect(bad.json.errors.join()).toMatch(/frame_zoom/)
  })

  it('unknown preview_id or mismatched mode — 422', async () => {
    const s = await start()
    const bad = await postForm(`${s.base}/api/v1/messages`, {
      preview_id: 'm_0000000000000000', mode: 'flat', effect_id: 'demon', effect: JSON.stringify(PRESETS.demon), lifetime: 'days_7',
    })
    expect(bad.status).toBe(422)
  })

  // "[api] Too many fields" in the public server log: flat with a shape is 11 fields, multer allowed 10 → 500
  it('flat with a shape and all studio fields is accepted', async () => {
    const s = await start()
    const r = await postForm(`${s.base}/api/v1/messages`, {
      mode: 'flat', effect_id: 'demon', effect: JSON.stringify(PRESETS.demon), lifetime: 'days_7', height_m: '0.42', lift_m: '0.1',
      shape: 'heart', shape_x: '0.1', shape_y: '0', shape_zoom: '1.5', frame_zoom: '0',
    }, video())
    expect(r.status).toBe(202)
  })
})
