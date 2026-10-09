// Подгонка видео внутри формы: сдвиг ограничен так, чтобы форма не захватывала пустоту за краем кадра.
import { DEFAULT_SHAPE_VIEW, SHAPE_VIEW_RANGE, TILE_HEIGHT, TILE_WIDTH, type Shape, type ShapeView } from './manifest'

/** Полуразмеры формы в долях ширины кадра (x) и ширины же (y) — как в shapes-glsl.ts */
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
 * Видео в шейдере берётся так: uv_видео = (uv − 0,5) / zoom + 0,5 − (x, y).
 * Чтобы углы рамки формы оставались внутри кадра: |сдвиг| ≤ 0,5 − полуразмер / zoom (по каждой оси, в uv).
 */
export function clampShapeView(shape: Shape, v: ShapeView): ShapeView {
  const zoom = clamp(v.zoom, ...SHAPE_VIEW_RANGE.zoom)
  if (shape === 'silhouette') return { ...DEFAULT_SHAPE_VIEW }
  const [ex, ey] = EXTENTS[shape]
  const bx = ex, by = ey * (TILE_WIDTH / TILE_HEIGHT) // y-полуразмер в uv кадра (кадр выше, чем шире)
  const lx = Math.max(0, 0.5 - bx / zoom), ly = Math.max(0, 0.5 - by / zoom)
  return { x: clamp(v.x, -lx, lx), y: clamp(v.y, -ly, ly), zoom }
}
