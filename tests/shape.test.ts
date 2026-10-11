import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { startServer, postForm, getJson, waitStatus, type RunningServer } from './helpers/server'
import { PRESETS } from '../src/shared/effects'
import { SHAPES } from '../src/shared/manifest'

const video = () => ({ name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
const fields = (over: Record<string, string> = {}) => ({ mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7', ...over })

// The shape of a flat message is a manifest field applied when viewing (like the effect): the video does not change.
describe('flat message shape', () => {
  const servers: RunningServer[] = []
  const start = async () => { const s = await startServer(); servers.push(s); return s }
  afterEach(async () => { await Promise.all(servers.splice(0).map((s) => s.stop())) })

  it('list of shapes', () => {
    expect(SHAPES).toEqual(['silhouette', 'circle', 'square', 'heart', 'star', 'hexagon', 'diamond'])
  })

  it('shape goes into the manifest; without the field — silhouette', async () => {
    const s = await start()
    const r = await postForm(`${s.base}/api/v1/messages`, fields({ shape: 'heart' }), video())
    expect(r.status).toBe(202)
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready')
    expect((await getJson(`${s.base}/api/v1/bundles/${r.json.token}/manifest.json`)).json.shape).toBe('heart')
    const plain = await postForm(`${s.base}/api/v1/messages`, fields(), video())
    await waitStatus(s.base, plain.json.id, (j) => j.status === 'ready')
    expect((await getJson(`${s.base}/api/v1/bundles/${plain.json.token}/manifest.json`)).json.shape).toBe('silhouette')
  })

  it('offset and zoom of the video in the shape go into the manifest; default 0, 0, 1; out of range — 422', async () => {
    const s = await start()
    const r = await postForm(`${s.base}/api/v1/messages`, fields({ shape: 'circle', shape_x: '0.1', shape_y: '-0.2', shape_zoom: '1.8' }), video())
    expect(r.status).toBe(202)
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready')
    expect((await getJson(`${s.base}/api/v1/bundles/${r.json.token}/manifest.json`)).json.shape_view).toEqual({ x: 0.1, y: -0.2, zoom: 1.8 })
    const plain = await postForm(`${s.base}/api/v1/messages`, fields({ shape: 'circle' }), video())
    await waitStatus(s.base, plain.json.id, (j) => j.status === 'ready')
    expect((await getJson(`${s.base}/api/v1/bundles/${plain.json.token}/manifest.json`)).json.shape_view).toEqual({ x: 0, y: 0, zoom: 1 })
    const bad = await postForm(`${s.base}/api/v1/messages`, fields({ shape: 'circle', shape_x: '0.9', shape_zoom: '7' }), video())
    expect(bad.status).toBe(422)
    expect(bad.json.errors.join()).toMatch(/shape_x/)
    expect(bad.json.errors.join()).toMatch(/shape_zoom/)
  })

  it('unknown shape — 422; a shape in volumetric mode — 422', async () => {
    const s = await start()
    const bad = await postForm(`${s.base}/api/v1/messages`, fields({ shape: 'pentagram' }), video())
    expect(bad.status).toBe(422)
    expect(bad.json.errors.join()).toMatch(/shape/)
    const vol = await postForm(`${s.base}/api/v1/messages`, fields({ mode: 'volumetric', shape: 'heart' }), video())
    expect(vol.status).toBe(422)
    expect(vol.json.errors.join()).toMatch(/flat mode only/)
  })
})
