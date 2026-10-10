// Настоящие модели (демо, docs/05 шаги 2–4): RobustVideoMatting и Sapiens-depth через models/holo_models.py.
// Лицензии RVM — GPL-3.0, Sapiens — CC-BY-NC-4.0: показывать можно, продавать нельзя. К запуску — замена (журнал).
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { ClipInfo, DepthProvider, DepthResult, Framing, MaskSource, SegmentationProvider } from './providers'
import { InflateDepth } from './stubs'
import { QUALITY, type Quality } from '../shared/quality'

const ROOT = resolve(import.meta.dirname, '../..')
export const WEIGHTS_DIR = (env: NodeJS.ProcessEnv = process.env) => env.HOLO_WEIGHTS || join(ROOT, 'models/weights')
const PYTHON = () => process.env.HOLO_PYTHON || join(ROOT, 'models/.venv/bin/python')
const SCRIPT = join(ROOT, 'models/holo_models.py')

/**
 * Совместимая libcuda. Если автообновление заменило пользовательскую библиотеку NVIDIA, а в ядре ещё старый
 * драйвер (без перезагрузки), CUDA не работает. Тогда берём libcuda той же версии, что ядро, из распакованного
 * пакета в models/nvidia-<версия>/ (ничего не устанавливается, система не меняется) — только для процесса моделей.
 * Ядро уже совпадает с системной библиотекой (после перезагрузки) — своя не нужна.
 */
export function cudaCompatLibDir(modelsDir = join(ROOT, 'models'), procVersion = '/proc/driver/nvidia/version'): string | undefined {
  let kernel: string | undefined
  try { kernel = readFileSync(procVersion, 'utf8').match(/Kernel Module\s+([\d.]+)/)?.[1] } catch { return undefined }
  if (!kernel) return undefined
  try {
    for (const d of readdirSync(modelsDir)) {
      if (!d.startsWith('nvidia-')) continue
      const lib = join(modelsDir, d, 'usr/lib/x86_64-linux-gnu')
      if (existsSync(join(lib, `libcuda.so.${kernel}`))) return lib
    }
  } catch { /* нет папки моделей */ }
  return undefined
}

function modelEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const compat = cudaCompatLibDir()
  return {
    ...process.env,
    HOLO_WEIGHTS: WEIGHTS_DIR(),
    ...(compat ? { LD_LIBRARY_PATH: [compat, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':') } : {}),
    ...extra,
  }
}

export const RVM_WEIGHTS = 'rvm_mobilenetv3_fp32.torchscript'
export const SAPIENS_WEIGHTS = 'sapiens_0.3b_render_people_epoch_100_torchscript.pt2'
export const hasWeights = (file: string, env: NodeJS.ProcessEnv = process.env) => existsSync(join(WEIGHTS_DIR(env), file))

/** Рельеф (м сцены при высоте сообщения 0,42 м) по кадрированию. Было 0,2/0,17 — сбоку лицо выходило полкой,
 *  торс заваливался назад; 0,08 подобрано по снимкам сбоку (журнал, часть 10). Сервер масштабирует с высотой. */
export const DEPTH_SCALE: Record<Framing, number> = { head: 0.08, torso: 0.09, full: 0.11 }

/** Модели отказались: CUDA недоступна. Воркер переходит на запасной путь (заглушки) */
export class NoGpuError extends Error {
  constructor(msg = 'нет GPU: CUDA недоступна') { super(msg) }
}

/** Видеокарта есть, но память занята другой программой: запасной путь тот же, что без GPU */
export class GpuBusyError extends NoGpuError {
  constructor() { super('видеокарта занята другой программой: не хватило памяти') }
}
const NO_GPU_EXIT = 3
/** holo_models.py OOM_EXIT: не хватило видеопамяти */
const GPU_BUSY_EXIT = 4

/** Есть ли у моделей GPU — для /api/v1/health и предупреждения при старте */
export function checkGpu(): Promise<boolean> {
  return new Promise((ok) => {
    const p = spawn(PYTHON(), [SCRIPT, 'gpu'], { stdio: ['ignore', 'pipe', 'ignore'], env: modelEnv() })
    let out = ''
    p.stdout.on('data', (d: Buffer) => (out += d))
    p.on('error', () => ok(false))
    p.on('close', () => ok(out.trim() === 'yes'))
  })
}

function runModel(args: string[], clip: ClipInfo, extraEnv: Record<string, string> = {}): Promise<void> {
  return new Promise((ok, fail) => {
    const p = spawn(PYTHON(), [SCRIPT, ...args], { stdio: ['ignore', 'ignore', 'pipe'], signal: clip.signal, env: modelEnv(extraEnv) })
    let tail = ''
    p.stderr.on('data', (d: Buffer) => {
      const s = d.toString()
      tail = (tail + s).slice(-2000)
      // «[models] depth 120/450» → доля шага
      const m = [...s.matchAll(/\[models\] \w+ (\d+)\/(\d+)/g)].pop()
      if (m) clip.onProgress?.(Number(m[1]) / Number(m[2]))
    })
    p.on('error', fail)
    p.on('close', (code, sig) => {
      if (code === 0) ok()
      else if (code === NO_GPU_EXIT) fail(new NoGpuError())
      else if (code === GPU_BUSY_EXIT) fail(new GpuBusyError())
      else fail(new Error(`модель ${args[0]} завершилась ${sig ? `сигналом ${sig}` : `с кодом ${code}`}: ${tail.trim().split('\n').slice(-2).join(' | ')}`))
    })
  })
}

