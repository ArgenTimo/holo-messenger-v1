// Bundle format checks B1–B6 (docs/11-acceptance.md). Returns a list of violations; empty means the bundle is valid.
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { run, probe } from './ffmpeg'
import { parseManifest, type Manifest } from '../shared/manifest'

// Anything resembling a geotag, a device, or a capture time
const PRIVATE_TAG = /location|gps|xyz|iso6709|make|model|creation_time|date|com\.apple|com\.android|artist|author|comment|device|software/i
const ISO6709 = /[+-]\d{1,2}\.\d+[+-]\d{1,3}\.\d+/
// Brightness variation in a "constant" tile still attributed to compression
const FLAT_TOLERANCE = 6

/** Brightness range of the DEPTH tile over sampled frames: min/max across all sampled frames. */
async function depthRange(atlas: string, m: Manifest): Promise<{ min: number; max: number }> {
  const { tile_width: w, tile_height: h } = m.atlas
  const out = await run('ffmpeg', ['-i', atlas, '-vf', `fps=2,crop=${w}:${h}:${2 * w}:0,signalstats,metadata=print:file=-`, '-an', '-f', 'null', '-'])
  const mins = [...out.matchAll(/signalstats\.YMIN=(\d+)/g)].map((x) => Number(x[1]))
  const maxs = [...out.matchAll(/signalstats\.YMAX=(\d+)/g)].map((x) => Number(x[1]))
  if (!mins.length) throw new Error('signalstats returned no frames')
  return { min: Math.min(...mins), max: Math.max(...maxs) }
}

export async function validateBundle(dir: string): Promise<string[]> {
  const errors: string[] = []
  const atlasPath = join(dir, 'atlas.mp4')
  const manifestPath = join(dir, 'manifest.json')
  if (!existsSync(atlasPath) || !existsSync(manifestPath)) return ['bundle: atlas.mp4 or manifest.json missing']

  const raw = JSON.parse(readFileSync(manifestPath, 'utf8'))
  // B4 is checked separately and before the overall structure so the reason is named explicitly
  const g = raw?.geometry ?? {}
  if (!(g.near_m > 0 && g.far_m > 0 && g.near_m < g.far_m)) errors.push(`B4: near_m=${g.near_m}, far_m=${g.far_m} — need 0 < near < far`)
  let m: Manifest
  try {
    m = parseManifest(raw)
  } catch (e) {
    if (!errors.length) errors.push(`manifest: ${(e as Error).message}`)
    return errors
  }

  const info = await probe(atlasPath)
  const v = info.video
  if (!v) return [...errors, 'atlas: no video']
  if (!info.audio) errors.push('atlas: no audio track')

  // B1: exactly three tiles of equal width
  const tiles = v.width / m.atlas.tile_width
  if (Math.round(tiles) !== 3 || v.width % 3 !== 0) errors.push(`B1: atlas has ${tiles.toFixed(2)} tiles of width ${m.atlas.tile_width}, need exactly 3`)
  // B2: manifest and video sizes match to the pixel
  if (v.width !== 3 * m.atlas.tile_width || v.height !== m.atlas.tile_height) {
    errors.push(`B2: video is ${v.width}×${v.height}, manifest promises ${3 * m.atlas.tile_width}×${m.atlas.tile_height}`)
  }
  // B3: in flat mode DEPTH is constant
  if (m.mode === 'flat' && errors.every((e) => !e.startsWith('B1') && !e.startsWith('B2'))) {
    const r = await depthRange(atlasPath, m)
    if (r.max - r.min > FLAT_TOLERANCE) errors.push(`B3: flat mode, but DEPTH varies ${r.min}..${r.max}`)
  }
  // B5: duration ±100 ms
  const realMs = Math.round(info.duration * 1000)
  if (Math.abs(realMs - m.duration_ms) > 100) errors.push(`B5: duration_ms=${m.duration_ms}, video is ${realMs} ms`)
  // B6: no geotag, no device, no capture time
  const tagSets = [info.tags, v.tags, info.audio?.tags ?? {}]
  for (const tags of tagSets) {
    for (const [k, val] of Object.entries(tags)) {
      if (PRIVATE_TAG.test(k) || ISO6709.test(String(val))) errors.push(`B6: metadata ${k}=${val}`)
    }
  }
  return errors
}
