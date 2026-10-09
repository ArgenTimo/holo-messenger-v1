// Эффект — идентификатор плюс набор чисел (docs/07-effects.md).
// Весь код эффекта живёт в одном шейдере (client/scene/hologram-material.ts), здесь только данные.
// 2026-10-09: перенесены готовые эффекты студии holo-effects (holo-viewer-webxr/core/fx/presets.js) —
// тление, горение, пепел, лёд, электричество, золото, цифра, голо-дождь; их слои стали параметрами шейдера.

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
  // ---- необязательные (2026-10-09): в старых сообщениях их нет, значит 0 ----
  /** второй цвет: край растворения, трещины, иней */
  tint2?: [number, number, number]
  /** обугливание: доля поверхности под коркой с тлеющими трещинами */
  char?: number
  char_glow?: number
  crack_scale?: number
  /** жар от низа фигуры */
  heat?: number
  heat_height?: number
  /** растворение со светящимся краем (шум) */
  dissolve?: number
  frost?: number
  metal?: number
  /** пикселизация: доля и размер блока, пикс. */
  pixel?: number
  pixel_px?: number
  /** голо-дождь: падающие светящиеся полосы */
  rain?: number
  /** колыхание (призрак) */
  wobble?: number
  /** молнии от проектора к краям (электричество) */
  arcs?: number
  /** частицы: вид (PARTICLE_LOOKS) и плотность 0..1, два слоя */
  p1_look?: number
  p1_rate?: number
  p2_look?: number
  p2_rate?: number
  /** голос: сдвиг высоты, полутоны (−12..12) и пространство (реверберация 0..1). Сила голоса — audio_artifact */
  voice_pitch?: number
  voice_space?: number
}

/** Виды частиц — как в студии holo-effects (particles.look) */
export const PARTICLE_LOOKS = ['none', 'embers', 'smoke', 'snow', 'sparks', 'dust', 'pixels', 'ash', 'flame'] as const
export type ParticleLook = (typeof PARTICLE_LOOKS)[number]

/** Как появляется сообщение и на чём стоит: у каждого эффекта своя сцена */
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
/** Необязательные параметры: нет в сообщении — значит 0 (кроме оговорённых умолчаний) */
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

/** Значение параметра с учётом старых сообщений: нет — 0 */
export function effectParam(p: EffectParams, k: Exclude<OptionalKey, 'tint2'> | keyof typeof PARAM_RANGES): number {
  return (p as unknown as Record<string, number | undefined>)[k] ?? 0
}

// Численный индекс для ветвления в шейдере. Порядок менять нельзя — он не пишется в бандл,
// но совпадение превью и просмотра держится на том, что оба берут его отсюда.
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

