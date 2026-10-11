import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync, mkdirSync, mkdtempSync, copyFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { startServer, postForm, getJson, waitStatus, type RunningServer } from './helpers/server'
import { PRESETS } from '../src/shared/effects'
import { QUALITIES, QUALITY } from '../src/shared/quality'
import { SapiensDepth, hasWeights, RVM_WEIGHTS } from '../src/worker/models'

const video = () => ({ name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
const fields = (over: Record<string, string> = {}) => ({ mode: 'volumetric', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7', ...over })

// Volume quality (experiment): a larger depth model, more keyframes, a denser grid — longer to compute.
describe('volume quality', () => {
  const servers: RunningServer[] = []
  const start = async (env: Record<string, string> = {}) => { const s = await startServer(env); servers.push(s); return s }
  afterEach(async () => { await Promise.all(servers.splice(0).map((s) => s.stop())) })

  it('four levels from Standard to "Ultra": denser grid; "Ultra" — up to 30 minutes', () => {
    expect(QUALITIES).toEqual(['standard', 'high', 'max', 'ultra'])
    const g = QUALITIES.map((q) => QUALITY[q].grid[0] * QUALITY[q].grid[1])
    for (let i = 1; i < g.length; i++) expect(g[i - 1]).toBeLessThan(g[i])
    expect(QUALITY.standard.grid).toEqual([128, 228]) // default — as before
    expect(QUALITY.ultra.ultra).toBe(true)
    expect(QUALITY.ultra.timeoutMs).toBeGreaterThanOrEqual(30 * 60_000)
    expect(QUALITY.ultra.timeoutMs).toBeLessThanOrEqual(35 * 60_000)
    expect(QUALITY.ultra.atlasKbps).toBeGreaterThan(QUALITY.max.atlasKbps)
    // a 30-second clip fits the timeout: every frame × frame time (with flip) + margin
    expect(30 * 30 * QUALITY.ultra.frameS * 1000 * 1.25).toBeLessThan(QUALITY.ultra.timeoutMs)
  })

  it('"Ultra" passes its flag to the models (depth and cutout); the others do not', async () => {
    const { RvmSegmentation } = await import('../src/worker/models')
    const dir = mkdtempSync(join('tests/.tmp', 'q-'))
    const log = resolve(dir, 'env.log')
    writeFileSync(log, '')
    process.env.HOLO_PYTHON = resolve('tests/helpers/python-record-env.sh')
    process.env.RECORD_ENV_TO = log
    const clip = { path: 'fixtures/short.webm', width: 512, height: 910, duration: 6, workDir: dir }
    try {
      for (const q of ['ultra', 'max'] as const) {
        await new SapiensDepth(q).estimate(clip, { kind: 'video', path: join(dir, 'none.mkv') }).catch(() => {})
        await new RvmSegmentation(q).segment(clip).catch(() => {})
      }
    } finally { delete process.env.HOLO_PYTHON; delete process.env.RECORD_ENV_TO }
    const lines = readFileSync(log, 'utf8').trim().split('\n').filter((l) => !l.includes('HOLO_ALLOW_CPU=1'))
    const [ud, us, md, ms] = lines
    expect(ud).toMatch(/^depth .*HOLO_DEPTH_ULTRA=1/)
    expect(ud).toContain(`HOLO_DEPTH_WEIGHTS=${QUALITY.ultra.weights}`)
    expect(us).toMatch(/^segment .*HOLO_DEPTH_ULTRA=1/)
    expect(md).not.toContain('HOLO_DEPTH_ULTRA=1')
    expect(ms).not.toContain('HOLO_DEPTH_ULTRA=1')
  }, 120_000) // the cutout fallback is real RVM on the CPU; under load it takes longer than 30 s

  it('the GPU is busy with another program (out of memory) — fallback path, not failure', async () => {
    const dir = mkdtempSync(join('tests/.tmp', 'q-'))
    // frame and mask at tile size, as the pipeline produces them
    const { execFileSync } = await import('node:child_process')
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=512x910:rate=30', '-t', '1', '-pix_fmt', 'yuv420p', join(dir, 'clip.mp4')])
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=white:size=512x910:rate=30', '-t', '1', '-vf', 'format=gray', '-c:v', 'ffv1', join(dir, 'mask.mkv')])
    process.env.HOLO_PYTHON = resolve('tests/helpers/python-gpu-busy.sh')
    try {
      const r = await new SapiensDepth('ultra').estimate(
        { path: join(dir, 'clip.mp4'), width: 512, height: 910, duration: 1, workDir: dir },
        { kind: 'video', path: join(dir, 'mask.mkv') },
      )
      expect(r.depth_scale).toBe(0.15) // volume from the silhouette, as without a GPU
    } finally { delete process.env.HOLO_PYTHON }
  })

  it('quality goes into the manifest as grid density; without the field — standard', async () => {
    // test weights are dummies: the server only checks they exist, the stub does the work
    const w = mkdtempSync(join(mkdirSync('tests/.tmp', { recursive: true }) ?? 'tests/.tmp', 'w-'))
    for (const q of QUALITIES) writeFileSync(join(w, QUALITY[q].weights), '')
    const s = await start({ HOLO_WEIGHTS: w })
    const r = await postForm(`${s.base}/api/v1/messages`, fields({ quality: 'high' }), video())
    expect(r.status).toBe(202)
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready')
    const m = (await getJson(`${s.base}/api/v1/bundles/${r.json.token}/manifest.json`)).json
    expect([m.geometry.grid_w, m.geometry.grid_h]).toEqual(QUALITY.high.grid)
    const plain = await postForm(`${s.base}/api/v1/messages`, fields(), video())
    await waitStatus(s.base, plain.json.id, (j) => j.status === 'ready')
    const m2 = (await getJson(`${s.base}/api/v1/bundles/${plain.json.token}/manifest.json`)).json
    expect([m2.geometry.grid_w, m2.geometry.grid_h]).toEqual(QUALITY.standard.grid)
  })

  it('unknown quality, quality on flat, quality without weights — 422', async () => {
    const s = await start({ HOLO_WEIGHTS: '/nonexistent' })
    for (const [over, re] of [[{ quality: 'ultra' }, /quality/], [{ mode: 'flat', quality: 'high' }, /volumetric/], [{ quality: 'max' }, /no model weights|unavailable/]] as const) {
      const r = await postForm(`${s.base}/api/v1/messages`, fields(over as Record<string, string>), video())
      expect(r.status, JSON.stringify(over)).toBe(422)
      expect(r.json.errors.join()).toMatch(re)
    }
  })

  it.skipIf(!hasWeights(RVM_WEIGHTS))('depth gets the weights and budget of its quality', async () => {
    const dir = mkdtempSync(join('tests/.tmp', 'q-'))
    const log = resolve(dir, 'env.log')
    writeFileSync(log, '')
    process.env.HOLO_PYTHON = resolve('tests/helpers/python-record-env.sh')
    process.env.RECORD_ENV_TO = log
    try {
      copyFileSync('fixtures/short.webm', join(dir, 's.webm'))
      await new SapiensDepth('max').estimate(
        { path: 'fixtures/short.webm', width: 512, height: 910, duration: 6, workDir: dir },
        { kind: 'video', path: join(dir, 'none.mkv') },
      ).catch(() => {})
    } finally {
      delete process.env.HOLO_PYTHON; delete process.env.RECORD_ENV_TO
    }
    const line = readFileSync(log, 'utf8').split('\n').find((l) => l.startsWith('depth'))
    expect(line).toContain(`HOLO_DEPTH_WEIGHTS=${QUALITY.max.weights}`)
    expect(line).toContain(`HOLO_DEPTH_BUDGET_PER_S=${QUALITY.max.budgetPerSec}`)
    expect(existsSync(log)).toBe(true)
  })
})
