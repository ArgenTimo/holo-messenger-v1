import { mkdirSync, rmSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { run, probe, probeArgs, measureDuration } from './ffmpeg'
import { sniffContainer, untrustedInput, untrustedDecodeInput } from './sniff'
import { BoxSegmentation, FlatDepth, InflateDepth } from './stubs'
import { NoGpuError, ObjectSegmentation, RvmSegmentation, SapiensDepth, regionMask, resolveModels } from './models'
import type { Subject } from '../shared/subject'
import type { DepthProvider, DepthResult, MaskSource, SegmentationProvider, ClipInfo } from './providers'
import {
  ATLAS_FPS, ATLAS_LAYOUT, DEFAULT_AUDIO, DEFAULT_GEOMETRY, DEFAULT_PROJECTOR, MANIFEST_VERSION, TILE_HEIGHT, TILE_WIDTH,
  parseManifest, type Manifest, type Mode,
} from '../shared/manifest'
import type { Effect } from '../shared/effects'
import { QUALITY, type Quality } from '../shared/quality'

export interface JobInput {
  id: string
  sourcePath: string
  outDir: string
  mode: Mode
  effect: Effect
  heightM: number
  /** качество объёма; по умолчанию обычное */
  quality?: Quality
  /** кадр: 0 — весь (ничего не обрезается, поля), 1 — заполнение (края срезаются). По умолчанию 0 */
  frameZoom?: number
  /** что вырезать: голова, по пояс, целиком, предмет; по умолчанию auto (shared/subject.ts) */
  subject?: Subject
  signal?: AbortSignal
}

export type ProgressFn = (fraction: number) => void

export { MIN_DURATION_S, MAX_DURATION_S } from '../shared/limits'
import { MIN_DURATION_S, MAX_DURATION_S } from '../shared/limits'
export const MAX_SOURCE_SIDE = 4096
/** Меньше этой доли кадра под силуэтом — считаем, что человека нет */
export const MIN_PERSON_COVERAGE = 0.01
// Жёсткий таймаут на весь конвейер, после которого процессы убиваются (docs/09)
// С моделями на ноутбучной GPU 15 с ролика — около минуты; 30 с — до двух
export const PIPELINE_TIMEOUT_MS = Number(process.env.HOLO_PIPELINE_TIMEOUT_MS || 300_000)

export interface Providers { segmentation: SegmentationProvider; depth: DepthProvider }
/** Провайдеры по окружению: HOLO_SEGMENTATION / HOLO_DEPTH, по умолчанию — модели, если есть веса (models.ts). */
export function defaultProviders(quality: Quality = 'standard', subject: Subject = 'auto'): Providers {
  const m = resolveModels()
  // предмет: модели людей (RVM, Sapiens) тут не помогут — вырезка по цвету и объём из силуэта, покруглее человеческого
  if (subject === 'object') {
    return { segmentation: m.segmentation === 'rvm' ? new ObjectSegmentation() : new BoxSegmentation(), depth: new InflateDepth({ sigmaFrac: 0.08, depthScale: 0.2 }) }
  }
  return {
    segmentation: m.segmentation === 'rvm' ? new RvmSegmentation(quality) : new BoxSegmentation(),
    depth: m.depth === 'sapiens' ? new SapiensDepth(quality, subject === 'auto' ? undefined : subject) : m.depth === 'flat' ? new FlatDepth() : new InflateDepth(),
  }
}

// Параметры кодирования атласа — docs/03-bundle-format.md, таблица «Параметры кодирования».
// pix_fmt yuv420p вместо «без субдискретизации» — см. журнал, противоречие №1.
// Битрейт — по качеству: docs/03 — 2500 кбит/с; «Ультра» (эксперимент) — выше и медленнее пресет: меньше шума сжатия в глубине
const atlasVideo = (kbps: number) => [
  '-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-preset', kbps > 2500 ? 'slow' : 'veryfast',
  '-b:v', `${kbps}k`, '-maxrate', `${Math.round(kbps * 1.2)}k`, '-bufsize', `${kbps * 2}k`, '-r', String(ATLAS_FPS), '-g', String(ATLAS_FPS * 2),
  '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
]
const ATLAS_AUDIO = ['-c:a', 'aac', '-b:a', '96k', '-ac', '1', '-ar', '48000']
// Всё лишнее из контейнера — вон: метаданные, главы, теги потоков (docs/05, «что обработка обязана выбросить»)
const STRIP = ['-map_metadata', '-1', '-map_chapters', '-1', '-metadata:s:v', 'handler_name=', '-metadata:s:a', 'handler_name=', '-fflags', '+bitexact', '-flags:v', '+bitexact', '-flags:a', '+bitexact']

function maskInput(m: MaskSource): string[] {
  return m.kind === 'still' ? ['-loop', '1', '-framerate', String(ATLAS_FPS), '-i', m.path] : ['-i', m.path]
}

/**
 * Кадрирование под тайл: от «весь кадр» (вписать, поля чёрные — у масок там пусто) до «заполнение»
 * (как было: обрезать края). Между ними — плавно (по степени, чтобы середина ощущалась равномерно).
 * Размеры источника — с учётом поворота (телефоны пишут «лёжа» с пометкой rotation, ffmpeg поворачивает сам).
 */
export function frameFilter(v: { width: number; height: number; rotation?: number }, zoom: number): string {
  const turned = Math.abs(Math.round((v.rotation ?? 0) / 90)) % 2 === 1
  const W = turned ? v.height : v.width
  const H = turned ? v.width : v.height
  const contain = Math.min(TILE_WIDTH / W, TILE_HEIGHT / H)
  const cover = Math.max(TILE_WIDTH / W, TILE_HEIGHT / H)
  const z = Math.min(1, Math.max(0, zoom))
  const s = contain * (cover / contain) ** z
  const even = (x: number) => Math.max(2, 2 * Math.round(x / 2))
  const sw = even(W * s), sh = even(H * s)
  const cw = Math.min(sw, TILE_WIDTH), ch = Math.min(sh, TILE_HEIGHT)
  return `scale=${sw}:${sh},crop=${cw}:${ch},pad=${TILE_WIDTH}:${TILE_HEIGHT}:(ow-iw)/2:(oh-ih)/2:black`
}

/**
 * Конвейер docs/05: нормализация → сегментация → глубина → (сглаживание) → атлас → манифест.
 * Успех: в outDir лежат atlas.mp4 и manifest.json, исходник удалён.
 * Ошибка: outDir не существует, исходник удалён, полуфабрикатов нет.
 */
export async function processMessage(job: JobInput, reportProgress: ProgressFn = () => {}, providers: Providers = defaultProviders(job.quality, job.subject)): Promise<Manifest> {
  // полоса у отправителя не должна откатываться: только вперёд, без мусорных значений
  let shown = 0
  const onProgress: ProgressFn = (p) => {
    if (!Number.isFinite(p) || p <= shown) return
    shown = Math.min(1, p)
    reportProgress(shown)
  }
  const work = `${job.outDir}.work`
  const q = QUALITY[job.quality ?? 'standard']
  const timeout = AbortSignal.timeout(Math.max(PIPELINE_TIMEOUT_MS, q.timeoutMs))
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
      '-vf', `fps=${ATLAS_FPS},${frameFilter(src.video, job.frameZoom ?? 0)},setsar=1`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '14', '-pix_fmt', 'yuv420p', ...ATLAS_AUDIO, normalized],
    { ...opts, onProgress: (t) => onProgress(0.1 * Math.min(1, t / srcDuration)) })
    const clip: ClipInfo = { path: normalized, width: TILE_WIDTH, height: TILE_HEIGHT, duration: (await probe(normalized)).duration, workDir: work }

    // 2–3. Модели (здесь — заглушки)
    // Доли шагов: глубина — самый долгий (модель), атлас — кодирование
    const vol = job.mode === 'volumetric'
    const [segEnd, depthEnd] = vol ? [0.3, 0.85] : [0.8, 0.8]
    const step = (from: number, to: number): ClipInfo => ({ ...clip, signal: opts.signal, onProgress: (f) => onProgress(from + (to - from) * Math.min(1, f)) })
    let depthProvider = providers.depth
    // GPU пропала — заглушки за секунды лучше, чем таймаут через пять минут
    const noGpu = (e: unknown) => {
      if (!(e instanceof NoGpuError)) throw e
      console.warn(`[worker] ${job.id}: ${e.message} — запасной путь (круг + купол)`)
    }
    let mask = await providers.segmentation.segment(step(0.1, segEnd)).catch(async (e) => {
      noGpu(e)
      depthProvider = new InflateDepth()
      return new BoxSegmentation().segment(clip)
    })
    // Человек не нашёлся (ракурс, свет, не человек) — пустое сообщение хуже круга-заглушки: она и купол
    if (mask.coverage !== undefined && mask.coverage < MIN_PERSON_COVERAGE) {
      console.warn(`[worker] ${job.id}: человек в кадре не найден (доля ${mask.coverage.toFixed(3)}), запасной круг`)
      mask = await new BoxSegmentation().segment(clip)
      depthProvider = new InflateDepth()
    } else if ((job.subject === 'head' || job.subject === 'torso') && providers.segmentation.name === 'rvm') {
      // только голова / по пояс: режем маску человека по шее. Не вышло — остаётся весь человек, а не пустота
      const whole = mask
      mask = await regionMask({ ...clip, signal: opts.signal }, whole, job.subject).then((r) => {
        if (r.by === 'none') console.warn(`[worker] ${job.id}: ни лица, ни шеи (крупный план?) — маска целиком`)
        return r
      }).catch((e) => { console.warn(`[worker] ${job.id}: вырезка «${job.subject}» не удалась: ${(e as Error).message}`); return whole })
    }
    onProgress(segEnd)
    const depth: DepthResult = vol
      ? await depthProvider.estimate(step(segEnd, depthEnd), mask).catch((e) => { noGpu(e); return new InflateDepth().estimate(clip, mask) })
      : await new FlatDepth().estimate(clip)
    onProgress(depthEnd)
    // 4. Временное сглаживание — у заглушек нечего сглаживать (константы). Этап S5.

    // 5. Атлас: COLOR | ALPHA | DEPTH, звук внутри того же файла
    const atlasTmp = join(work, 'atlas.mp4')
    await run('ffmpeg', ['-i', normalized, ...maskInput(mask), ...maskInput(depth.depth), ...STRIP,
      '-filter_complex', `[1:v]format=gray,scale=${TILE_WIDTH}:${TILE_HEIGHT}[a];[2:v]format=gray,scale=${TILE_WIDTH}:${TILE_HEIGHT}[d];[0:v][a][d]hstack=inputs=3:shortest=1,format=yuv420p[v]`,
      '-map', '[v]', '-map', '0:a', '-t', String(clip.duration), ...atlasVideo(q.atlasKbps), ...ATLAS_AUDIO, '-movflags', '+faststart', atlasTmp],
    { ...opts, onProgress: (t) => onProgress(depthEnd + (0.98 - depthEnd) * Math.min(1, t / clip.duration)) })

    // 6. Манифест
    const atlas = await probe(atlasTmp)
    const manifest: Manifest = parseManifest({
      version: MANIFEST_VERSION,
      id: job.id,
      mode: job.mode,
      duration_ms: Math.round(atlas.duration * 1000),
      atlas: { url: 'atlas.mp4', tile_width: TILE_WIDTH, tile_height: TILE_HEIGHT, layout: ATLAS_LAYOUT, fps: ATLAS_FPS },
      geometry: { ...DEFAULT_GEOMETRY, grid_w: q.grid[0], grid_h: q.grid[1], near_m: depth.near_m, far_m: depth.far_m, world_height_m: job.heightM, ...(depth.depth_scale ? { depth_scale: depth.depth_scale } : {}) },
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
