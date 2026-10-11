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
  /** volume quality; standard by default */
  quality?: Quality
  /** frame: 0 = whole frame (nothing cropped, letterboxed), 1 = fill (edges cropped). 0 by default */
  frameZoom?: number
  /** what to cut out: head, waist up, full body, object; auto by default (shared/subject.ts) */
  subject?: Subject
  signal?: AbortSignal
}

export type ProgressFn = (fraction: number) => void

export { MIN_DURATION_S, MAX_DURATION_S } from '../shared/limits'
import { MIN_DURATION_S, MAX_DURATION_S } from '../shared/limits'
export const MAX_SOURCE_SIDE = 4096
/** Below this share of the frame under the silhouette, assume there is no person */
export const MIN_PERSON_COVERAGE = 0.01
// Hard timeout for the whole pipeline, after which processes are killed (docs/09)
// With models on a laptop GPU, 15 s of video takes about a minute; 30 s up to two
export const PIPELINE_TIMEOUT_MS = Number(process.env.HOLO_PIPELINE_TIMEOUT_MS || 300_000)

export interface Providers { segmentation: SegmentationProvider; depth: DepthProvider }
/** Providers from the environment: HOLO_SEGMENTATION / HOLO_DEPTH; by default the models if weights exist (models.ts). */
export function defaultProviders(quality: Quality = 'standard', subject: Subject = 'auto'): Providers {
  const m = resolveModels()
  // object: people models (RVM, Sapiens) don't help here — color-based cutout and a rounder silhouette volume than for people
  if (subject === 'object') {
    return { segmentation: m.segmentation === 'rvm' ? new ObjectSegmentation() : new BoxSegmentation(), depth: new InflateDepth({ sigmaFrac: 0.08, depthScale: 0.2 }) }
  }
  return {
    segmentation: m.segmentation === 'rvm' ? new RvmSegmentation(quality) : new BoxSegmentation(),
    depth: m.depth === 'sapiens' ? new SapiensDepth(quality, subject === 'auto' ? undefined : subject) : m.depth === 'flat' ? new FlatDepth() : new InflateDepth(),
  }
}

// Atlas encoding parameters: docs/03-bundle-format.md, "Encoding parameters" table.
// pix_fmt yuv420p instead of "no chroma subsampling": see the journal, conflict #1.
// Bitrate depends on quality: docs/03 says 2500 kbit/s; Ultra (experimental) is higher with a slower preset: less compression noise in depth
const atlasVideo = (kbps: number) => [
  '-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-preset', kbps > 2500 ? 'slow' : 'veryfast',
  '-b:v', `${kbps}k`, '-maxrate', `${Math.round(kbps * 1.2)}k`, '-bufsize', `${kbps * 2}k`, '-r', String(ATLAS_FPS), '-g', String(ATLAS_FPS * 2),
  '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
]
const ATLAS_AUDIO = ['-c:a', 'aac', '-b:a', '96k', '-ac', '1', '-ar', '48000']
// Strip everything extra from the container: metadata, chapters, stream tags (docs/05, "what processing must discard")
const STRIP = ['-map_metadata', '-1', '-map_chapters', '-1', '-metadata:s:v', 'handler_name=', '-metadata:s:a', 'handler_name=', '-fflags', '+bitexact', '-flags:v', '+bitexact', '-flags:a', '+bitexact']

function maskInput(m: MaskSource): string[] {
  return m.kind === 'still' ? ['-loop', '1', '-framerate', String(ATLAS_FPS), '-i', m.path] : ['-i', m.path]
}

/**
 * Framing into the tile: from "whole frame" (fit, black margins, empty in the masks) to "fill"
 * (the old behavior: crop the edges). Smooth in between (power curve, so the middle feels even).
 * Source size accounts for rotation (phones record sideways with a rotation flag; ffmpeg rotates by itself).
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
 * docs/05 pipeline: normalize → segment → depth → (smoothing) → atlas → manifest.
 * Success: outDir holds atlas.mp4 and manifest.json, the source is deleted.
 * Failure: outDir does not exist, the source is deleted, no partial output remains.
 */
