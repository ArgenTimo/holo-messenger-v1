// Volume quality (experiment, 2026-10-09): a bigger depth model, more keyframes, a denser grid.
// Computed on the server owner's GPU; "standard" is how it was before the choice existed.
export const QUALITIES = ['standard', 'high', 'max', 'ultra'] as const
export type Quality = (typeof QUALITIES)[number]

export interface QualitySpec {
  /** approximate processing time, min (the label is in the dictionaries: quality.minutes) */
  minutes: number
  /** Sapiens-depth weights file in models/weights */
  weights: string
  /** model seconds per frame (fp16, 1024×768) on an RTX 3070 Laptop — measured 2026-10-09; the keyframe step is chosen from it */
  frameS: number
  /** depth model budget: seconds per second of clip */
  budgetPerSec: number
  /** message grid in volumetric mode */
  grid: [number, number]
  /** timeout for the whole pipeline */
  timeoutMs: number
  /** atlas bitrate, kbit/s (docs/03: 2500); higher means less compression noise in the depth tile */
  atlasKbps: number
  /** "Ultra": every frame, a person-fitted box, averaging with the mirrored frame, two-sided smoothing (holo_models.py) */
  ultra?: boolean
  /** the promise on the button, "up to N min" (the timeout has headroom above it) */
  upToMinutes?: number
}

export const QUALITY: Record<Quality, QualitySpec> = {
  standard: { minutes: 1, weights: 'sapiens_0.3b_render_people_epoch_100_torchscript.pt2', frameS: 0.32, budgetPerSec: 2.5, grid: [128, 228], timeoutMs: 300_000, atlasKbps: 2500 },
  high: { minutes: 1.5, weights: 'sapiens_0.6b_render_people_epoch_70_torchscript.pt2', frameS: 0.47, budgetPerSec: 6, grid: [192, 341], timeoutMs: 600_000, atlasKbps: 2500 },
  max: { minutes: 2, weights: 'sapiens_1b_render_people_epoch_88_torchscript.pt2', frameS: 0.69, budgetPerSec: 10, grid: [256, 455], timeoutMs: 900_000, atlasKbps: 2500 },
  // Experiment (2026-10-10): noticeably more accurate than "Max" at the cost of time — up to 30 minutes for a 30-second clip.
  // frameS — two model passes (frame and mirror) of 0.69 s each plus headroom; no budget needed — every frame is computed.
  ultra: { minutes: 15, weights: 'sapiens_1b_render_people_epoch_88_torchscript.pt2', frameS: 1.5, budgetPerSec: 0, grid: [384, 683], timeoutMs: 35 * 60_000, atlasKbps: 8000, ultra: true, upToMinutes: 30 },
}

export const isQuality = (v: unknown): v is Quality => typeof v === 'string' && (QUALITIES as readonly string[]).includes(v)