export class RvmSegmentation implements SegmentationProvider {
  readonly name = 'rvm'
  constructor(readonly quality: Quality = 'standard') {}
  async segment(clip: ClipInfo): Promise<MaskSource> {
    const path = join(clip.workDir, 'mask.mkv')
    // «Ультра» — вырезка в полном разрешении (тоньше край)
    const qEnv: Record<string, string> = QUALITY[this.quality].ultra ? { HOLO_DEPTH_ULTRA: '1' } : {}
    await runModel(['segment', clip.path, path], clip, qEnv).catch(async (e) => {
      if (!(e instanceof NoGpuError)) throw e
      // RVM лёгкая: на процессоре ~3 с на секунду ролика — человек остаётся человеком и без видеокарты
      console.warn(`[models] ${(e as Error).message} — вырезка на процессоре`)
      await runModel(['segment', clip.path, path], clip, { ...qEnv, HOLO_ALLOW_CPU: '1' })
    })
    const { coverage_mean } = JSON.parse(readFileSync(path + '.json', 'utf8')) as { coverage_mean: number }
    clip.onProgress?.(1)
    return { kind: 'video', path, coverage: coverage_mean }
  }
}

/** Голова или по пояс: маска человека режется по лицу (YuNet) или по шее силуэта; процессор */
export async function regionMask(clip: ClipInfo, mask: MaskSource, subject: 'head' | 'torso'): Promise<MaskSource & { by: 'face' | 'neck' | 'none' }> {
  const path = join(clip.workDir, `mask-${subject}.mkv`)
  await runModel(['region', clip.path, mask.path, path, subject], clip)
  const info = JSON.parse(readFileSync(path + '.json', 'utf8')) as { coverage_mean: number; by: 'face' | 'neck' | 'none' }
  return { kind: 'video', path, coverage: info.coverage_mean, by: info.by }
}

/** Не человек: предмет в центре кадра (GrabCut, процессор). RVM — модель людей, предмет она не вырежет */
export class ObjectSegmentation implements SegmentationProvider {
  readonly name = 'object'
  async segment(clip: ClipInfo): Promise<MaskSource> {
    const path = join(clip.workDir, 'mask-object.mkv')
    await runModel(['object', clip.path, path], clip)
    const { coverage_mean } = JSON.parse(readFileSync(path + '.json', 'utf8')) as { coverage_mean: number }
    clip.onProgress?.(1)
    return { kind: 'video', path, coverage: coverage_mean }
  }
}

export class SapiensDepth implements DepthProvider {
  readonly name = 'sapiens'
  /** framing — задано отправителем (голова, по пояс, целиком); нет — угадывается по силуэту */
  constructor(readonly quality: Quality = 'standard', readonly framing?: Framing) {}
  async estimate(clip: ClipInfo, mask?: MaskSource): Promise<DepthResult> {
    const q = QUALITY[this.quality]
    const qEnv: Record<string, string> = { HOLO_DEPTH_WEIGHTS: q.weights, HOLO_DEPTH_BUDGET_PER_S: String(q.budgetPerSec), HOLO_DEPTH_FRAME_S: String(q.frameS), ...(q.ultra ? { HOLO_DEPTH_ULTRA: '1' } : {}), ...(this.framing ? { HOLO_FRAMING: this.framing } : {}) }
    if (!mask || mask.kind !== 'video') throw new Error('SapiensDepth: нужна покадровая маска')
    const path = join(clip.workDir, 'depth.mkv')
    const info = join(clip.workDir, 'depth.json')
    try {
      await runModel(['depth', clip.path, mask.path, path, info], clip, qEnv)
    } catch (e) {
      if (!(e instanceof NoGpuError)) throw e
      // Sapiens на процессоре не успевает — объём «надувается» из силуэта человека (не шар)
      console.warn(`[models] ${(e as Error).message} — объём из силуэта`)
      return new InflateDepth({ sigmaFrac: 0.035, depthScale: 0.15 }).estimate(clip, mask)
    }
    const meta = JSON.parse(readFileSync(info, 'utf8')) as { framing: Framing }
    clip.onProgress?.(1)
    // Глубина Sapiens относительная: near/far — условные, рельеф задаёт depth_scale по кадрированию
    return { depth: { kind: 'video', path }, near_m: 0.45, far_m: 1.3, depth_scale: DEPTH_SCALE[meta.framing], framing: meta.framing }
  }
}

export type SegmentationName = 'box' | 'rvm'
export type DepthName = 'flat' | 'inflate' | 'sapiens'

/** Что включено: явно из окружения, иначе — настоящие модели, если их веса на месте, иначе заглушки. */
export function resolveModels(env: NodeJS.ProcessEnv = process.env): { segmentation: SegmentationName; depth: DepthName } {
  const seg = (env.HOLO_SEGMENTATION || (hasWeights(RVM_WEIGHTS, env) ? 'rvm' : 'box')) as SegmentationName
  const depth = (env.HOLO_DEPTH || (hasWeights(SAPIENS_WEIGHTS, env) && seg === 'rvm' ? 'sapiens' : 'inflate')) as DepthName
  return { segmentation: seg, depth }
}

/** Какие качества объёма можно выбрать: есть веса и включены настоящие модели */
export function availableQualities(env: NodeJS.ProcessEnv = process.env): Quality[] {
  return (Object.keys(QUALITY) as Quality[]).filter((q) => hasWeights(QUALITY[q].weights, env))
}
