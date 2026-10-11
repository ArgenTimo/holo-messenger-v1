// Effects studio (docs/07): a strip of presets (tiles with the effect's colors), its own sliders, the voice, and a live
// preview on the recorded circle with the same shader.
import * as THREE from 'three'
import { DEFAULT_EFFECT, EFFECT_IDS, EFFECT_KNOBS, NEUTRAL_KNOBS, PRESETS, applyKnobs, type EffectId, type StudioKnobs } from '../../shared/effects'
import { DEFAULT_HEIGHT_M } from '../../shared/manifest'
import { createHologramMaterial, setEffect, setRawCrop, setShape, setShapeView } from '../scene/hologram-material'
import type { Shape, ShapeView } from '../../shared/manifest'
import { createVoiceFx, type VoiceFx } from '../audio/voice-fx'
import { setText, num, onLang, t, type I18nKey } from '../i18n'
import { frameCamera, messagePlane, renderStill, toBase64, videoAt } from '../scene/still'

export interface Studio {
  setSource(blob: Blob, mirror: boolean): void
  setHeight(m: number): void
  setShape(shape: Shape): void
  setShapeView(view: ShapeView): void
  /** framing: 0 — full frame, 1 — fill (same as the worker) */
  setFrameZoom(zoom: number): void
  pause(): void
  /** back to the studio after sending failed: rendering and video continue */
  resume(): void
  /** pause button: video and sound stop, the effect keeps animating */
  setPaused(p: boolean): void
  /** choose an effect from outside (e.g. "choose a free one") */
  selectEffect(id: EffectId): void
  /** the effect's own sliders and color — back to the preset */
  resetFx(): void
  /** voice strength, pitch, echo — back to the effect's preset */
  resetVoice(): void
  /** the preview as it is now, as an image (data: URL) — for the "sent" screen; undefined if nothing is drawn yet */
  snapshot(): string | undefined
}

/** The tile's swatch: the effect's own colors, so the strip reads at a glance (no text needed to tell "Fire" from "Ice") */
const swatch = (id: EffectId) => {
  const p = PRESETS[id]
  const c = (t: [number, number, number]) => `rgb(${t.map((v) => Math.round(v * 255)).join(',')})`
  const a = c(p.tint), b = c(p.tint2 ?? p.tint)
  return `radial-gradient(circle at 50% 38%, #fff 0 6%, ${a} 16%, ${b} 62%, #05070a 100%)`
}


