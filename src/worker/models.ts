// Real models (demo, docs/05 steps 2–4): RobustVideoMatting and Sapiens-depth via models/holo_models.py.
// Licenses: RVM is GPL-3.0, Sapiens is CC-BY-NC-4.0 — fine to show, not to sell. Replace before launch (see the journal).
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
 * A compatible libcuda. If an auto-update replaced the NVIDIA userspace library while the kernel still runs the old
 * driver (no reboot yet), CUDA does not work. Then libcuda matching the kernel version is taken from an unpacked
 * package in models/nvidia-<version>/ (nothing is installed, the system is unchanged), for the models process only.
 * When the kernel already matches the system library (after a reboot), no local copy is needed.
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
  } catch { /* no models folder */ }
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

/** Relief (scene meters at a 0.42 m message height) per framing. It used to be 0.2/0.17: from the side the face looked like a shelf
 *  and the torso leaned back; 0.08 was tuned from side shots (journal, part 10). The server scales it with height. */
export const DEPTH_SCALE: Record<Framing, number> = { head: 0.08, torso: 0.09, full: 0.11 }

/** The models refused: CUDA is unavailable. The worker switches to the fallback path (stubs) */
export class NoGpuError extends Error {
  constructor(msg = 'no GPU: CUDA unavailable') { super(msg) }
}

/** There is a GPU but another program holds its memory: same fallback path as without a GPU */
export class GpuBusyError extends NoGpuError {
  constructor() { super('GPU busy with another program: out of memory') }
}
const NO_GPU_EXIT = 3
/** holo_models.py OOM_EXIT: out of GPU memory */
const GPU_BUSY_EXIT = 4

/** Whether the models have a GPU: for /api/v1/health and the startup warning */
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
      // "[models] depth 120/450" → step fraction
      const m = [...s.matchAll(/\[models\] \w+ (\d+)\/(\d+)/g)].pop()
      if (m) clip.onProgress?.(Number(m[1]) / Number(m[2]))
    })
    p.on('error', fail)
    p.on('close', (code, sig) => {
      if (code === 0) ok()
      else if (code === NO_GPU_EXIT) fail(new NoGpuError())
      else if (code === GPU_BUSY_EXIT) fail(new GpuBusyError())
      else fail(new Error(`model ${args[0]} exited ${sig ? `with signal ${sig}` : `with code ${code}`}: ${tail.trim().split('\n').slice(-2).join(' | ')}`))
    })
  })
}

export class RvmSegmentation implements SegmentationProvider {
  readonly name = 'rvm'
  constructor(readonly quality: Quality = 'standard') {}
  async segment(clip: ClipInfo): Promise<MaskSource> {
    const path = join(clip.workDir, 'mask.mkv')
    // Ultra: segmentation at full resolution (finer edges)
    const qEnv: Record<string, string> = QUALITY[this.quality].ultra ? { HOLO_DEPTH_ULTRA: '1' } : {}
    await runModel(['segment', clip.path, path], clip, qEnv).catch(async (e) => {
      if (!(e instanceof NoGpuError)) throw e
      // RVM is light: ~3 s per second of video on the CPU, so a person stays a person even without a GPU
      console.warn(`[models] ${(e as Error).message} — segmenting on the CPU`)
      await runModel(['segment', clip.path, path], clip, { ...qEnv, HOLO_ALLOW_CPU: '1' })
    })
    const { coverage_mean } = JSON.parse(readFileSync(path + '.json', 'utf8')) as { coverage_mean: number }
    clip.onProgress?.(1)
    return { kind: 'video', path, coverage: coverage_mean }
  }
}

/** Head or waist up: the person mask is cut by the face (YuNet) or the silhouette's neck; CPU */
export async function regionMask(clip: ClipInfo, mask: MaskSource, subject: 'head' | 'torso'): Promise<MaskSource & { by: 'face' | 'neck' | 'none' }> {
  const path = join(clip.workDir, `mask-${subject}.mkv`)
  await runModel(['region', clip.path, mask.path, path, subject], clip)
  const info = JSON.parse(readFileSync(path + '.json', 'utf8')) as { coverage_mean: number; by: 'face' | 'neck' | 'none' }
  return { kind: 'video', path, coverage: info.coverage_mean, by: info.by }
}

/** Not a person: an object in the middle of the frame (GrabCut, CPU). RVM is a people model and cannot cut out objects */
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
  /** framing: set by the sender (head, waist up, full body); otherwise guessed from the silhouette */
  constructor(readonly quality: Quality = 'standard', readonly framing?: Framing) {}
  async estimate(clip: ClipInfo, mask?: MaskSource): Promise<DepthResult> {
    const q = QUALITY[this.quality]
    const qEnv: Record<string, string> = { HOLO_DEPTH_WEIGHTS: q.weights, HOLO_DEPTH_BUDGET_PER_S: String(q.budgetPerSec), HOLO_DEPTH_FRAME_S: String(q.frameS), ...(q.ultra ? { HOLO_DEPTH_ULTRA: '1' } : {}), ...(this.framing ? { HOLO_FRAMING: this.framing } : {}) }
    if (!mask || mask.kind !== 'video') throw new Error('SapiensDepth: a per-frame mask is required')
    const path = join(clip.workDir, 'depth.mkv')
    const info = join(clip.workDir, 'depth.json')
    try {
      await runModel(['depth', clip.path, mask.path, path, info], clip, qEnv)
    } catch (e) {
      if (!(e instanceof NoGpuError)) throw e
      // Sapiens is too slow on the CPU, so the volume is inflated from the person's silhouette (not a ball)
      console.warn(`[models] ${(e as Error).message} — volume from the silhouette`)
      return new InflateDepth({ sigmaFrac: 0.035, depthScale: 0.15 }).estimate(clip, mask)
    }
    const meta = JSON.parse(readFileSync(info, 'utf8')) as { framing: Framing }
    clip.onProgress?.(1)
    // Sapiens depth is relative: near/far are nominal, relief comes from depth_scale per framing
    return { depth: { kind: 'video', path }, near_m: 0.45, far_m: 1.3, depth_scale: DEPTH_SCALE[meta.framing], framing: meta.framing }
  }
}

export type SegmentationName = 'box' | 'rvm'
export type DepthName = 'flat' | 'inflate' | 'sapiens'

/** What is enabled: explicitly from the environment, else the real models if their weights are present, else stubs. */
export function resolveModels(env: NodeJS.ProcessEnv = process.env): { segmentation: SegmentationName; depth: DepthName } {
  const seg = (env.HOLO_SEGMENTATION || (hasWeights(RVM_WEIGHTS, env) ? 'rvm' : 'box')) as SegmentationName
  const depth = (env.HOLO_DEPTH || (hasWeights(SAPIENS_WEIGHTS, env) && seg === 'rvm' ? 'sapiens' : 'inflate')) as DepthName
  return { segmentation: seg, depth }
}

/** Which volume qualities can be chosen: weights present and real models enabled */
export function availableQualities(env: NodeJS.ProcessEnv = process.env): Quality[] {
  return (Object.keys(QUALITY) as Quality[]).filter((q) => hasWeights(QUALITY[q].weights, env))
}
