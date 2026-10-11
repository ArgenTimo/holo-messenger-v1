// An effect is an id plus a set of numbers (docs/07-effects.md).
// All effect code lives in one shader (client/scene/hologram-material.ts); this file holds only data.
// 2026-10-09: ready-made effects ported from the holo-effects studio (holo-viewer-webxr/core/fx/presets.js) —
// smolder, burn, ash, ice, electric, gold, digital, holo rain; their layers became shader parameters.

export type EffectId =
  | 'hologram_classic' | 'hologram_warm' | 'demon' | 'ghost' | 'vhs' | 'clean'
  | 'smolder' | 'burn' | 'ash' | 'ice' | 'electric' | 'gold' | 'digital' | 'holo_rain'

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
  // ---- optional (2026-10-09): absent in old messages, meaning 0 ----
  /** second color: dissolve edge, cracks, frost */
  tint2?: [number, number, number]
  /** charring: share of the surface under a crust with smoldering cracks */
  char?: number
  char_glow?: number
  crack_scale?: number
  /** heat from the bottom of the figure */
  heat?: number
  heat_height?: number
  /** dissolve with a glowing edge (noise) */
  dissolve?: number
  frost?: number
  metal?: number
  /** pixelation: share and block size, px */
  pixel?: number
  pixel_px?: number
  /** holo rain: falling glowing streaks */
  rain?: number
  /** wobble (ghost) */
  wobble?: number
  /** lightning from the projector to the edges (electric) */
  arcs?: number
  /** particles: look (PARTICLE_LOOKS) and density 0..1, two layers */
  p1_look?: number
  p1_rate?: number
  p2_look?: number
  p2_rate?: number
  /** voice: pitch shift in semitones (−12..12) and space (reverb 0..1). Voice strength is audio_artifact */
  voice_pitch?: number
  voice_space?: number
}

/** Particle looks — as in the holo-effects studio (particles.look) */
export const PARTICLE_LOOKS = ['none', 'embers', 'smoke', 'snow', 'sparks', 'dust', 'pixels', 'ash', 'flame'] as const
export type ParticleLook = (typeof PARTICLE_LOOKS)[number]

/** How the message appears and what it stands on: each effect has its own stage */
export type Stage = 'coin' | 'pentagram' | 'mist' | 'frost' | 'tesla' | 'pedestal' | 'grid'

export interface Effect {
  id: EffectId
  params: EffectParams
}

