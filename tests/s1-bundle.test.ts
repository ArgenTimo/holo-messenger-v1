import { describe, it, expect, beforeAll } from 'vitest'
import { mkdtempSync, mkdirSync, copyFileSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { processMessage } from '../src/worker/pipeline'
import { validateBundle } from '../src/worker/validate-bundle'
import { run, probe } from '../src/worker/ffmpeg'
import { PRESETS } from '../src/shared/effects'
import type { Manifest } from '../src/shared/manifest'

const effect = { id: 'hologram_classic' as const, params: PRESETS.hologram_classic }
const tmp = () => { mkdirSync('tests/.tmp', { recursive: true }); return mkdtempSync('tests/.tmp/b-') }

async function build(fixture: string, mode: 'flat' | 'volumetric' = 'flat') {
  const dir = tmp()
  const src = join(dir, 'source.bin')
  copyFileSync(`fixtures/${fixture}`, src)
  const out = join(dir, 'bundle')
  await processMessage({ id: 'm_test', sourcePath: src, outDir: out, mode, effect, heightM: 0.42 })
  return { dir, src, out }
}

/** A copy of the bundle with a patched manifest and/or a re-encoded atlas. */
async function variant(from: string, patch: (m: Manifest) => void, ffmpegArgs?: (input: string, output: string) => string[]) {
  const dir = tmp()
  const m: Manifest = JSON.parse(readFileSync(join(from, 'manifest.json'), 'utf8'))
  patch(m)
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(m))
  if (ffmpegArgs) await run('ffmpeg', ffmpegArgs(join(from, 'atlas.mp4'), join(dir, 'atlas.mp4')))
  else copyFileSync(join(from, 'atlas.mp4'), join(dir, 'atlas.mp4'))
  return dir
}

describe('S1 worker on the box/flat stubs', () => {
  let good: Awaited<ReturnType<typeof build>>

  beforeAll(async () => { good = await build('short.webm') }, 120000)

  it('builds atlas.mp4 + manifest.json per docs/03', async () => {
    expect(existsSync(join(good.out, 'atlas.mp4'))).toBe(true)
    const m: Manifest = JSON.parse(readFileSync(join(good.out, 'manifest.json'), 'utf8'))
    expect(m.version).toBe(1)
    expect(m.mode).toBe('flat')
    expect(m.atlas).toMatchObject({ url: 'atlas.mp4', tile_width: 512, tile_height: 910, layout: 'color|alpha|depth', fps: 30 })
    expect(m.effect.id).toBe('hologram_classic')
    expect(m.geometry.world_height_m).toBe(0.42)
    const info = await probe(join(good.out, 'atlas.mp4'))
    expect(info.video).toMatchObject({ width: 1536, height: 910, codec: 'h264', profile: 'High', pixFmt: 'yuv420p' })
    expect(Math.round(info.video!.fps)).toBe(30)
    expect(info.audio).toMatchObject({ codec: 'aac', channels: 1 })
    expect(Math.abs(m.duration_ms - 6000)).toBeLessThan(150)
  })

  it('the source video is removed after the build', () => {
    expect(existsSync(good.src)).toBe(false)
  })

  it('the validator accepts a correct bundle', async () => {
    expect(await validateBundle(good.out)).toEqual([])
  })

  it('B1: an atlas of two tiles — rejected', async () => {
    const d = await variant(good.out, () => {}, (i, o) => ['-i', i, '-vf', 'crop=1024:910:0:0', '-c:a', 'copy', o])
    expect((await validateBundle(d)).join()).toMatch(/B1/)
  }, 60000)

  it('B2: tile_width off by 1 pixel — rejected', async () => {
    const d = await variant(good.out, (m) => { m.atlas.tile_width = 511 })
    expect((await validateBundle(d)).join()).toMatch(/B2/)
  })

  it('B3: noise in the DEPTH tile in flat mode — rejected', async () => {
    const d = await variant(good.out, () => {}, (i, o) => [
      '-i', i, '-filter_complex',
      '[0:v]split[a][b];[b]crop=512:910:1024:0,noise=alls=80:allf=t[n];[a][n]overlay=1024:0,format=yuv420p[v]',
      '-map', '[v]', '-map', '0:a', '-c:a', 'copy', '-c:v', 'libx264', '-profile:v', 'high', o,
    ])
    expect((await validateBundle(d)).join()).toMatch(/B3/)
  }, 60000)

  it('B4: near_m and far_m swapped — rejected', async () => {
    const d = await variant(good.out, (m) => { [m.geometry.near_m, m.geometry.far_m] = [m.geometry.far_m, m.geometry.near_m] })
    expect((await validateBundle(d)).join()).toMatch(/B4/)
  })

  it('B5: duration_ms off by a second — rejected', async () => {
    const d = await variant(good.out, (m) => { m.duration_ms += 1000 })
    expect((await validateBundle(d)).join()).toMatch(/B5/)
  })

  it('B6: a geotag in the atlas — rejected', async () => {
    const d = await variant(good.out, () => {}, (i, o) => ['-i', i, '-c', 'copy', '-metadata', 'location=+55.7558+037.6173/', '-movflags', '+use_metadata_tags', o])
    expect((await validateBundle(d)).join()).toMatch(/B6/)
  }, 60000)

  it('B6: a bundle built from a geotagged file is clean', async () => {
    const b = await build('geotag.mp4')
    expect(await validateBundle(b.out)).toEqual([])
    const info = await probe(join(b.out, 'atlas.mp4'))
    expect(JSON.stringify(info.tags)).not.toMatch(/55\.7558|TestPhone|Model X|2026-10-08/)
    rmSync(b.dir, { recursive: true })
  }, 120000)

  it('no audio — the build fails, no leftovers remain', async () => {
    const dir = tmp()
    const src = join(dir, 'mute.webm')
    await run('ffmpeg', ['-f', 'lavfi', '-i', 'testsrc2=s=720x1280:r=30:d=6', '-c:v', 'libvpx', src])
    const out = join(dir, 'bundle')
    await expect(processMessage({ id: 'm_mute', sourcePath: src, outDir: out, mode: 'flat', effect, heightM: 0.42 })).rejects.toThrow(/no audio/)
    expect(existsSync(out)).toBe(false)
    expect(existsSync(src)).toBe(false)
  }, 60000)
})
