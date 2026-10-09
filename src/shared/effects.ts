// Эффект — идентификатор плюс набор чисел (docs/07-effects.md).
// Весь код эффекта живёт в одном шейдере (src/shared/hologram-shader.ts), здесь только данные.

export type EffectId = 'hologram_classic' | 'hologram_warm' | 'demon' | 'ghost' | 'vhs' | 'clean'

export interface EffectParams {
  tint: [number, number, number]
  opacity: number
  scanline_density: number
  scanline_speed: number
  scanline_strength: number
  flicker: number
  glitch_rate: number
  rim: number
  audio_artifact: number
  chroma_shift: number
  noise: number
  sparks: number
}

export interface Effect {
  id: EffectId
  params: EffectParams
}

type Range = [number, number]
export const PARAM_RANGES: Record<Exclude<keyof EffectParams, 'tint'>, Range> = {
  opacity: [0, 1],
  scanline_density: [0, 400],
  scanline_speed: [-5, 5],
  scanline_strength: [0, 1],
  flicker: [0, 1],
  glitch_rate: [0, 1],
  rim: [0, 2],
  audio_artifact: [0, 1],
  chroma_shift: [0, 0.05],
  noise: [0, 1],
  sparks: [0, 1],
}

// Численный индекс для ветвления в шейдере. Порядок менять нельзя — он не пишется в бандл,
// но совпадение превью и просмотра держится на том, что оба берут его отсюда.
export const EFFECT_INDEX: Record<EffectId, number> = {
  hologram_classic: 0, hologram_warm: 1, demon: 2, ghost: 3, vhs: 4, clean: 5,
}

export const EFFECT_LABELS: Record<EffectId, string> = {
  hologram_classic: 'Голограмма',
  hologram_warm: 'Тёплая',
  demon: 'Демон',
  ghost: 'Призрак',
  vhs: 'VHS',
  clean: 'Чистый',
}

export const PRESETS: Record<EffectId, EffectParams> = {
  hologram_classic: {
    tint: [0.35, 0.78, 1.0], opacity: 0.82, scanline_density: 140, scanline_speed: 0.6, scanline_strength: 0.35,
    flicker: 0.12, glitch_rate: 0.04, rim: 0.8, audio_artifact: 0.15, chroma_shift: 0.0, noise: 0.05, sparks: 0,
  },
  hologram_warm: {
    tint: [1.0, 0.72, 0.38], opacity: 0.85, scanline_density: 110, scanline_speed: 0.35, scanline_strength: 0.25,
    flicker: 0.06, glitch_rate: 0.01, rim: 0.7, audio_artifact: 0.06, chroma_shift: 0.0, noise: 0.03, sparks: 0,
  },
  demon: {
    tint: [1.0, 0.36, 0.12], opacity: 0.9, scanline_density: 60, scanline_speed: 1.6, scanline_strength: 0.2,
    flicker: 0.25, glitch_rate: 0.12, rim: 1.6, audio_artifact: 0.4, chroma_shift: 0.004, noise: 0.15, sparks: 0.8,
  },
  ghost: {
    tint: [0.86, 0.9, 0.95], opacity: 0.45, scanline_density: 80, scanline_speed: 0.2, scanline_strength: 0.15,
    flicker: 0.55, glitch_rate: 0.02, rim: 1.1, audio_artifact: 0.2, chroma_shift: 0.0, noise: 0.1, sparks: 0,
  },
  vhs: {
    tint: [1.0, 0.95, 0.9], opacity: 0.92, scanline_density: 220, scanline_speed: 0.1, scanline_strength: 0.3,
    flicker: 0.1, glitch_rate: 0.25, rim: 0.2, audio_artifact: 0.35, chroma_shift: 0.012, noise: 0.35, sparks: 0,
  },
  clean: {
    tint: [1.0, 1.0, 1.0], opacity: 0.97, scanline_density: 160, scanline_speed: 0.3, scanline_strength: 0.08,
    flicker: 0.0, glitch_rate: 0.0, rim: 0.5, audio_artifact: 0.0, chroma_shift: 0.0, noise: 0.0, sparks: 0,
  },
}