type Range = [number, number]
type RequiredKey = 'opacity' | 'scanline_density' | 'scanline_speed' | 'scanline_strength' | 'flicker' | 'glitch_rate' | 'rim' | 'audio_artifact' | 'chroma_shift' | 'noise' | 'sparks'
export const PARAM_RANGES: Record<RequiredKey, Range> = {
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

type OptionalKey = Exclude<keyof EffectParams, RequiredKey | 'tint'>
/** Optional parameters: absent in a message means 0 (except for the stated defaults) */
export const OPTIONAL_RANGES: Record<Exclude<OptionalKey, 'tint2'>, Range> = {
  char: [0, 1], char_glow: [0, 4], crack_scale: [0, 40],
  heat: [0, 1.5], heat_height: [0, 1],
  dissolve: [0, 1], frost: [0, 1], metal: [0, 1],
  pixel: [0, 1], pixel_px: [0, 40],
  rain: [0, 1], wobble: [0, 1], arcs: [0, 1],
  p1_look: [0, PARTICLE_LOOKS.length - 1], p1_rate: [0, 1],
  p2_look: [0, PARTICLE_LOOKS.length - 1], p2_rate: [0, 1],
  voice_pitch: [-12, 12], voice_space: [0, 1],
}

/** Parameter value, allowing for old messages: absent — 0 */
export function effectParam(p: EffectParams, k: Exclude<OptionalKey, 'tint2'> | keyof typeof PARAM_RANGES): number {
  return (p as unknown as Record<string, number | undefined>)[k] ?? 0
}

// Numeric index for branching in the shader. Do not change the order — it is not written to the bundle,
// but the preview matching the view relies on both taking it from here.
export const EFFECT_INDEX: Record<EffectId, number> = {
  hologram_classic: 0, hologram_warm: 1, demon: 2, ghost: 3, vhs: 4, clean: 5,
  smolder: 6, burn: 7, ash: 8, ice: 9, electric: 10, gold: 11, digital: 12, holo_rain: 13,
}

export const EFFECT_STAGE: Record<EffectId, Stage> = {
  hologram_classic: 'coin', hologram_warm: 'coin', holo_rain: 'coin', clean: 'coin',
  demon: 'pentagram', burn: 'pentagram', smolder: 'pentagram',
  ghost: 'mist', ash: 'mist',
  ice: 'frost', electric: 'tesla', gold: 'pedestal',
  digital: 'grid', vhs: 'grid',
}

// Effect and slider names live in the UI dictionaries (src/client/i18n/locales: effect.<id>, knob.<id>.<key>)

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
    heat: 0.6, heat_height: 0.3, p1_look: 1, p1_rate: 0.7, tint2: [1.0, 0.75, 0.2],
  },
  ghost: {
    tint: [0.86, 0.9, 0.95], opacity: 0.45, scanline_density: 80, scanline_speed: 0.2, scanline_strength: 0.15,
    flicker: 0.55, glitch_rate: 0.02, rim: 1.1, audio_artifact: 0.2, chroma_shift: 0.0, noise: 0.1, sparks: 0,
    wobble: 0.5, p1_look: 5, p1_rate: 0.35,
  },
  vhs: {
    tint: [1.0, 0.95, 0.9], opacity: 0.92, scanline_density: 220, scanline_speed: 0.1, scanline_strength: 0.3,
    flicker: 0.1, glitch_rate: 0.25, rim: 0.2, audio_artifact: 0.35, chroma_shift: 0.012, noise: 0.35, sparks: 0,
  },
  clean: {
    tint: [1.0, 1.0, 1.0], opacity: 0.97, scanline_density: 160, scanline_speed: 0.3, scanline_strength: 0.08,
    flicker: 0.0, glitch_rate: 0.0, rim: 0.5, audio_artifact: 0.0, chroma_shift: 0.0, noise: 0.0, sparks: 0,
  },
  // ---- from the holo-effects studio (core/fx/presets.js) ----
  smolder: { // "Smolder": crust with smoldering cracks, heat from below, embers and smoke
    tint: [1.0, 0.92, 0.86], opacity: 0.96, scanline_density: 0, scanline_speed: 0, scanline_strength: 0,
    flicker: 0.08, glitch_rate: 0, rim: 0.5, audio_artifact: 0.3, chroma_shift: 0, noise: 0.04, sparks: 0,
    tint2: [1.0, 0.35, 0.08], char: 0.55, char_glow: 2.6, crack_scale: 14, heat: 0.8, heat_height: 0.18,
    p1_look: 1, p1_rate: 0.6, p2_look: 2, p2_rate: 0.3,
  },
  burn: { // "Burn": charring, glowing dissolve edge, flames and embers
    tint: [1.0, 0.85, 0.7], opacity: 0.95, scanline_density: 0, scanline_speed: 0, scanline_strength: 0,
    flicker: 0.15, glitch_rate: 0, rim: 0.9, audio_artifact: 0.45, chroma_shift: 0, noise: 0.05, sparks: 0,
    tint2: [1.0, 0.45, 0.05], char: 0.4, char_glow: 3, crack_scale: 10, heat: 1.1, heat_height: 0.35, dissolve: 0.45,
    p1_look: 8, p1_rate: 0.8, p2_look: 1, p2_rate: 0.6,
  },
  ash: { // "Ash": noise dissolve with a white-gray edge, ash flakes
    tint: [0.82, 0.82, 0.84], opacity: 0.9, scanline_density: 0, scanline_speed: 0, scanline_strength: 0,
    flicker: 0.05, glitch_rate: 0, rim: 0.6, audio_artifact: 0.25, chroma_shift: 0, noise: 0.08, sparks: 0,
    tint2: [1.0, 1.0, 1.0], dissolve: 0.6, p1_look: 7, p1_rate: 0.7,
  },
  ice: { // "Ice": frost, cold outline, snow
    tint: [0.78, 0.9, 1.0], opacity: 0.92, scanline_density: 0, scanline_speed: 0, scanline_strength: 0,
    flicker: 0.03, glitch_rate: 0, rim: 1.1, audio_artifact: 0.3, chroma_shift: 0, noise: 0.03, sparks: 0,
    tint2: [0.9, 0.97, 1.0], frost: 0.7, p1_look: 3, p1_rate: 0.6,
  },
  electric: { // "Electric": pulsing outline, lightning, jitter, sparks
    tint: [0.62, 0.78, 1.0], opacity: 0.9, scanline_density: 0, scanline_speed: 0, scanline_strength: 0,
    flicker: 0.3, glitch_rate: 0.18, rim: 1.5, audio_artifact: 0.45, chroma_shift: 0.003, noise: 0.06, sparks: 0,
    tint2: [0.85, 0.92, 1.0], arcs: 0.8, p1_look: 4, p1_rate: 0.6,
  },
  gold: { // "Gold": metal with highlights, gold dust
    tint: [1.0, 0.81, 0.35], opacity: 0.97, scanline_density: 0, scanline_speed: 0, scanline_strength: 0,
    flicker: 0, glitch_rate: 0, rim: 0.8, audio_artifact: 0.2, chroma_shift: 0, noise: 0, sparks: 0,
    tint2: [1.0, 0.95, 0.69], metal: 0.7, p1_look: 5, p1_rate: 0.4,
  },
  digital: { // "Digital": green scanlines, pixelation, falling pixels
    tint: [0.24, 1.0, 0.48], opacity: 0.9, scanline_density: 120, scanline_speed: 0.15, scanline_strength: 0.6,
    flicker: 0.05, glitch_rate: 0.08, rim: 0.6, audio_artifact: 0.35, chroma_shift: 0, noise: 0.05, sparks: 0,
    tint2: [0.72, 1.0, 0.24], pixel: 0.5, pixel_px: 6, p1_look: 6, p1_rate: 0.7,
  },
  holo_rain: { // "Holo rain": a hologram with glowing streaks running down it
    tint: [0.3, 0.88, 1.0], opacity: 0.85, scanline_density: 150, scanline_speed: 0.5, scanline_strength: 0.3,
    flicker: 0.1, glitch_rate: 0.03, rim: 0.9, audio_artifact: 0.15, chroma_shift: 0, noise: 0.04, sparks: 0,
    tint2: [0.8, 0.4, 1.0], rain: 0.8,
  },
}

