// Формат бандла — docs/03-bundle-format.md. Отступать нельзя.
import { isEffectId, validateEffectParams, type Effect } from './effects'

export const MANIFEST_VERSION = 1
export const TILE_WIDTH = 512
export const TILE_HEIGHT = 910 // 512 × 16/9, чётное — годится для yuv420p
export const ATLAS_FPS = 30
export const ATLAS_LAYOUT = 'color|alpha|depth'

// Овал заглушки BoxSegmentation, в долях тайла. Тот же овал превью применяет у отправителя,
// чтобы на заглушке превью и просмотр совпадали (docs/04-capture.md, «превью эффекта»).
export const BOX_OVAL = { cx: 0.5, cy: 0.5, rx: 0.45, ry: 0.46 }

export type Mode = 'flat' | 'volumetric'
export type Lifetime = 'once' | 'days_7' | 'days_30'

export interface Manifest {
  version: number
  id: string
  mode: Mode
  duration_ms: number
  atlas: { url: string; tile_width: number; tile_height: number; layout: string; fps: number }
  geometry: { grid_w: number; grid_h: number; near_m: number; far_m: number; world_height_m: number; depth_scale: number }
  effect: Effect
  projector: { style: 'coin'; radius_m: number; spin_rpm: number; cone_opacity: number }
  audio: { ref_distance_m: number; rolloff: number; max_distance_m: number }
  playback: { loop: boolean; autostart: boolean }
}

export const DEFAULT_GEOMETRY = { grid_w: 128, grid_h: 228, depth_scale: 0.35 }
export const DEFAULT_PROJECTOR: Manifest['projector'] = { style: 'coin', radius_m: 0.06, spin_rpm: 1.5, cone_opacity: 0.18 }
export const DEFAULT_AUDIO: Manifest['audio'] = { ref_distance_m: 0.5, rolloff: 1.4, max_distance_m: 6.0 }
export const HEIGHT_RANGE: [number, number] = [0.25, 0.8]
export const DEFAULT_HEIGHT_M = 0.42

export class FutureVersionError extends Error {
  constructor(public readonly version: unknown) {
    super(`сообщение из будущей версии (${String(version)})`)
  }
}

const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v)

/**
 * Структурная проверка манифеста. Общая для воркера, валидатора бандла и клиента.
 * Версия выше известной — отдельная ошибка: клиент говорит «сообщение из будущей версии» (A4).
 */
export function parseManifest(raw: unknown): Manifest {
  if (!raw || typeof raw !== 'object') throw new Error('манифест: не объект')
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
  const e = m.effect ?? {}
  if (!isEffectId(e.id) || validateEffectParams(e.params).length) errors.push('effect')
  const p = m.projector ?? {}
  if (p.style !== 'coin' || !num(p.radius_m) || !num(p.spin_rpm) || !num(p.cone_opacity)) errors.push('projector')
  const au = m.audio ?? {}
  if (!num(au.ref_distance_m) || !num(au.rolloff) || !num(au.max_distance_m)) errors.push('audio')
  const pb = m.playback ?? {}
  if (typeof pb.loop !== 'boolean' || typeof pb.autostart !== 'boolean') errors.push('playback')
  if (errors.length) throw new Error(`манифест: неверные поля ${errors.join(', ')}`)
  return m as Manifest
}