export function setupStudio(preview: HTMLElement, effectsEl: HTMLElement, knobsEl: HTMLElement, onChange: (id: EffectId, knobs: StudioKnobs) => void, initialEffect: EffectId = DEFAULT_EFFECT, voiceSlot?: HTMLElement): Studio {
  let effectId: EffectId = initialEffect
  const knobs: StudioKnobs = { ...NEUTRAL_KNOBS }
  let heightM = DEFAULT_HEIGHT_M
  let frameZoom = 0
  let paused = false

  const video = document.createElement('video')
  video.playsInline = true
  video.loop = true
  video.muted = false // preview with sound: the sender hears the voice as the effect will process it
  const texture = new THREE.VideoTexture(video)
  texture.colorSpace = THREE.SRGBColorSpace
  texture.minFilter = THREE.LinearFilter
  texture.generateMipmaps = false
  // the preview is always flat: there is no depth map yet (docs/04)
  const material = createHologramMaterial(texture, 'raw', 'flat')

  const canvas = document.createElement('canvas')
  preview.append(canvas)
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: false })
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2))
  renderer.setClearColor(0x000000, 1)
  let scene = new THREE.Scene()
  let camera = frameCamera(heightM)
  const rebuild = () => {
    scene = new THREE.Scene()
    scene.add(messagePlane(material, heightM))
    camera = frameCamera(heightM)
  }
  rebuild()

  // Voice: video → effect resynthesis → speaker. The AudioContext comes from a gesture ("Next"), otherwise the browser blocks sound
  let audio: { ctx: AudioContext; src: MediaElementAudioSourceNode; voice?: VoiceFx } | undefined
  const rewireVoice = () => {
    if (!audio) return
    audio.voice?.dispose()
    audio.src.disconnect()
    const params = applyKnobs(effectId, knobs)
    audio.voice = createVoiceFx(audio.ctx, effectId, params.audio_artifact, { pitch: params.voice_pitch, space: params.voice_space })
    audio.src.connect(audio.voice.input)
    audio.voice.output.connect(audio.ctx.destination)
    ;((window as any).__holo ??= {}).studioVoice = { effect: effectId, amount: params.audio_artifact, pitch: params.voice_pitch ?? 0, space: params.voice_space ?? 0 }
  }

  let apply = () => {
    setEffect(material, { id: effectId, params: applyKnobs(effectId, knobs) })
    rewireVoice()
    for (const b of effectsEl.querySelectorAll<HTMLButtonElement>('[data-effect]')) {
      const on = b.dataset.effect === effectId
      b.classList.toggle('selected', on)
      b.setAttribute('aria-checked', String(on))
    }
    onChange(effectId, { ...knobs, fx: { ...knobs.fx } })
  }

  // preset strip: a tile = color swatch + name; a lock badge appears on paid ones (main.ts marks them)
  const select = (id: EffectId) => { if (effectId !== id) { effectId = id; knobs.fx = {}; renderFxKnobs() } apply() }
  for (const id of EFFECT_IDS) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'tile'
    b.dataset.effect = id
    b.setAttribute('role', 'radio')
    const sw = document.createElement('span')
    sw.className = 'swatch'
    sw.style.background = swatch(id)
    sw.setAttribute('aria-hidden', 'true')
    const name = document.createElement('span')
    name.className = 'tile-name'
    setText(name, `effect.${id}` as I18nKey)
    // "Pro" is part of the tile's name for screen readers on paid tiles only: on free ones it is display:none (not read)
    const lock = document.createElement('span')
    lock.className = 'lock'
    lock.textContent = 'Pro'
    b.append(sw, name, lock)
    b.onclick = () => select(id)
    effectsEl.append(b)
  }
  // each effect has its own three sliders (middle = preset); "Color" is shared, below them
  const fxEl = document.createElement('div')
  fxEl.id = 'fx-knobs'
  knobsEl.append(fxEl)
  // a slider with its value next to the name: show(v) — the text, or an element (the color dot)
  const range = (id: string, key: I18nKey, min: number, max: number, value: number, onInput: (v: number) => void, show?: (v: number, out: HTMLElement) => void) => {
    const label = document.createElement('label')
    label.className = 'field'
    const text = document.createElement('span')
    text.className = 'knob-name'
    setText(text, key)
    const out = document.createElement('span')
    out.className = 'knob-value'
    const head = document.createElement('span')
    head.className = 'knob-head'
    head.append(text, out)
    label.append(head)
    const input = document.createElement('input')
    input.type = 'range'
    input.id = id
    input.min = String(min); input.max = String(max); input.step = '0.01'
    input.value = String(value)
    const sync = () => show?.(Number(input.value), out)
    input.oninput = () => { onInput(Number(input.value)); sync() }
    sync()
    onLang(sync)
    label.append(input)
    return label
  }
  // the effect's sliders: the middle is the effect as designed; the value says how far from it, in %
  const fxShow = (v: number, out: HTMLElement) => {
    const d = Math.round((v - 0.5) * 200)
    out.textContent = d === 0 ? t('studio.fxDefault') : `${d > 0 ? '+' : '−'}${num(Math.abs(d))}%`
  }
  const renderFxKnobs = () => {
    fxEl.replaceChildren(...EFFECT_KNOBS[effectId].map((k) =>
      range(`knob-fx-${k.key}`, `knob.${effectId}.${k.key}` as I18nKey, 0, 1, knobs.fx?.[k.key] ?? 0.5, (v) => { knobs.fx = { ...knobs.fx, [k.key]: v }; apply() }, fxShow)))
  }
  renderFxKnobs()
  // "Color": the track shows the colors it goes through (the effect's tint, hue-shifted), the value is a dot of the result
  const rgb = (c: [number, number, number]) => `rgb(${c.map((x) => Math.round(x * 255)).join(',')})`
  const tintAt = (v: number) => applyKnobs(effectId, { ...knobs, hue: v }).tint
  const hueShow = (v: number, out: HTMLElement) => {
    out.textContent = ''
    const dot = document.createElement('span')
    dot.className = 'hue-dot'
    dot.style.background = rgb(tintAt(v))
    out.append(dot)
  }
  const hueLabel = range('knob-hue', 'knob.hue', -0.5, 0.5, NEUTRAL_KNOBS.hue, (v) => { knobs.hue = v; apply() }, hueShow)
  knobsEl.append(hueLabel)
  const hueInput = hueLabel.querySelector('input')!
  const paintHueTrack = () => {
    const stops = Array.from({ length: 13 }, (_, i) => rgb(tintAt(-0.5 + i / 12)))
    hueInput.style.setProperty('--track-bg', `linear-gradient(90deg, ${stops.join(', ')})`)
    hueShow(Number(hueInput.value), hueLabel.querySelector('.knob-value')!)
  }

  // ---- voice: strength, pitch, echo — its own block (the effect's sliders of docs/07 are separate) ----
  const voiceEl = document.createElement('div')
  voiceEl.className = 'knobs'
  voiceEl.id = 'voice-knobs'
  if (voiceSlot) voiceSlot.append(voiceEl); else knobsEl.after(voiceEl)
  const strengthOut = document.createElement('span')
  const VOICE: { id: string; label: I18nKey; min: number; max: number; step: number; value: () => number; set: (v: number) => void; show: (v: number) => string; out?: HTMLSpanElement }[] = [
    { id: 'voice-strength', label: 'voice.strength', min: 0, max: 1, step: 0.01, value: () => knobs.voiceStrength ?? applyKnobs(effectId, { ...knobs, voiceStrength: undefined }).audio_artifact,
      set: (v) => { knobs.voiceStrength = v }, show: (v) => `${num(Math.round(v * 100))}%`, out: strengthOut },
    // pitch in words ("lower by 2"), not in semitones: a person hears "lower/higher", not "st"
    { id: 'voice-pitch', label: 'voice.pitch', min: -8, max: 8, step: 1, value: () => knobs.voicePitch ?? 0, set: (v) => { knobs.voicePitch = v },
      show: (v) => (v === 0 ? t('voice.natural') : t(v < 0 ? 'voice.lower' : 'voice.higher', { v: num(Math.abs(v)) })) },
    { id: 'voice-space', label: 'voice.space', min: 0, max: 1, step: 0.01, value: () => knobs.voiceSpace ?? 0, set: (v) => { knobs.voiceSpace = v }, show: (v) => `${num(Math.round(v * 100))}%` },
  ]
  const syncVoice: (() => void)[] = []
  for (const v of VOICE) {
    const label = document.createElement('label')
    label.className = 'field'
    const out = v.out ?? document.createElement('span')
    out.className = 'knob-value'
    const text = document.createElement('span')
    text.className = 'knob-name'
    setText(text, v.label)
    const head = document.createElement('span')
    head.className = 'knob-head'
    head.append(text, out)
    label.append(head)
    const input = document.createElement('input')
    input.type = 'range'
    input.id = `knob-${v.id}`
    input.min = String(v.min); input.max = String(v.max); input.step = String(v.step)
    const sync = () => { input.value = String(v.value()); out.textContent = v.show(v.value()) }
    input.oninput = () => { v.set(Number(input.value)); sync(); apply() }
    sync()
    syncVoice.push(sync)
    label.append(input)
    voiceEl.append(label)
  }
  // effect change: voice strength, if untouched, becomes the new effect's preset value; the color track follows the tint
  const origApply = apply
  apply = () => { origApply(); for (const s of syncVoice) s(); paintHueTrack() }
  apply()
  onLang(() => { for (const s of syncVoice) s() }) // numbers and "st" — in the new language

  const resize = () => {
    const r = preview.getBoundingClientRect()
    renderer.setSize(Math.max(1, r.width), Math.max(1, r.height), false)
  }
  new ResizeObserver(resize).observe(preview)
  resize()
  let running = false
  // preview scrolled off screen (down to the effects) — do not render: it wastes the phone's power (and in the test browser it stalled neighbouring pages)
  let onScreen = true
  new IntersectionObserver(([e]) => { onScreen = e.isIntersecting }).observe(preview)
  renderer.setAnimationLoop(() => {
    if (!running || !onScreen) return
    material.uniforms.uTime.value = performance.now() / 1000
    renderer.render(scene, camera)
  })

  const hooks = ((window as any).__holo ??= {})
  hooks.still = async (t: number) => {
    await videoAt(video, t)
    return toBase64(renderStill(renderer, material, heightM, t))
  }

  return {
    setSource(blob) {
      if (!audio) {
        const ctx = new AudioContext()
        audio = { ctx, src: ctx.createMediaElementSource(video) }
        rewireVoice()
      }
      void audio.ctx.resume()
      if (video.src) URL.revokeObjectURL(video.src)
      video.src = URL.createObjectURL(blob)
      video.addEventListener('loadedmetadata', () => {
        setRawCrop(material, video.videoWidth, video.videoHeight, frameZoom)
        hooks.studioReady = true
      }, { once: true })
      running = true
      if (!paused) void video.play().catch(() => {})
    },
    setHeight(m) { heightM = m; rebuild() },
    setShape(shape) { setShape(material, shape) },
    setShapeView(view) { setShapeView(material, view) },
    setFrameZoom(z) { frameZoom = z; if (video.videoWidth) setRawCrop(material, video.videoWidth, video.videoHeight, z) },
    pause() { running = false; video.pause() },
    resume() { running = true; if (!paused) void video.play().catch(() => {}) },
    selectEffect(id) { select(id) },
    resetFx() {
      knobs.fx = {}
      knobs.hue = NEUTRAL_KNOBS.hue
      renderFxKnobs()
      const hue = document.getElementById('knob-hue') as HTMLInputElement | null
      if (hue) hue.value = String(NEUTRAL_KNOBS.hue)
      apply()
    },
    resetVoice() { knobs.voiceStrength = undefined; knobs.voicePitch = undefined; knobs.voiceSpace = undefined; apply() },
    snapshot() {
      // the drawing buffer is not kept between frames (preserveDrawingBuffer: false) — draw and read in one go
      if (!running || !video.videoWidth) return undefined
      try { renderer.render(scene, camera); return canvas.toDataURL('image/jpeg', 0.85) } catch { return undefined }
    },
    setPaused(p) {
      paused = p
      if (p) video.pause()
      else if (running) void video.play().catch(() => {})
    },
  }
}
