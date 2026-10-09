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

describe('маска — круг, как рамка записи', () => {
  it('радиус по горизонтали равен радиусу по вертикали (в пикселях)', async () => {
    const dir = tmp()
    const m = await new BoxSegmentation().segment({ path: '', width: TILE_WIDTH, height: TILE_HEIGHT, duration: 1, workDir: dir })
    const png = PNG.sync.read(readFileSync(m.path))
    const cx = TILE_WIDTH / 2, cy = Math.round(TILE_HEIGHT / 2)
    let rx = 0; while (grey(png, cx + rx, cy) > 127) rx++
    let ry = 0; while (grey(png, cx, cy + ry) > 127) ry++
    expect(Math.abs(rx - ry)).toBeLessThanOrEqual(2)
    expect(rx).toBeGreaterThan(TILE_WIDTH * 0.45) // почти во всю ширину, как круг в рамке записи
  })
})

describe('объём без моделей: глубина «надувается» из маски', () => {
  it('без весов моделей по умолчанию — заглушки box/inflate', () => {
    const c = loadConfig({ HOLO_SKIP_DOTENV: '1', HOLO_PUBLIC_BASE_URL: 'https://10.0.0.1:8443', HOLO_WEIGHTS: '/nonexistent' })
    expect([c.segmentation, c.depth]).toEqual(['box', 'inflate'])
  })

  it('модель без весов — сервер не стартует, а не падает на первом сообщении', () => {
    expect(() => loadConfig({ HOLO_SKIP_DOTENV: '1', HOLO_PUBLIC_BASE_URL: 'https://10.0.0.1:8443', HOLO_WEIGHTS: '/nonexistent', HOLO_SEGMENTATION: 'rvm' })).toThrow(/нет весов/)
  })

  it('в объёмном бандле центр силуэта ближе края, фон — нейтральный', async () => {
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
    expect(center).toBeLessThan(nearEdge - 40) // 0 — ближе к зрителю
    expect(Math.abs(outside - 128)).toBeLessThan(8)
  }, 60000)
})