export const EFFECT_IDS = Object.keys(PRESETS) as EffectId[]
export const DEFAULT_EFFECT: EffectId = 'hologram_classic'

export function isEffectId(v: unknown): v is EffectId {
  return typeof v === 'string' && (EFFECT_IDS as string[]).includes(v)
}

/** Только известные ключи, числа в диапазонах (docs/08-api.md). Возвращает список ошибок. */
export function validateEffectParams(p: unknown): string[] {
  const errors: string[] = []
  if (!p || typeof p !== 'object' || Array.isArray(p)) return ['effect: ожидается объект']
  const o = p as Record<string, unknown>
  for (const k of Object.keys(o)) {
    if (k !== 'tint' && !(k in PARAM_RANGES)) errors.push(`effect.${k}: неизвестный параметр`)
  }
  const tint = o.tint
  if (!Array.isArray(tint) || tint.length !== 3 || tint.some((c) => typeof c !== 'number' || !Number.isFinite(c) || c < 0 || c > 1)) {
    errors.push('effect.tint: три числа 0..1')
  }
  for (const [k, [lo, hi]] of Object.entries(PARAM_RANGES)) {
    const v = o[k]
    if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) errors.push(`effect.${k}: число ${lo}..${hi}`)
  }
  return errors
}

// ---- Студия: три ползунка поверх пресета (docs/07-effects.md, «три ползунка, не больше») ----

export interface StudioKnobs {
  intensity: number // 0..1, 0.5 — как в пресете
  interference: number // 0..1, 0.5 — как в пресете
  hue: number // -0.5..0.5, сдвиг оттенка тонировки, 0 — как в пресете
}

export const NEUTRAL_KNOBS: StudioKnobs = { intensity: 0.5, interference: 0.5, hue: 0 }

const clamp = (v: number, [lo, hi]: Range) => Math.min(hi, Math.max(lo, v))

function rotateHue([r, g, b]: [number, number, number], turn: number): [number, number, number] {
  // поворот вокруг серой оси, сохраняет яркость приблизительно
  const a = turn * Math.PI * 2
  const c = Math.cos(a), s = Math.sin(a), k = 1 / 3, sq = Math.sqrt(k)
  const m = (x: number, y: number, z: number) => [
    x * (c + (1 - c) * k) + y * (k * (1 - c) - sq * s) + z * (k * (1 - c) + sq * s),
    x * (k * (1 - c) + sq * s) + y * (c + k * (1 - c)) + z * (k * (1 - c) - sq * s),
    x * (k * (1 - c) - sq * s) + y * (k * (1 - c) + sq * s) + z * (c + k * (1 - c)),
  ]
  const out = m(r, g, b).map((v) => Math.min(1, Math.max(0, v)))
  return [out[0], out[1], out[2]]
}

/** Пресет + три ползунка → полный набор чисел, который уходит в манифест. */
export function applyKnobs(id: EffectId, knobs: StudioKnobs): EffectParams {
  const p = { ...PRESETS[id], tint: [...PRESETS[id].tint] as [number, number, number] }
  const i = knobs.intensity * 2 // 0..2, 1 — пресет
  const n = knobs.interference * 2
  p.opacity = clamp(p.opacity * (0.6 + 0.4 * i), PARAM_RANGES.opacity)
  p.rim = clamp(p.rim * i, PARAM_RANGES.rim)
  p.scanline_strength = clamp(p.scanline_strength * i, PARAM_RANGES.scanline_strength)
  p.flicker = clamp(p.flicker * n, PARAM_RANGES.flicker)
  p.glitch_rate = clamp(p.glitch_rate * n, PARAM_RANGES.glitch_rate)
  p.noise = clamp(p.noise * n, PARAM_RANGES.noise)
  p.audio_artifact = clamp(p.audio_artifact * n, PARAM_RANGES.audio_artifact)
  p.chroma_shift = clamp(p.chroma_shift * n, PARAM_RANGES.chroma_shift)
  if (knobs.hue !== 0) p.tint = rotateHue(p.tint, knobs.hue)
  return p
}