export const EFFECT_IDS = Object.keys(PRESETS) as EffectId[]
export const DEFAULT_EFFECT: EffectId = 'hologram_classic'

export function isEffectId(v: unknown): v is EffectId {
  return typeof v === 'string' && (EFFECT_IDS as string[]).includes(v)
}

/** Only known keys, numbers within ranges (docs/08-api.md). Returns a list of errors. */
export function validateEffectParams(p: unknown): string[] {
  const errors: string[] = []
  if (!p || typeof p !== 'object' || Array.isArray(p)) return ['effect: an object is expected']
  const o = p as Record<string, unknown>
  for (const k of Object.keys(o)) {
    if (k !== 'tint' && k !== 'tint2' && !(k in PARAM_RANGES) && !(k in OPTIONAL_RANGES)) errors.push(`effect.${k}: unknown parameter`)
  }
  const rgb = (c: unknown) => Array.isArray(c) && c.length === 3 && c.every((x) => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 1)
  if (!rgb(o.tint)) errors.push('effect.tint: three numbers 0..1')
  if (o.tint2 !== undefined && !rgb(o.tint2)) errors.push('effect.tint2: three numbers 0..1')
  for (const [k, [lo, hi]] of Object.entries(OPTIONAL_RANGES)) {
    const v = o[k]
    if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi)) errors.push(`effect.${k}: a number ${lo}..${hi}`)
  }
  for (const [k, [lo, hi]] of Object.entries(PARAM_RANGES)) {
    const v = o[k]
    if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) errors.push(`effect.${k}: a number ${lo}..${hi}`)
  }
  return errors
}

// ---- Studio: each effect has three sliders of its own + a shared "Color" (request 2026-10-09; docs/07 says "three sliders") ----

type ScalableKey = keyof typeof PARAM_RANGES | keyof typeof OPTIONAL_RANGES
/** Effect slider: 0..1, the middle is the preset; moves its parameters from 0 to twice the preset value */
export interface EffectKnob { key: string; params: ScalableKey[] }

