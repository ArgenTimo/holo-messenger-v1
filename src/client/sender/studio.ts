// Студия эффектов (docs/07): лента пресетов, три ползунка, превью вживую на записанном кружке тем же шейдером.
import * as THREE from 'three'
import { DEFAULT_EFFECT, EFFECT_IDS, EFFECT_KNOBS, NEUTRAL_KNOBS, applyKnobs, type EffectId, type StudioKnobs } from '../../shared/effects'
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
  /** кадр: 0 — весь, 1 — заполнение (как у воркера) */
  setFrameZoom(zoom: number): void
  pause(): void
  /** кнопка паузы: видео и звук стоят, эффект живёт */
  setPaused(p: boolean): void
}


export function setupStudio(preview: HTMLElement, effectsEl: HTMLElement, knobsEl: HTMLElement, onChange: (id: EffectId, knobs: StudioKnobs) => void, initialEffect: EffectId = DEFAULT_EFFECT): Studio {
  let effectId: EffectId = initialEffect
  const knobs: StudioKnobs = { ...NEUTRAL_KNOBS }
  let heightM = DEFAULT_HEIGHT_M
  let frameZoom = 0
  let paused = false

  const video = document.createElement('video')
  video.playsInline = true
  video.loop = true
  video.muted = false // превью со звуком: отправитель слышит голос так, как его обработает эффект
  const texture = new THREE.VideoTexture(video)
  texture.colorSpace = THREE.SRGBColorSpace
  texture.minFilter = THREE.LinearFilter
  texture.generateMipmaps = false
  // превью всегда по плоской версии: карты глубины ещё нет (docs/04)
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

  // Голос: видео → ресинтез эффекта → динамик. AudioContext — из жеста («Дальше»), иначе браузер не даст звук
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

  // лента пресетов
  for (const id of EFFECT_IDS) {
    const b = document.createElement('button')
    b.dataset.effect = id
    setText(b, `effect.${id}` as I18nKey)
    b.setAttribute('role', 'radio')
    b.onclick = () => { if (effectId !== id) { effectId = id; knobs.fx = {}; renderFxKnobs() } apply() }
    effectsEl.append(b)
  }
  // у каждого эффекта свои три ползунка (середина — пресет); «Цвет» — общий, под ними
  const fxEl = document.createElement('div')
  fxEl.id = 'fx-knobs'
  knobsEl.append(fxEl)
  const range = (id: string, key: I18nKey, min: number, max: number, value: number, onInput: (v: number) => void) => {
    const label = document.createElement('label')
    label.className = 'field'
    const text = document.createElement('span')
    setText(text, key)
    label.append(text)
    const input = document.createElement('input')
    input.type = 'range'
    input.id = id
    input.min = String(min); input.max = String(max); input.step = '0.01'
    input.value = String(value)
    input.oninput = () => onInput(Number(input.value))
    label.append(input)
    return label
  }
  const renderFxKnobs = () => {
    fxEl.replaceChildren(...EFFECT_KNOBS[effectId].map((k) =>
      range(`knob-fx-${k.key}`, `knob.${effectId}.${k.key}` as I18nKey, 0, 1, knobs.fx?.[k.key] ?? 0.5, (v) => { knobs.fx = { ...knobs.fx, [k.key]: v }; apply() })))
  }
  renderFxKnobs()
  knobsEl.append(range('knob-hue', 'knob.hue', -0.5, 0.5, NEUTRAL_KNOBS.hue, (v) => { knobs.hue = v; apply() }))

  // ---- голос: сила, высота, пространство — свой блок (три ползунка эффекта по docs/07 — отдельно) ----
  const voiceEl = document.createElement('div')
  voiceEl.className = 'knobs'
  voiceEl.id = 'voice-knobs'
  knobsEl.after(voiceEl)
  const voiceTitle = document.createElement('p')
  voiceTitle.className = 'knobs-title'
  setText(voiceTitle, 'voice.title')
  voiceEl.append(voiceTitle)
  const strengthOut = document.createElement('span')
  const VOICE: { id: string; label: I18nKey; min: number; max: number; step: number; value: () => number; set: (v: number) => void; show: (v: number) => string; out?: HTMLSpanElement }[] = [
    { id: 'voice-strength', label: 'voice.strength', min: 0, max: 1, step: 0.01, value: () => knobs.voiceStrength ?? applyKnobs(effectId, { ...knobs, voiceStrength: undefined }).audio_artifact,
      set: (v) => { knobs.voiceStrength = v }, show: (v) => `${num(Math.round(v * 100))}%`, out: strengthOut },
    { id: 'voice-pitch', label: 'voice.pitch', min: -8, max: 8, step: 1, value: () => knobs.voicePitch ?? 0, set: (v) => { knobs.voicePitch = v }, show: (v) => t('voice.semitones', { v: (v > 0 ? '+' : '') + num(v) }) },
    { id: 'voice-space', label: 'voice.space', min: 0, max: 1, step: 0.01, value: () => knobs.voiceSpace ?? 0, set: (v) => { knobs.voiceSpace = v }, show: (v) => `${num(Math.round(v * 100))}%` },
  ]
  const syncVoice: (() => void)[] = []
  for (const v of VOICE) {
    const label = document.createElement('label')
    label.className = 'field'
    const out = v.out ?? document.createElement('span')
    out.className = 'knob-value'
    const text = document.createElement('span')
    setText(text, v.label)
    label.append(text, ' ', out)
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
  // смена эффекта: сила голоса, если её не трогали, — пресетная у нового эффекта
  const origApply = apply
  apply = () => { origApply(); for (const s of syncVoice) s() }
  apply()
  onLang(() => { for (const s of syncVoice) s() }) // числа и «пт» — на новом языке

  const resize = () => {
    const r = preview.getBoundingClientRect()
    renderer.setSize(Math.max(1, r.width), Math.max(1, r.height), false)
  }
  new ResizeObserver(resize).observe(preview)
  resize()
  let running = false
  // превью ушло с экрана (пролистали к эффектам) — не рисуем: зря грузит телефон (и браузер тестов — до зависания соседних страниц)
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
    setPaused(p) {
      paused = p
      if (p) video.pause()
      else if (running) void video.play().catch(() => {})
    },
  }
}
