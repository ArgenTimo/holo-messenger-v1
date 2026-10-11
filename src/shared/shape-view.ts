// Fitting the video inside a shape: the offset is limited so the shape never covers the empty space past the frame edge.
import { DEFAULT_SHAPE_VIEW, SHAPE_VIEW_RANGE, TILE_HEIGHT, TILE_WIDTH, type Shape, type ShapeView } from './manifest'

/** Shape half-sizes as fractions of the frame width (x) and also of the width (y) — as in shapes-glsl.ts */
const EXTENTS: Record<Exclude<Shape, 'silhouette'>, [number, number]> = {
  circle: [0.48, 0.48],
  square: [0.46, 0.46],
  heart: [0.48, 0.44],
  star: [0.48, 0.5],
  hexagon: [0.42, 0.485],
  diamond: [0.48, 0.72],
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

/**
 * The shader samples the video as: uv_video = (uv − 0.5) / zoom + 0.5 − (x, y).
 * To keep the shape frame's corners inside the frame: |offset| ≤ 0.5 − half-size / zoom (per axis, in uv).
 */
export function clampShapeView(shape: Shape, v: ShapeView): ShapeView {
  const zoom = clamp(v.zoom, ...SHAPE_VIEW_RANGE.zoom)
  if (shape === 'silhouette') return { ...DEFAULT_SHAPE_VIEW }
  const [ex, ey] = EXTENTS[shape]
  const bx = ex, by = ey * (TILE_WIDTH / TILE_HEIGHT) // y half-size in frame uv (the frame is taller than wide)
  const lx = Math.max(0, 0.5 - bx / zoom), ly = Math.max(0, 0.5 - by / zoom)
  return { x: clamp(v.x, -lx, lx), y: clamp(v.y, -ly, ly), zoom }
}