export const EFFECT_LABELS: Record<EffectId, string> = {
  hologram_classic: 'Голограмма',
  hologram_warm: 'Тёплая',
  demon: 'Демон',
  ghost: 'Призрак',
  vhs: 'VHS',
  clean: 'Чистый',
  smolder: 'Тление',
  burn: 'Горение',
  ash: 'Пепел',
  ice: 'Лёд',
  electric: 'Электричество',
  gold: 'Золото',
  digital: 'Цифра',
  holo_rain: 'Голо-дождь',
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
  // ---- из студии holo-effects (core/fx/presets.js) ----
  smolder: { // «Тление»: корка с тлеющими трещинами, жар снизу, угли и дым
    tint: [1.0, 0.92, 0.86], opacity: 0.96, scanline_density: 0, scanline_speed: 0, scanline_strength: 0,
    flicker: 0.08, glitch_rate: 0, rim: 0.5, audio_artifact: 0.3, chroma_shift: 0, noise: 0.04, sparks: 0,
    tint2: [1.0, 0.35, 0.08], char: 0.55, char_glow: 2.6, crack_scale: 14, heat: 0.8, heat_height: 0.18,
    p1_look: 1, p1_rate: 0.6, p2_look: 2, p2_rate: 0.3,
  },
  burn: { // «Горение»: обугливание, светящийся край растворения, пламя и угли
    tint: [1.0, 0.85, 0.7], opacity: 0.95, scanline_density: 0, scanline_speed: 0, scanline_strength: 0,
    flicker: 0.15, glitch_rate: 0, rim: 0.9, audio_artifact: 0.45, chroma_shift: 0, noise: 0.05, sparks: 0,
    tint2: [1.0, 0.45, 0.05], char: 0.4, char_glow: 3, crack_scale: 10, heat: 1.1, heat_height: 0.35, dissolve: 0.45,
    p1_look: 8, p1_rate: 0.8, p2_look: 1, p2_rate: 0.6,
  },
  ash: { // «Пепел»: растворение шумом с бело-серым краем, хлопья пепла
    tint: [0.82, 0.82, 0.84], opacity: 0.9, scanline_density: 0, scanline_speed: 0, scanline_strength: 0,
    flicker: 0.05, glitch_rate: 0, rim: 0.6, audio_artifact: 0.25, chroma_shift: 0, noise: 0.08, sparks: 0,
    tint2: [1.0, 1.0, 1.0], dissolve: 0.6, p1_look: 7, p1_rate: 0.7,
  },
  ice: { // «Лёд»: иней, холодный контур, снег
    tint: [0.78, 0.9, 1.0], opacity: 0.92, scanline_density: 0, scanline_speed: 0, scanline_strength: 0,
    flicker: 0.03, glitch_rate: 0, rim: 1.1, audio_artifact: 0.3, chroma_shift: 0, noise: 0.03, sparks: 0,
    tint2: [0.9, 0.97, 1.0], frost: 0.7, p1_look: 3, p1_rate: 0.6,
  },
  electric: { // «Электричество»: пульсирующий контур, молнии, дрожание, искры
    tint: [0.62, 0.78, 1.0], opacity: 0.9, scanline_density: 0, scanline_speed: 0, scanline_strength: 0,
    flicker: 0.3, glitch_rate: 0.18, rim: 1.5, audio_artifact: 0.45, chroma_shift: 0.003, noise: 0.06, sparks: 0,
    tint2: [0.85, 0.92, 1.0], arcs: 0.8, p1_look: 4, p1_rate: 0.6,
  },
  gold: { // «Золото»: металл с бликами, золотая пыль
    tint: [1.0, 0.81, 0.35], opacity: 0.97, scanline_density: 0, scanline_speed: 0, scanline_strength: 0,
    flicker: 0, glitch_rate: 0, rim: 0.8, audio_artifact: 0.2, chroma_shift: 0, noise: 0, sparks: 0,
    tint2: [1.0, 0.95, 0.69], metal: 0.7, p1_look: 5, p1_rate: 0.4,
  },
  digital: { // «Цифра»: зелёная развёртка, пикселизация, падающие пиксели
    tint: [0.24, 1.0, 0.48], opacity: 0.9, scanline_density: 120, scanline_speed: 0.15, scanline_strength: 0.6,
    flicker: 0.05, glitch_rate: 0.08, rim: 0.6, audio_artifact: 0.35, chroma_shift: 0, noise: 0.05, sparks: 0,
    tint2: [0.72, 1.0, 0.24], pixel: 0.5, pixel_px: 6, p1_look: 6, p1_rate: 0.7,
  },
  holo_rain: { // «Голо-дождь»: голограмма, по которой стекают светящиеся полосы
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

/** Только известные ключи, числа в диапазонах (docs/08-api.md). Возвращает список ошибок. */
export function validateEffectParams(p: unknown): string[] {
  const errors: string[] = []
  if (!p || typeof p !== 'object' || Array.isArray(p)) return ['effect: ожидается объект']
  const o = p as Record<string, unknown>
  for (const k of Object.keys(o)) {
    if (k !== 'tint' && k !== 'tint2' && !(k in PARAM_RANGES) && !(k in OPTIONAL_RANGES)) errors.push(`effect.${k}: неизвестный параметр`)
  }
  const rgb = (c: unknown) => Array.isArray(c) && c.length === 3 && c.every((x) => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 1)
  if (!rgb(o.tint)) errors.push('effect.tint: три числа 0..1')
  if (o.tint2 !== undefined && !rgb(o.tint2)) errors.push('effect.tint2: три числа 0..1')
  for (const [k, [lo, hi]] of Object.entries(OPTIONAL_RANGES)) {
    const v = o[k]
    if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi)) errors.push(`effect.${k}: число ${lo}..${hi}`)
  }
  for (const [k, [lo, hi]] of Object.entries(PARAM_RANGES)) {
    const v = o[k]
    if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) errors.push(`effect.${k}: число ${lo}..${hi}`)
  }
  return errors
}

// ---- Студия: у каждого эффекта три своих ползунка + общий «Цвет» (просьба 2026-10-09; docs/07 — «три ползунка») ----

type ScalableKey = keyof typeof PARAM_RANGES | keyof typeof OPTIONAL_RANGES
/** Ползунок эффекта: 0..1, середина — пресет; двигает свои параметры от 0 до двойного пресетного значения */
export interface EffectKnob { key: string; label: string; params: ScalableKey[] }