export async function processMessage(job: JobInput, reportProgress: ProgressFn = () => {}, providers: Providers = defaultProviders(job.quality, job.subject)): Promise<Manifest> {
  // the sender's progress bar must not go back: forward only, no garbage values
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
    // 1. Parse and normalize. Type by content: ffprobe must recognize the container.
    const container = sniffContainer(job.sourcePath)
    if (!container) throw new Error('file does not look like a video')
    const input = untrustedInput(job.sourcePath, container)
    const src = await probeArgs(input).catch(() => { throw new Error('file does not look like a video') })
    if (!src.video) throw new Error('no video in the file')
    if (src.video.width > MAX_SOURCE_SIDE || src.video.height > MAX_SOURCE_SIDE) throw new Error('resolution too large')
    if (!src.audio) throw new Error('no audio in the recording')
    const srcDuration = await measureDuration(input, src, opts)
    if (srcDuration < MIN_DURATION_S - 0.25 || srcDuration > MAX_DURATION_S + 0.5) {
      throw new Error(`duration ${srcDuration.toFixed(1)} s, allowed ${MIN_DURATION_S}–${MAX_DURATION_S} s`)
    }
    const normalized = join(work, 'normalized.mp4')
    // -t: the container's declared duration is not trusted, decoding is cut off hard
    await run('ffmpeg', [...untrustedDecodeInput(job.sourcePath, container, MAX_DURATION_S + 0.5), '-t', String(MAX_DURATION_S + 0.5), ...STRIP,
      '-vf', `fps=${ATLAS_FPS},${frameFilter(src.video, job.frameZoom ?? 0)},setsar=1`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '14', '-pix_fmt', 'yuv420p', ...ATLAS_AUDIO, normalized],
    { ...opts, onProgress: (t) => onProgress(0.1 * Math.min(1, t / srcDuration)) })
    const clip: ClipInfo = { path: normalized, width: TILE_WIDTH, height: TILE_HEIGHT, duration: (await probe(normalized)).duration, workDir: work }

    // 2–3. Models (or stubs)
    // Step shares: depth is the longest (model), atlas is encoding
    const vol = job.mode === 'volumetric'
    const [segEnd, depthEnd] = vol ? [0.3, 0.85] : [0.8, 0.8]
    const step = (from: number, to: number): ClipInfo => ({ ...clip, signal: opts.signal, onProgress: (f) => onProgress(from + (to - from) * Math.min(1, f)) })
    let depthProvider = providers.depth
    // GPU gone: stubs in seconds beat a timeout after five minutes
    const noGpu = (e: unknown) => {
      if (!(e instanceof NoGpuError)) throw e
      console.warn(`[worker] ${job.id}: ${e.message} — fallback path (circle + dome)`)
    }
    let mask = await providers.segmentation.segment(step(0.1, segEnd)).catch(async (e) => {
      noGpu(e)
      depthProvider = new InflateDepth()
      return new BoxSegmentation().segment(clip)
    })
    // No person found (angle, light, not a person): an empty message is worse than the stub circle with a dome
    if (mask.coverage !== undefined && mask.coverage < MIN_PERSON_COVERAGE) {
      console.warn(`[worker] ${job.id}: no person in frame (share ${mask.coverage.toFixed(3)}), fallback circle`)
      mask = await new BoxSegmentation().segment(clip)
      depthProvider = new InflateDepth()
    } else if ((job.subject === 'head' || job.subject === 'torso') && providers.segmentation.name === 'rvm') {
      // head only / waist up: cut the person mask at the neck. If that fails, keep the whole person rather than nothing
      const whole = mask
      mask = await regionMask({ ...clip, signal: opts.signal }, whole, job.subject).then((r) => {
        if (r.by === 'none') console.warn(`[worker] ${job.id}: neither face nor neck (close-up?) — whole mask`)
        return r
      }).catch((e) => { console.warn(`[worker] ${job.id}: "${job.subject}" cutout failed: ${(e as Error).message}`); return whole })
    }
    onProgress(segEnd)
    const depth: DepthResult = vol
      ? await depthProvider.estimate(step(segEnd, depthEnd), mask).catch((e) => { noGpu(e); return new InflateDepth().estimate(clip, mask) })
      : await new FlatDepth().estimate(clip)
    onProgress(depthEnd)
    // 4. Temporal smoothing: nothing to smooth for stubs (constants). Stage S5.

    // 5. Atlas: COLOR | ALPHA | DEPTH, audio inside the same file
    const atlasTmp = join(work, 'atlas.mp4')
    await run('ffmpeg', ['-i', normalized, ...maskInput(mask), ...maskInput(depth.depth), ...STRIP,
      '-filter_complex', `[1:v]format=gray,scale=${TILE_WIDTH}:${TILE_HEIGHT}[a];[2:v]format=gray,scale=${TILE_WIDTH}:${TILE_HEIGHT}[d];[0:v][a][d]hstack=inputs=3:shortest=1,format=yuv420p[v]`,
      '-map', '[v]', '-map', '0:a', '-t', String(clip.duration), ...atlasVideo(q.atlasKbps), ...ATLAS_AUDIO, '-movflags', '+faststart', atlasTmp],
    { ...opts, onProgress: (t) => onProgress(depthEnd + (0.98 - depthEnd) * Math.min(1, t / clip.duration)) })

    // 6. Manifest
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
