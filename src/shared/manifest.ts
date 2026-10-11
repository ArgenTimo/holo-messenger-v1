// Bundle format — docs/03-bundle-format.md. Do not deviate.
import { isEffectId, validateEffectParams, type Effect } from './effects'

export const MANIFEST_VERSION = 1
export const TILE_WIDTH = 512
export const TILE_HEIGHT = 910 // 512 × 16/9, even — fits yuv420p
export const ATLAS_FPS = 30
export const ATLAS_LAYOUT = 'color|alpha|depth'

// BoxSegmentation stub mask, in tile fractions. It is a circle inscribed in the frame width: exactly what
// the person saw in the round frame while recording. The tile is 9:16, so ry as a fraction of height is smaller than rx.
// The sender's preview applies the same circle so that the preview and the view match on the stub.
const BOX_R = 0.49
export const BOX_OVAL = { cx: 0.5, cy: 0.5, rx: BOX_R, ry: (BOX_R * TILE_WIDTH) / TILE_HEIGHT }

export type Mode = 'flat' | 'volumetric'

/** Flat message shape (added 2026-10-09). silhouette — the person mask from the atlas, the rest — shader */
export const SHAPES = ['silhouette', 'circle', 'square', 'heart', 'star', 'hexagon', 'diamond'] as const
export type Shape = (typeof SHAPES)[number]
export const SHAPE_INDEX: Record<Shape, number> = { silhouette: 0, circle: 1, square: 2, heart: 3, star: 4, hexagon: 5, diamond: 6 }
/** Video inside the shape: offset (frame fractions) and zoom — to fit the face. Added 2026-10-09 */
export interface ShapeView { x: number; y: number; zoom: number }
export const SHAPE_VIEW_RANGE = { offset: [-0.5, 0.5] as const, zoom: [1, 3] as const }
export const DEFAULT_SHAPE_VIEW: ShapeView = { x: 0, y: 0, zoom: 1 }
export const isShape = (v: unknown): v is Shape => typeof v === 'string' && (SHAPES as readonly string[]).includes(v)
export type Lifetime = 'once' | 'days_7' | 'days_30'

export interface Manifest {
  version: number
  id: string
  mode: Mode
  duration_ms: number
  atlas: { url: string; tile_width: number; tile_height: number; layout: string; fps: number }
  // lift_m — lift above the projector, m (optional, 0). Added 2026-10-09: set by the sender, adjustable by the recipient
  geometry: { grid_w: number; grid_h: number; near_m: number; far_m: number; world_height_m: number; depth_scale: number; lift_m?: number }
  effect: Effect
  projector: { style: 'coin'; radius_m: number; spin_rpm: number; cone_opacity: number }
  audio: { ref_distance_m: number; rolloff: number; max_distance_m: number }
  playback: { loop: boolean; autostart: boolean }
  /** optional, silhouette by default; flat mode only */
  shape?: Shape
  /** optional: video offset and scale inside the shape */
  shape_view?: ShapeView
  /** sender name, if given (2026-10-09): the splash says "Hologram from …". Optional field */
  sender_name?: string
  /** one-time (2026-10-10): the splash warns it disappears an hour after viewing. Optional field */
  once?: boolean
}

export const DEFAULT_GEOMETRY = { grid_w: 128, grid_h: 228, depth_scale: 0.35 }
export const DEFAULT_PROJECTOR: Manifest['projector'] = { style: 'coin', radius_m: 0.06, spin_rpm: 1.5, cone_opacity: 0.18 }
export const DEFAULT_AUDIO: Manifest['audio'] = { ref_distance_m: 0.5, rolloff: 1.4, max_distance_m: 6.0 }
export const HEIGHT_RANGE: [number, number] = [0.25, 0.8]
export const LIFT_RANGE: [number, number] = [0, 0.5]
/** "How 3D": a multiplier of the relief, chosen by the sender and applied when the hologram is served (not baked in) */
export const DEPTH_AMOUNT_RANGE: [number, number] = [0.2, 2.5]
export const DEFAULT_DEPTH_AMOUNT = 1
/** the relief never exceeds this, m (a stretched figure looks broken from the side) */
export const DEPTH_SCALE_MAX = 1
export const DEFAULT_HEIGHT_M = 0.42

export class FutureVersionError extends Error {
  constructor(public readonly version: unknown) {
    super(`message from a future version (${String(version)})`)
  }
}

const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v)

/**
 * Structural manifest check. Shared by the worker, the bundle validator and the client.
 * A version above the known one is a separate error: the client says "message from a future version" (A4).
 */
export function parseManifest(raw: unknown): Manifest {
  if (!raw || typeof raw !== 'object') throw new Error('manifest: not an object')
  const m = raw as Record<string, any>
  if (num(m.version) && m.version > MANIFEST_VERSION) throw new FutureVersionError(m.version)
  const errors: string[] = []
  if (m.version !== MANIFEST_VERSION) errors.push('version')
  if (typeof m.id !== 'string') errors.push('id')
  if (m.mode !== 'flat' && m.mode !== 'volumetric') errors.push('mode')
  if (!num(m.duration_ms) || m.duration_ms <= 0) errors.push('duration_ms')
  const a = m.atlas ?? {}
  if (typeof a.url !== 'string' || !num(a.tile_width) || !num(a.tile_height) || a.layout !== ATLAS_LAYOUT || !num(a.fps)) errors.push('atlas')
  const g = m.geometry ?? {}
  if (!['grid_w', 'grid_h', 'near_m', 'far_m', 'world_height_m', 'depth_scale'].every((k) => num(g[k]))) errors.push('geometry')
  else if (!(g.near_m > 0 && g.far_m > 0 && g.near_m < g.far_m)) errors.push('geometry.near_m/far_m') // B4
  if (g.lift_m !== undefined && !(num(g.lift_m) && g.lift_m >= LIFT_RANGE[0] && g.lift_m <= LIFT_RANGE[1])) errors.push('geometry.lift_m')
  const e = m.effect ?? {}
  if (!isEffectId(e.id) || validateEffectParams(e.params).length) errors.push('effect')
  const p = m.projector ?? {}
  if (p.style !== 'coin' || !num(p.radius_m) || !num(p.spin_rpm) || !num(p.cone_opacity)) errors.push('projector')
  const au = m.audio ?? {}
  if (!num(au.ref_distance_m) || !num(au.rolloff) || !num(au.max_distance_m)) errors.push('audio')
  const pb = m.playback ?? {}
  if (typeof pb.loop !== 'boolean' || typeof pb.autostart !== 'boolean') errors.push('playback')
  if (m.shape !== undefined && !isShape(m.shape)) errors.push('shape')
  const sv = m.shape_view
  if (sv !== undefined && !(sv && num(sv.x) && num(sv.y) && num(sv.zoom) && Math.abs(sv.x) <= 0.5 && Math.abs(sv.y) <= 0.5 && sv.zoom >= 1 && sv.zoom <= 3)) errors.push('shape_view')
  if (m.sender_name !== undefined && !(typeof m.sender_name === 'string' && m.sender_name.length <= 40)) errors.push('sender_name')
  if (m.once !== undefined && typeof m.once !== 'boolean') errors.push('once')
  if (errors.length) throw new Error(`manifest: invalid fields ${errors.join(', ')}`)
  return m as Manifest
}