const k = (key: string, label: string, ...params: ScalableKey[]): EffectKnob => ({ key, label, params })
export const EFFECT_KNOBS: Record<EffectId, EffectKnob[]> = {
  hologram_classic: [k('lines', 'Полосы развёртки', 'scanline_strength'), k('flicker', 'Мерцание', 'flicker', 'glitch_rate', 'noise'), k('rim', 'Свечение контура', 'rim')],
  hologram_warm: [k('lines', 'Полосы развёртки', 'scanline_strength'), k('flicker', 'Мерцание', 'flicker', 'glitch_rate', 'noise'), k('rim', 'Мягкое свечение', 'rim')],
  demon: [k('heat', 'Жар', 'heat', 'heat_height'), k('embers', 'Угли и искры', 'p1_rate', 'sparks'), k('rage', 'Ярость', 'glitch_rate', 'flicker', 'chroma_shift', 'rim')],
  ghost: [k('wobble', 'Колыхание', 'wobble'), k('presence', 'Плотность', 'opacity'), k('dust', 'Пыль', 'p1_rate')],
  vhs: [k('noise', 'Шум плёнки', 'noise'), k('bleed', 'Расслоение цвета', 'chroma_shift'), k('tracking', 'Срывы', 'glitch_rate', 'flicker')],
  clean: [k('rim', 'Контур', 'rim'), k('lines', 'Полосы', 'scanline_strength'), k('presence', 'Плотность', 'opacity')],
  smolder: [k('crust', 'Корка', 'char'), k('glow', 'Тление трещин', 'char_glow'), k('smoke', 'Угли и дым', 'p1_rate', 'p2_rate', 'heat')],
  burn: [k('char', 'Обугливание', 'char', 'char_glow'), k('dissolve', 'Сгорание', 'dissolve'), k('flame', 'Пламя', 'p1_rate', 'p2_rate', 'heat')],
  ash: [k('dissolve', 'Рассыпание', 'dissolve'), k('flakes', 'Хлопья', 'p1_rate'), k('rim', 'Светлый край', 'rim')],
  ice: [k('frost', 'Иней', 'frost'), k('snow', 'Снег', 'p1_rate'), k('rim', 'Холодный контур', 'rim')],
  electric: [k('arcs', 'Молнии', 'arcs'), k('jitter', 'Дрожание', 'glitch_rate', 'flicker', 'chroma_shift'), k('sparks', 'Искры', 'p1_rate')],
  gold: [k('metal', 'Металл', 'metal'), k('dust', 'Золотая пыль', 'p1_rate'), k('rim', 'Блеск контура', 'rim')],
  digital: [k('pixel', 'Пикселизация', 'pixel'), k('block', 'Размер пикселя', 'pixel_px'), k('rain', 'Падающие пиксели', 'p1_rate', 'scanline_strength')],
  holo_rain: [k('rain', 'Дождь', 'rain'), k('lines', 'Полосы развёртки', 'scanline_strength'), k('flicker', 'Мерцание', 'flicker', 'glitch_rate')],
}

export interface StudioKnobs {
  /** -0.5..0.5, сдвиг оттенка тонировки, 0 — как в пресете */
  hue: number
  /** ползунки эффекта (EFFECT_KNOBS[id], ключ → 0..1); нет ключа — 0,5, как в пресете */
  fx?: Record<string, number>
  // голос — отдельные регуляторы (2026-10-09)
  /** сила эффекта голоса 0..1; не задана — как в пресете */
  voiceStrength?: number
  /** высота голоса, полутоны −8..8 */
  voicePitch?: number
  /** пространство (реверберация) 0..1 */
  voiceSpace?: number
}

export const NEUTRAL_KNOBS: StudioKnobs = { hue: 0 }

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

/** Пресет + ползунки эффекта + цвет + голос → полный набор чисел, который уходит в манифест. */
export function applyKnobs(id: EffectId, knobs: StudioKnobs): EffectParams {
  const p: EffectParams = { ...PRESETS[id], tint: [...PRESETS[id].tint] as [number, number, number], ...(PRESETS[id].tint2 ? { tint2: [...PRESETS[id].tint2!] as [number, number, number] } : {}) }
  const rec = p as unknown as Record<string, number | undefined>
  for (const knob of EFFECT_KNOBS[id]) {
    const v = knobs.fx?.[knob.key]
    if (v === undefined || v === 0.5) continue
    const f = Math.min(1, Math.max(0, v)) * 2 // 0..2, 1 — пресет
    for (const key of knob.params) {
      const base = rec[key]
      if (base === undefined) continue // параметра нет у пресета — не появляется
      const range = key in PARAM_RANGES ? PARAM_RANGES[key as keyof typeof PARAM_RANGES] : OPTIONAL_RANGES[key as keyof typeof OPTIONAL_RANGES]
      // плотность — не до нуля: пустое сообщение никому не нужно
      rec[key] = clamp(key === 'opacity' ? base * (0.5 + 0.5 * f) : base * f, range)
    }
  }
  if (knobs.hue !== 0) {
    p.tint = rotateHue(p.tint, knobs.hue)
    if (p.tint2) p.tint2 = rotateHue(p.tint2, knobs.hue)
  }
  // голос: явная сила заменяет пресетную; высота и пространство — только если заданы
  if (knobs.voiceStrength !== undefined) p.audio_artifact = clamp(knobs.voiceStrength, PARAM_RANGES.audio_artifact)
  if (knobs.voicePitch) p.voice_pitch = clamp(knobs.voicePitch, OPTIONAL_RANGES.voice_pitch)
  if (knobs.voiceSpace) p.voice_space = clamp(knobs.voiceSpace, OPTIONAL_RANGES.voice_space)
  return p
}
