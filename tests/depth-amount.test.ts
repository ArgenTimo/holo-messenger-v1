import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { startServer, postForm, getJson, waitStatus, type RunningServer } from './helpers/server'
import { PRESETS } from '../src/shared/effects'
import { DEPTH_SCALE_MAX } from '../src/shared/manifest'

// "How 3D": the sender's relief multiplier, applied when the hologram is served (not baked in — no reprocessing)
const video = () => ({ name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
const fields = (extra: Record<string, string> = {}) => ({ mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7', height_m: '0.42', ...extra })

describe('how 3D (depth_amount)', () => {
  let s: RunningServer
  beforeAll(async () => { s = await startServer() }, 60000)
  afterAll(async () => { await s?.stop() })

  const depthOf = async (r: { json: { id: string; token: string } }) => {
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready')
    return (await getJson(`${s.base}/api/v1/bundles/${r.json.token}/manifest.json`)).json.geometry.depth_scale as number
  }

  it('out of range or not a number — 422; the default is not stored', async () => {
    for (const v of ['0.1', '3', 'abc', 'Infinity']) {
      const r = await postForm(`${s.base}/api/v1/messages`, fields({ depth_amount: v }), video())
      expect(r.status, v).toBe(422)
      expect(JSON.stringify(r.json.errors)).toContain('depth_amount')
    }
  })

  it('the served relief is multiplied, both for a direct send and for a published draft; capped by DEPTH_SCALE_MAX', async () => {
    const base = await depthOf(await postForm(`${s.base}/api/v1/messages`, fields(), video()))
    const double = await depthOf(await postForm(`${s.base}/api/v1/messages`, fields({ depth_amount: '2' }), video()))
    expect(double).toBeCloseTo(Math.min(DEPTH_SCALE_MAX, base * 2), 6)
    // studio flow: a draft is processed first, "how 3D" comes with the publish
    const d = await postForm(`${s.base}/api/v1/previews`, { mode: 'flat', height_m: '0.42' }, video())
    await waitStatus(s.base, d.json.id, (j) => j.status === 'ready')
    const pub = await postForm(`${s.base}/api/v1/messages`, { ...fields({ depth_amount: '0.5' }), preview_id: d.json.id })
    expect(pub.status).toBe(202)
    expect(await depthOf(pub)).toBeCloseTo(base * 0.5, 6)
  }, 120000)
})
