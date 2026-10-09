import { describe, it, expect, beforeAll } from 'vitest'
import { mkdirSync, mkdtempSync, copyFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { run } from '../src/worker/ffmpeg'
import { processMessage } from '../src/worker/pipeline'
import { PRESETS } from '../src/shared/effects'
import { TILE_HEIGHT, TILE_WIDTH } from '../src/shared/manifest'

// «Кадр»: 0 — весь кадр (ничего не обрезается, поля), 1 — заполнение (как было: края срезаются).
// Горизонтальный источник: красная полоса у левого края, синяя у правого, зелёная середина.
describe('кадр: весь или ближе', () => {
  let src: string
  beforeAll(async () => {
    mkdirSync('tests/.tmp', { recursive: true })
    const d = mkdtempSync('tests/.tmp/fz-')
    src = join(d, 'landscape.mp4')
    await run('ffmpeg', ['-f', 'lavfi', '-i', 'color=c=0x00c000:s=1280x720:r=30:d=6', '-f', 'lavfi', '-i', 'sine=f=220:d=6',
      '-vf', "drawbox=x=0:y=0:w=128:h=720:color=red:t=fill,drawbox=x=1152:y=0:w=128:h=720:color=blue:t=fill",
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', src])
  })

  async function colorTile(frameZoom: number | undefined) {
    const d = mkdtempSync('tests/.tmp/fz-')
    copyFileSync(src, join(d, 's.mp4'))
    await processMessage({ id: 'm_fz', sourcePath: join(d, 's.mp4'), outDir: join(d, 'b'), mode: 'flat', effect: { id: 'clean', params: PRESETS.clean }, heightM: 0.42, frameZoom })
    const out = join(d, 'c.png')
    await run('ffmpeg', ['-ss', '1', '-i', join(d, 'b', 'atlas.mp4'), '-frames:v', '1', '-vf', `crop=${TILE_WIDTH}:${TILE_HEIGHT}:0:0`, out])
    const png = PNG.sync.read(readFileSync(out))
    const at = (x: number, y: number) => { const i = (y * png.width + x) * 4; return [png.data[i], png.data[i + 1], png.data[i + 2]] }
    return { at, w: png.width, h: png.height }
  }

  it('весь кадр (0): обе полосы на месте, сверху и снизу — поля', async () => {
    const t = await colorTile(0)
    const mid = Math.round(t.h / 2)
    const [lr, lg] = t.at(8, mid), [rr, , rb] = t.at(t.w - 8, mid)
    expect(lr).toBeGreaterThan(150); expect(lg).toBeLessThan(90) // красная слева
    expect(rb).toBeGreaterThan(150); expect(rr).toBeLessThan(90) // синяя справа
    const top = t.at(t.w / 2, 10)
    expect(top[0] + top[1] + top[2]).toBeLessThan(60) // поле
  }, 60000)

  it('ближе (1): как было — только середина, без полей', async () => {
    const t = await colorTile(1)
    const mid = Math.round(t.h / 2)
    for (const x of [8, t.w - 8]) { const [r, g, b] = t.at(x, mid); expect(g).toBeGreaterThan(120); expect(r + b).toBeLessThan(120) }
    const top = t.at(t.w / 2, 10)
    expect(top[1]).toBeGreaterThan(120)
  }, 60000)

  it('по умолчанию — весь кадр', async () => {
    const t = await colorTile(undefined)
    const [lr] = t.at(8, Math.round(t.h / 2))
    expect(lr).toBeGreaterThan(150)
  }, 60000)
})
