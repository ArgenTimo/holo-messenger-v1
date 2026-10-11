import { describe, it, expect } from 'vitest'
import { mkdirSync, mkdtempSync, copyFileSync, readFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { PNG } from 'pngjs'
import { run } from '../../src/worker/ffmpeg'
import { processMessage } from '../../src/worker/pipeline'
import { validateBundle } from '../../src/worker/validate-bundle'
import { RvmSegmentation, SapiensDepth, hasWeights, RVM_WEIGHTS } from '../../src/worker/models'
import { PRESETS } from '../../src/shared/effects'
import { BOX_OVAL, TILE_HEIGHT, TILE_WIDTH } from '../../src/shared/manifest'

const FIXTURE = 'fixtures/person.mp4'
const tile = async (atlas: string, i: number, out: string) => {
  await run('ffmpeg', ['-ss', '2', '-i', atlas, '-frames:v', '1', '-vf', `crop=${TILE_WIDTH}:${TILE_HEIGHT}:${i * TILE_WIDTH}:0,format=gray`, out])
  return PNG.sync.read(readFileSync(out))
}

// The GPU is gone: a volumetric message is still a person (CPU cutout, volume from the silhouette), not a ball.
describe.skipIf(!existsSync(FIXTURE) || !hasWeights(RVM_WEIGHTS))('no GPU: a person, not a ball', () => {
  it('mask is a silhouette, depth has relief inside it, moderate scale', async () => {
    process.env.HOLO_PYTHON = resolve('tests/helpers/python-no-gpu.sh')
    try {
      mkdirSync('tests/.tmp', { recursive: true })
      const dir = mkdtempSync('tests/.tmp/cpu-')
      copyFileSync(FIXTURE, join(dir, 's.mp4'))
      const t0 = performance.now()
      const m = await processMessage(
        { id: 'm_cpu', sourcePath: join(dir, 's.mp4'), outDir: join(dir, 'b'), mode: 'volumetric', effect: { id: 'clean', params: PRESETS.clean }, heightM: 0.42 },
        () => {}, { segmentation: new RvmSegmentation(), depth: new SapiensDepth() },
      )
      const secs = (performance.now() - t0) / 1000
      expect(await validateBundle(join(dir, 'b'))).toEqual([])
      const mask = await tile(join(dir, 'b', 'atlas.mp4'), 1, join(dir, 'm.png'))
      const depth = await tile(join(dir, 'b', 'atlas.mp4'), 2, join(dir, 'd.png'))
      let inter = 0, union = 0
      const inside: number[] = []
      for (let y = 0; y < mask.height; y++) for (let x = 0; x < mask.width; x++) {
        const i = (y * mask.width + x) * 4
        const inM = mask.data[i] > 127
        const inC = ((x / mask.width - BOX_OVAL.cx) / BOX_OVAL.rx) ** 2 + ((y / mask.height - BOX_OVAL.cy) / BOX_OVAL.ry) ** 2 <= 1
        if (inM && inC) inter++
        if (inM || inC) union++
        if (mask.data[i] > 200) inside.push(depth.data[i])
      }
      const mean = inside.reduce((a, b) => a + b, 0) / inside.length
      const std = Math.sqrt(inside.reduce((a, b) => a + (b - mean) ** 2, 0) / inside.length)
      console.log(`no GPU: ${secs.toFixed(0)} s, mask overlap with a circle ${(inter / union).toFixed(2)}, depth spread ${std.toFixed(1)}, depth_scale ${m.geometry.depth_scale}`)
      expect(inter / union).toBeLessThan(0.5) // a silhouette, not a circle
      expect(std).toBeGreaterThan(6) // there is volume inside the figure
      expect(m.geometry.depth_scale).toBeLessThan(0.2) // a figure, not an inflated ball
    } finally {
      delete process.env.HOLO_PYTHON
    }
  }, 300000)
})
