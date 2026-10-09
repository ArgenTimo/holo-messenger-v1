import { mkdirSync, rmSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { run, probe, probeArgs, measureDuration } from './ffmpeg'
import { sniffContainer, untrustedInput, untrustedDecodeInput } from './sniff'
import { BoxSegmentation, FlatDepth } from './stubs'
import type { DepthProvider, MaskSource, SegmentationProvider, ClipInfo } from './providers'
import {
  ATLAS_FPS, ATLAS_LAYOUT, DEFAULT_AUDIO, DEFAULT_GEOMETRY, DEFAULT_PROJECTOR, MANIFEST_VERSION, TILE_HEIGHT, TILE_WIDTH,
  parseManifest, type Manifest, type Mode,
} from '../shared/manifest'
import type { Effect } from '../shared/effects'

export interface JobInput {
  id: string
  sourcePath: string
  outDir: string
  mode: Mode
  effect: Effect
  heightM: number
  signal?: AbortSignal
}

export type ProgressFn = (fraction: number) => void

export const MIN_DURATION_S = 5
export const MAX_DURATION_S = 30
export const MAX_SOURCE_SIDE = 4096
// Жёсткий таймаут на весь конвейер, после которого процессы убиваются (docs/09)
export const PIPELINE_TIMEOUT_MS = Number(process.env.HOLO_PIPELINE_TIMEOUT_MS || 180_000)

export interface Providers { segmentation: SegmentationProvider; depth: DepthProvider }
export const stubProviders = (): Providers => ({ segmentation: new BoxSegmentation(), depth: new FlatDepth() })

// Параметры кодирования атласа — docs/03-bundle-format.md, таблица «Параметры кодирования».
// pix_fmt yuv420p вместо «без субдискретизации» — см. журнал, противоречие №1.
const ATLAS_VIDEO = [
  '-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-preset', 'veryfast',
  '-b:v', '2500k', '-maxrate', '3000k', '-bufsize', '5000k', '-r', String(ATLAS_FPS), '-g', String(ATLAS_FPS * 2),
  '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
]
const ATLAS_AUDIO = ['-c:a', 'aac', '-b:a', '96k', '-ac', '1', '-ar', '48000']
// Всё лишнее из контейнера — вон: метаданные, главы, теги потоков (docs/05, «что обработка обязана выбросить»)
const STRIP = ['-map_metadata', '-1', '-map_chapters', '-1', '-metadata:s:v', 'handler_name=', '-metadata:s:a', 'handler_name=', '-fflags', '+bitexact', '-flags:v', '+bitexact', '-flags:a', '+bitexact']

function maskInput(m: MaskSource): string[] {
  return m.kind === 'still' ? ['-loop', '1', '-framerate', String(ATLAS_FPS), '-i', m.path] : ['-i', m.path]
}

/**
 * Конвейер docs/05: нормализация → сегментация → глубина → (сглаживание) → атлас → манифест.
 * Успех: в outDir лежат atlas.mp4 и manifest.json, исходник удалён.
 * Ошибка: outDir не существует, исходник удалён, полуфабрикатов нет.
 */
export async function processMessage(job: JobInput, onProgress: ProgressFn = () => {}, providers: Providers = stubProviders()): Promise<Manifest> {
  const work = `${job.outDir}.work`
  const timeout = AbortSignal.timeout(PIPELINE_TIMEOUT_MS)
  const opts = { signal: job.signal ? AbortSignal.any([job.signal, timeout]) : timeout }
  rmSync(work, { recursive: true, force: true })
  mkdirSync(work, { recursive: true })
  try {
    // 1. Разбор и нормализация. Тип — по содержимому: ffprobe обязан узнать контейнер.
    const container = sniffContainer(job.sourcePath)
    if (!container) throw new Error('файл не похож на видео')
    const input = untrustedInput(job.sourcePath, container)
    const src = await probeArgs(input).catch(() => { throw new Error('файл не похож на видео') })
    if (!src.video) throw new Error('в файле нет видео')
    if (src.video.width > MAX_SOURCE_SIDE || src.video.height > MAX_SOURCE_SIDE) throw new Error('слишком большое разрешение')
    if (!src.audio) throw new Error('в записи нет звука')
    const srcDuration = await measureDuration(input, src, opts)
    if (srcDuration < MIN_DURATION_S - 0.25 || srcDuration > MAX_DURATION_S + 0.5) {
      throw new Error(`длительность ${srcDuration.toFixed(1)} с, допустимо ${MIN_DURATION_S}–${MAX_DURATION_S} с`)
    }
    const normalized = join(work, 'normalized.mp4')
    // -t: заявленной в контейнере длительности не верим, режем декодирование жёстко
    await run('ffmpeg', [...untrustedDecodeInput(job.sourcePath, container, MAX_DURATION_S + 0.5), '-t', String(MAX_DURATION_S + 0.5), ...STRIP,
      '-vf', `fps=${ATLAS_FPS},scale=${TILE_WIDTH}:${TILE_HEIGHT}:force_original_aspect_ratio=increase,crop=${TILE_WIDTH}:${TILE_HEIGHT},setsar=1`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '14', '-pix_fmt', 'yuv420p', ...ATLAS_AUDIO, normalized],
    { ...opts, onProgress: (t) => onProgress(0.4 * Math.min(1, t / srcDuration)) })
    const clip: ClipInfo = { path: normalized, width: TILE_WIDTH, height: TILE_HEIGHT, duration: (await probe(normalized)).duration, workDir: work }

    // 2–3. Модели (здесь — заглушки)
    const mask = await providers.segmentation.segment(clip)
    onProgress(0.45)
    const depth = job.mode === 'volumetric' ? await providers.depth.estimate(clip) : await new FlatDepth().estimate(clip)
    onProgress(0.5)
    // 4. Временное сглаживание — у заглушек нечего сглаживать (константы). Этап S5.

    // 5. Атлас: COLOR | ALPHA | DEPTH, звук внутри того же файла
    const atlasTmp = join(work, 'atlas.mp4')
    await run('ffmpeg', ['-i', normalized, ...maskInput(mask), ...maskInput(depth.depth), ...STRIP,
      '-filter_complex', `[1:v]format=gray,scale=${TILE_WIDTH}:${TILE_HEIGHT}[a];[2:v]format=gray,scale=${TILE_WIDTH}:${TILE_HEIGHT}[d];[0:v][a][d]hstack=inputs=3:shortest=1,format=yuv420p[v]`,
      '-map', '[v]', '-map', '0:a', '-t', String(clip.duration), ...ATLAS_VIDEO, ...ATLAS_AUDIO, '-movflags', '+faststart', atlasTmp],
    { ...opts, onProgress: (t) => onProgress(0.5 + 0.45 * Math.min(1, t / clip.duration)) })

    // 6. Манифест
    const atlas = await probe(atlasTmp)
    const manifest: Manifest = parseManifest({
      version: MANIFEST_VERSION,
      id: job.id,
      mode: job.mode,
      duration_ms: Math.round(atlas.duration * 1000),
      atlas: { url: 'atlas.mp4', tile_width: TILE_WIDTH, tile_height: TILE_HEIGHT, layout: ATLAS_LAYOUT, fps: ATLAS_FPS },
      geometry: { ...DEFAULT_GEOMETRY, near_m: depth.near_m, far_m: depth.far_m, world_height_m: job.heightM },
      effect: job.effect,
      projector: DEFAULT_PROJECTOR,
      audio: DEFAULT_AUDIO,
      playback: { loop: false, autostart: false },
    })
    rmSync(job.outDir, { recursive: true, force: true })
    mkdirSync(job.outDir, { recursive: true })
    renameSync(atlasTmp, join(job.outDir, 'atlas.mp4'))
    writeFileSync(join(job.outDir, 'manifest.json'), JSON.stringify(manifest, null, 2))
    onProgress(1)
    return manifest
  } catch (e) {
    rmSync(job.outDir, { recursive: true, force: true })
    throw e
  } finally {
    rmSync(work, { recursive: true, force: true })
    rmSync(job.sourcePath, { force: true })
  }
}
