// Pipeline steps 2 and 3 are the only ones that depend on models (docs/05-processing.md).
// Both sit behind an interface; at night only the box/flat stubs were available.
//
// Deviation from the docs/05 signature (frames → Mask[]): a provider works with files, not with
// frames in memory. 15 s × 30 frames × 512×910 in JS arrays is a needless copy, and the real
// models run as an external process anyway, which prefers a file path. See the journal.

/** Source of a grayscale mask the size of a tile: per-frame video or one image for the whole clip. */
export type MaskSource = { kind: 'video' | 'still'; path: string; /** share of the frame under the silhouette (if the provider knows) */ coverage?: number }

export interface ClipInfo {
  path: string // normalized clip: 30 fps, TILE_WIDTH × TILE_HEIGHT
  width: number
  height: number
  duration: number
  workDir: string
  /** Completed fraction of the step 0..1, for the progress the sender sees */
  onProgress?: (fraction: number) => void
  signal?: AbortSignal
}

export type Framing = 'head' | 'torso' | 'full'

export interface DepthResult {
  depth: MaskSource
  near_m: number
  far_m: number
  /** Relief in scene meters over the whole [0..1] range. Depends on framing: a close-up head gets more relief */
  depth_scale?: number
  framing?: Framing
}

export interface SegmentationProvider {
  readonly name: string
  segment(clip: ClipInfo): Promise<MaskSource>
}

export interface DepthProvider {
  readonly name: string
  /** mask: the segmentation result for the same clip; depth models may ignore it. */
  estimate(clip: ClipInfo, mask?: MaskSource): Promise<DepthResult>
}
