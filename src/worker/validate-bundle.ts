// Проверки формата бандла B1–B6 (docs/11-acceptance.md). Возвращает список нарушений, пустой — бандл годен.
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { run, probe } from './ffmpeg'
import { parseManifest, type Manifest } from '../shared/manifest'

// Что угодно похожее на геометку, устройство или время съёмки
const PRIVATE_TAG = /location|gps|xyz|iso6709|make|model|creation_time|date|com\.apple|com\.android|artist|author|comment|device|software/i
const ISO6709 = /[+-]\d{1,2}\.\d+[+-]\d{1,3}\.\d+/
// Перепад яркости в «константном» тайле, который ещё списываем на сжатие
const FLAT_TOLERANCE = 6

/** Диапазон яркости тайла DEPTH по выборке кадров: min/max по всем выбранным кадрам. */
async function depthRange(atlas: string, m: Manifest): Promise<{ min: number; max: number }> {
  const { tile_width: w, tile_height: h } = m.atlas
  const out = await run('ffmpeg', ['-i', atlas, '-vf', `fps=2,crop=${w}:${h}:${2 * w}:0,signalstats,metadata=print:file=-`, '-an', '-f', 'null', '-'])
  const mins = [...out.matchAll(/signalstats\.YMIN=(\d+)/g)].map((x) => Number(x[1]))
  const maxs = [...out.matchAll(/signalstats\.YMAX=(\d+)/g)].map((x) => Number(x[1]))
  if (!mins.length) throw new Error('signalstats не вернул кадров')
  return { min: Math.min(...mins), max: Math.max(...maxs) }
}

export async function validateBundle(dir: string): Promise<string[]> {
  const errors: string[] = []
  const atlasPath = join(dir, 'atlas.mp4')
  const manifestPath = join(dir, 'manifest.json')
  if (!existsSync(atlasPath) || !existsSync(manifestPath)) return ['бандл: нет atlas.mp4 или manifest.json']

  const raw = JSON.parse(readFileSync(manifestPath, 'utf8'))
  // B4 проверяем отдельно и до общей структуры, чтобы причина была названа явно
  const g = raw?.geometry ?? {}
  if (!(g.near_m > 0 && g.far_m > 0 && g.near_m < g.far_m)) errors.push(`B4: near_m=${g.near_m}, far_m=${g.far_m} — нужно 0 < near < far`)
  let m: Manifest
  try {
    m = parseManifest(raw)
  } catch (e) {
    if (!errors.length) errors.push(`манифест: ${(e as Error).message}`)
    return errors
  }

  const info = await probe(atlasPath)
  const v = info.video
  if (!v) return [...errors, 'атлас: нет видео']
  if (!info.audio) errors.push('атлас: нет звуковой дорожки')

  // B1: ровно три тайла равной ширины
  const tiles = v.width / m.atlas.tile_width
  if (Math.round(tiles) !== 3 || v.width % 3 !== 0) errors.push(`B1: в атласе ${tiles.toFixed(2)} тайла шириной ${m.atlas.tile_width}, нужно ровно 3`)
  // B2: размеры манифеста и видео совпадают до пикселя
  if (v.width !== 3 * m.atlas.tile_width || v.height !== m.atlas.tile_height) {
    errors.push(`B2: видео ${v.width}×${v.height}, манифест обещает ${3 * m.atlas.tile_width}×${m.atlas.tile_height}`)
  }
  // B3: в плоском режиме DEPTH константный
  if (m.mode === 'flat' && errors.every((e) => !e.startsWith('B1') && !e.startsWith('B2'))) {
    const r = await depthRange(atlasPath, m)
    if (r.max - r.min > FLAT_TOLERANCE) errors.push(`B3: плоский режим, а DEPTH меняется ${r.min}..${r.max}`)
  }
  // B5: длительность ±100 мс
  const realMs = Math.round(info.duration * 1000)
  if (Math.abs(realMs - m.duration_ms) > 100) errors.push(`B5: duration_ms=${m.duration_ms}, видео ${realMs} мс`)
  // B6: ни геометки, ни устройства, ни времени съёмки
  const tagSets = [info.tags, v.tags, info.audio?.tags ?? {}]
  for (const tags of tagSets) {
    for (const [k, val] of Object.entries(tags)) {
      if (PRIVATE_TAG.test(k) || ISO6709.test(String(val))) errors.push(`B6: метаданные ${k}=${val}`)
    }
  }
  return errors
}
