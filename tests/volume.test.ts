import { describe, it, expect } from 'vitest'
import { mkdirSync, mkdtempSync, copyFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { run } from '../src/worker/ffmpeg'
import { BoxSegmentation } from '../src/worker/stubs'
import { processMessage } from '../src/worker/pipeline'
import { PRESETS } from '../src/shared/effects'
import { loadConfig } from '../src/server/config'
import { TILE_HEIGHT, TILE_WIDTH } from '../src/shared/manifest'

const tmp = () => { mkdirSync('tests/.tmp', { recursive: true }); return mkdtempSync('tests/.tmp/v-') }
const grey = (png: PNG, x: number, y: number) => png.data[(y * png.width + x) * 4]

describe('the mask is a circle, like the recording frame', () => {
  it('the horizontal radius equals the vertical radius (in pixels)', async () => {
    const dir = tmp()
    const m = await new BoxSegmentation().segment({ path: '', width: TILE_WIDTH, height: TILE_HEIGHT, duration: 1, workDir: dir })
    const png = PNG.sync.read(readFileSync(m.path))
    const cx = TILE_WIDTH / 2, cy = Math.round(TILE_HEIGHT / 2)
    let rx = 0; while (grey(png, cx + rx, cy) > 127) rx++
    let ry = 0; while (grey(png, cx, cy + ry) > 127) ry++
    expect(Math.abs(rx - ry)).toBeLessThanOrEqual(2)
    expect(rx).toBeGreaterThan(TILE_WIDTH * 0.45) // almost the full width, like the circle in the recording frame
  })
})

describe('volume without models: depth is "inflated" from the mask', () => {
  it('without model weights the default is the box/inflate stubs', () => {
    const c = loadConfig({ HOLO_SKIP_DOTENV: '1', HOLO_PUBLIC_BASE_URL: 'https://10.0.0.1:8443', HOLO_WEIGHTS: '/nonexistent' })
    expect([c.segmentation, c.depth]).toEqual(['box', 'inflate'])
  })

  it('a model without weights — the server does not start, instead of failing on the first message', () => {
    expect(() => loadConfig({ HOLO_SKIP_DOTENV: '1', HOLO_PUBLIC_BASE_URL: 'https://10.0.0.1:8443', HOLO_WEIGHTS: '/nonexistent', HOLO_SEGMENTATION: 'rvm' })).toThrow(/no .* weights/)
  })

  it('in a volumetric bundle the silhouette centre is nearer than the edge, background neutral', async () => {
    const dir = tmp()
    copyFileSync('fixtures/short.webm', join(dir, 'src.webm'))
    await processMessage({ id: 'm_vol', sourcePath: join(dir, 'src.webm'), outDir: join(dir, 'b'), mode: 'volumetric', effect: { id: 'hologram_classic', params: PRESETS.hologram_classic }, heightM: 0.42 })
    const frame = join(dir, 'f.png')
    await run('ffmpeg', ['-ss', '1', '-i', join(dir, 'b', 'atlas.mp4'), '-frames:v', '1', '-vf', `crop=${TILE_WIDTH}:${TILE_HEIGHT}:${2 * TILE_WIDTH}:0,format=gray`, frame])
    const png = PNG.sync.read(readFileSync(frame))
    const cx = TILE_WIDTH / 2, cy = Math.round(TILE_HEIGHT / 2)
    const center = grey(png, cx, cy)
    const nearEdge = grey(png, cx + Math.round(TILE_WIDTH * 0.45), cy)
    const outside = grey(png, cx, 10)
    expect(center).toBeLessThan(nearEdge - 40) // 0 — closer to the viewer
    expect(Math.abs(outside - 128)).toBeLessThan(8)
  }, 60000)
})
