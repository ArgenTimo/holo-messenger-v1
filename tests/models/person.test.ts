import { DEPTH_SCALE } from '../../src/worker/models'
import { describe, it, expect, beforeAll } from 'vitest'
import { mkdirSync, mkdtempSync, copyFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { run } from '../../src/worker/ffmpeg'
import { processMessage } from '../../src/worker/pipeline'
import { validateBundle } from '../../src/worker/validate-bundle'
import { PRESETS } from '../../src/shared/effects'
import { BOX_OVAL, TILE_HEIGHT, TILE_WIDTH, type Manifest } from '../../src/shared/manifest'

const FIXTURE = 'fixtures/person.mp4' // bash scripts/make-person-fixture.sh <video>

async function tile(atlas: string, index: number, t: number, out: string) {
  await run('ffmpeg', ['-ss', String(t), '-i', atlas, '-frames:v', '1', '-vf', `crop=${TILE_WIDTH}:${TILE_HEIGHT}:${index * TILE_WIDTH}:0,format=gray`, out])
  return PNG.sync.read(readFileSync(out))
}

// A full-height person: the mask is a silhouette, not the stub circle; depth inside the silhouette has relief, not a constant.
describe.skipIf(!existsSync(FIXTURE))('real models on a real person', () => {
  let dir: string
  let manifest: Manifest
  let seconds = 0
  const progress: number[] = []
  beforeAll(async () => {
    mkdirSync('tests/.tmp', { recursive: true })
    dir = mkdtempSync('tests/.tmp/person-')
    copyFileSync(FIXTURE, join(dir, 'src.mp4'))
    const t0 = performance.now()
    manifest = await processMessage({ id: 'm_person', sourcePath: join(dir, 'src.mp4'), outDir: join(dir, 'b'), mode: 'volumetric', effect: { id: 'clean', params: PRESETS.clean }, heightM: 0.42 }, (p) => progress.push(p))
    seconds = (performance.now() - t0) / 1000
    console.log(`processing a 6 s clip: ${seconds.toFixed(1)} s, depth: ${manifest.geometry.depth_scale}`)
  })

  it('the bundle is valid, progress rises monotonically to 1', async () => {
    expect(await validateBundle(join(dir, 'b'))).toEqual([])
    expect(progress.every((p, i) => i === 0 || p >= progress[i - 1])).toBe(true)
    expect(progress.at(-1)).toBe(1)
    expect(progress.filter((p) => p > 0.3 && p < 0.85).length).toBeGreaterThan(3) // progress moves within the depth step
  })

  it('the mask is a person silhouette, not a circle', async () => {
    const m = await tile(join(dir, 'b', 'atlas.mp4'), 1, 2, join(dir, 'mask.png'))
    let inter = 0, union = 0, area = 0
    for (let y = 0; y < m.height; y++) for (let x = 0; x < m.width; x++) {
      const inMask = m.data[(y * m.width + x) * 4] > 127
      const inCircle = ((x / m.width - BOX_OVAL.cx) / BOX_OVAL.rx) ** 2 + ((y / m.height - BOX_OVAL.cy) / BOX_OVAL.ry) ** 2 <= 1
      if (inMask) area++
      if (inMask && inCircle) inter++
      if (inMask || inCircle) union++
    }
    const iou = inter / union
    console.log(`mask: frame share ${(area / (m.width * m.height)).toFixed(3)}, overlap with a circle ${iou.toFixed(2)}`)
    expect(iou).toBeLessThan(0.5)
    expect(area / (m.width * m.height)).toBeGreaterThan(0.03)
  })

  it('relief inside the silhouette: depth varies, framing "full figure"', async () => {
    const m = await tile(join(dir, 'b', 'atlas.mp4'), 1, 2, join(dir, 'm2.png'))
    const d = await tile(join(dir, 'b', 'atlas.mp4'), 2, 2, join(dir, 'd.png'))
    const vals: number[] = []
    for (let i = 0; i < m.data.length; i += 4) if (m.data[i] > 200) vals.push(d.data[i])
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length
    const std = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length)
    console.log(`depth inside the silhouette: mean ${mean.toFixed(0)}, spread ${std.toFixed(1)} levels`)
    expect(std).toBeGreaterThan(10)
    expect(manifest.geometry.depth_scale).toBe(DEPTH_SCALE.full)
  })

  it('fits the budget: < 90 s for a 6 s clip on a laptop GPU', () => {
    expect(seconds).toBeLessThan(90)
  })
})

// No person in the frame (synthetic) — the message must not come out empty: the stub fallback circle.
describe('no person found in the frame', () => {
  it('the mask is not empty — fallback circle, the bundle is valid', async () => {
    mkdirSync('tests/.tmp', { recursive: true })
    const d = mkdtempSync('tests/.tmp/noperson-')
    copyFileSync('fixtures/short.webm', join(d, 'src.webm'))
    await processMessage({ id: 'm_none', sourcePath: join(d, 'src.webm'), outDir: join(d, 'b'), mode: 'volumetric', effect: { id: 'clean', params: PRESETS.clean }, heightM: 0.42 })
    expect(await validateBundle(join(d, 'b'))).toEqual([])
    const m = await tile(join(d, 'b', 'atlas.mp4'), 1, 2, join(d, 'mask.png'))
    let area = 0
    for (let i = 0; i < m.data.length; i += 4) if (m.data[i] > 127) area++
    console.log(`no person: mask share ${(area / (m.width * m.height)).toFixed(3)}`)
    expect(area / (m.width * m.height)).toBeGreaterThan(0.2)
  })
})