const k = (key: string, ...params: ScalableKey[]): EffectKnob => ({ key, params })
export const EFFECT_KNOBS: Record<EffectId, EffectKnob[]> = {
  hologram_classic: [k('lines', 'scanline_strength'), k('flicker', 'flicker', 'glitch_rate', 'noise'), k('rim', 'rim')],
  hologram_warm: [k('lines', 'scanline_strength'), k('flicker', 'flicker', 'glitch_rate', 'noise'), k('rim', 'rim')],
  demon: [k('heat', 'heat', 'heat_height'), k('embers', 'p1_rate', 'sparks'), k('rage', 'glitch_rate', 'flicker', 'chroma_shift', 'rim')],
  ghost: [k('wobble', 'wobble'), k('presence', 'opacity'), k('dust', 'p1_rate')],
  vhs: [k('noise', 'noise'), k('bleed', 'chroma_shift'), k('tracking', 'glitch_rate', 'flicker')],
  clean: [k('rim', 'rim'), k('lines', 'scanline_strength'), k('presence', 'opacity')],
  smolder: [k('crust', 'char'), k('glow', 'char_glow'), k('smoke', 'p1_rate', 'p2_rate', 'heat')],
  burn: [k('char', 'char', 'char_glow'), k('dissolve', 'dissolve'), k('flame', 'p1_rate', 'p2_rate', 'heat')],
  ash: [k('dissolve', 'dissolve'), k('flakes', 'p1_rate'), k('rim', 'rim')],
  ice: [k('frost', 'frost'), k('snow', 'p1_rate'), k('rim', 'rim')],
  electric: [k('arcs', 'arcs'), k('jitter', 'glitch_rate', 'flicker', 'chroma_shift'), k('sparks', 'p1_rate')],
  gold: [k('metal', 'metal'), k('dust', 'p1_rate'), k('rim', 'rim')],
  digital: [k('pixel', 'pixel'), k('block', 'pixel_px'), k('rain', 'p1_rate', 'scanline_strength')],
  holo_rain: [k('rain', 'rain'), k('lines', 'scanline_strength'), k('flicker', 'flicker', 'glitch_rate')],
}

export interface StudioKnobs {
  /** -0.5..0.5, tint hue shift, 0 — as in the preset */
  hue: number
  /** effect sliders (EFFECT_KNOBS[id], key → 0..1); a missing key means 0.5, as in the preset */
  fx?: Record<string, number>
  // voice — separate controls (2026-10-09)
  /** voice effect strength 0..1; unset — as in the preset */
  voiceStrength?: number
  /** voice pitch, semitones −8..8 */
  voicePitch?: number
  /** space (reverb) 0..1 */
  voiceSpace?: number
}

export const NEUTRAL_KNOBS: StudioKnobs = { hue: 0 }

const clamp = (v: number, [lo, hi]: Range) => Math.min(hi, Math.max(lo, v))

function rotateHue([r, g, b]: [number, number, number], turn: number): [number, number, number] {
  // rotation around the gray axis, roughly preserves brightness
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

/** Preset + effect sliders + color + voice → the full set of numbers that goes into the manifest. */
export function applyKnobs(id: EffectId, knobs: StudioKnobs): EffectParams {
  const p: EffectParams = { ...PRESETS[id], tint: [...PRESETS[id].tint] as [number, number, number], ...(PRESETS[id].tint2 ? { tint2: [...PRESETS[id].tint2!] as [number, number, number] } : {}) }
  const rec = p as unknown as Record<string, number | undefined>
  for (const knob of EFFECT_KNOBS[id]) {
    const v = knobs.fx?.[knob.key]
    if (v === undefined || v === 0.5) continue
    const f = Math.min(1, Math.max(0, v)) * 2 // 0..2, 1 — the preset
    for (const key of knob.params) {
      const base = rec[key]
      if (base === undefined) continue // the preset lacks this parameter — it does not appear
      const range = key in PARAM_RANGES ? PARAM_RANGES[key as keyof typeof PARAM_RANGES] : OPTIONAL_RANGES[key as keyof typeof OPTIONAL_RANGES]
      // density never reaches zero: nobody needs an empty message
      rec[key] = clamp(key === 'opacity' ? base * (0.5 + 0.5 * f) : base * f, range)
    }
  }
  if (knobs.hue !== 0) {
    p.tint = rotateHue(p.tint, knobs.hue)
    if (p.tint2) p.tint2 = rotateHue(p.tint2, knobs.hue)
  }
  // voice: an explicit strength replaces the preset one; pitch and space only if set
  if (knobs.voiceStrength !== undefined) p.audio_artifact = clamp(knobs.voiceStrength, PARAM_RANGES.audio_artifact)
  if (knobs.voicePitch) p.voice_pitch = clamp(knobs.voicePitch, OPTIONAL_RANGES.voice_pitch)
  if (knobs.voiceSpace) p.voice_space = clamp(knobs.voiceSpace, OPTIONAL_RANGES.voice_space)
  return p
}
