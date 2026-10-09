// Студия эффектов (docs/07): лента пресетов, три ползунка, превью вживую на записанном кружке тем же шейдером.
import * as THREE from 'three'
import { DEFAULT_EFFECT, EFFECT_IDS, EFFECT_LABELS, NEUTRAL_KNOBS, applyKnobs, type EffectId, type StudioKnobs } from '../../shared/effects'
import { DEFAULT_HEIGHT_M } from '../../shared/manifest'
import { createHologramMaterial, setEffect, setRawCrop } from '../scene/hologram-material'
import { frameCamera, messagePlane, renderStill, toBase64, videoAt } from '../scene/still'

export interface Studio {
  setSource(blob: Blob, mirror: boolean): void
  setHeight(m: number): void
  pause(): void
}

const KNOBS: { key: keyof StudioKnobs; label: string; min: number; max: number; step: number }[] = [
  { key: 'intensity', label: 'Интенсивность', min: 0, max: 1, step: 0.01 },
  { key: 'interference', label: 'Помехи', min: 0, max: 1, step: 0.01 },
  { key: 'hue', label: 'Цвет', min: -0.5, max: 0.5, step: 0.01 },
]

export function setupStudio(preview: HTMLElement, effectsEl: HTMLElement, knobsEl: HTMLElement, onChange: (id: EffectId, knobs: StudioKnobs) => void): Studio {
  let effectId: EffectId = DEFAULT_EFFECT
  const knobs: StudioKnobs = { ...NEUTRAL_KNOBS }
  let heightM = DEFAULT_HEIGHT_M

  const video = document.createElement('video')
  video.playsInline = true
  video.loop = true
  video.muted = true // превью без звука: звук получатель услышит в просмотре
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

  const apply = () => {
    setEffect(material, { id: effectId, params: applyKnobs(effectId, knobs) })
    for (const b of effectsEl.querySelectorAll<HTMLButtonElement>('[data-effect]')) {
      const on = b.dataset.effect === effectId
      b.classList.toggle('selected', on)
      b.setAttribute('aria-checked', String(on))
    }
    onChange(effectId, { ...knobs })
  }

  // лента пресетов
  for (const id of EFFECT_IDS) {
    const b = document.createElement('button')
    b.dataset.effect = id
    b.textContent = EFFECT_LABELS[id]
    b.setAttribute('role', 'radio')
    b.onclick = () => { effectId = id; apply() }
    effectsEl.append(b)
  }
  // три ползунка, не больше
  for (const k of KNOBS) {
    const label = document.createElement('label')
    label.className = 'field'
    label.textContent = k.label
    const input = document.createElement('input')
    input.type = 'range'
    input.id = `knob-${k.key}`
    input.min = String(k.min); input.max = String(k.max); input.step = String(k.step)
    input.value = String(NEUTRAL_KNOBS[k.key])
    input.oninput = () => { knobs[k.key] = Number(input.value); apply() }
    label.append(input)
    knobsEl.append(label)
  }
  apply()

  const resize = () => {
    const r = preview.getBoundingClientRect()
    renderer.setSize(Math.max(1, r.width), Math.max(1, r.height), false)
  }
  new ResizeObserver(resize).observe(preview)
  resize()
  let running = false
  renderer.setAnimationLoop(() => {
    if (!running) return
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
      if (video.src) URL.revokeObjectURL(video.src)
      video.src = URL.createObjectURL(blob)
      video.addEventListener('loadedmetadata', () => {
        setRawCrop(material, video.videoWidth, video.videoHeight)
        hooks.studioReady = true
      }, { once: true })
      running = true
      void video.play().catch(() => {})
    },
    setHeight(m) { heightM = m; rebuild() },
    pause() { running = false; video.pause() },
  }
}
