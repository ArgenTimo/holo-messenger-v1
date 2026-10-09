// Воспроизведение: одно <video> на картинку и звук — пауза и перемотка не могут разъехаться (C4, C5).
import * as THREE from 'three'
import type { Manifest } from '../../shared/manifest'
import { buildHologramScene, type HologramScene } from '../scene/hologram-scene'
import { SpatialAudio, glitchActive } from './audio'

export const SEEK_STEP_S = 5

export class Player {
  readonly video: HTMLVideoElement
  readonly texture: THREE.VideoTexture
  readonly holo: HologramScene
  audio?: SpatialAudio
  firstFrameAt = 0
  private sourcePos = new THREE.Vector3()

  constructor(readonly manifest: Manifest, src: string) {
    const v = document.createElement('video')
    v.src = src
    v.playsInline = true
    v.preload = 'auto'
    v.crossOrigin = 'anonymous'
    v.loop = manifest.playback.loop
    this.video = v
    this.texture = new THREE.VideoTexture(v)
    this.texture.colorSpace = THREE.SRGBColorSpace
    this.texture.minFilter = THREE.LinearFilter
    this.texture.magFilter = THREE.LinearFilter
    this.texture.generateMipmaps = false
    this.holo = buildHologramScene(manifest, this.texture)
    v.requestVideoFrameCallback?.(() => { if (!this.firstFrameAt) this.firstFrameAt = performance.now() })
  }

  /** Вызывать из жеста пользователя: AudioContext без жеста не стартует. */
  initAudio() {
    if (!this.audio) this.audio = new SpatialAudio(this.video, this.manifest)
    return this.audio.resume()
  }

  get duration() { return Number.isFinite(this.video.duration) ? this.video.duration : this.manifest.duration_ms / 1000 }
  get playing() { return !this.video.paused && !this.video.ended }

  // iOS Safari разрешает play() со звуком только синхронно в обработчике касания: после await разрешение потеряно
  async play() { this.primeId++; this.priming = false; this.video.muted = false; const p = this.video.play(); void this.audio?.resume(); await p }
  /** Вызывать из касания «Смотреть»: беззвучный старт и стоп — iOS до play() не декодирует ни кадра, голограмма пустая. */
  prime() {
    const v = this.video
    if (!v.paused) return
    // ▶ или перемотка раньше, чем запуск отработал, — прогрев им не мешает
    const id = ++this.primeId
    const t0 = v.currentTime
    this.priming = true
    v.muted = true
    v.play().then(() => { if (id === this.primeId) { v.pause(); v.currentTime = t0 } }, () => {})
      .finally(() => { if (id === this.primeId) { v.muted = false; this.priming = false } })
  }
  private primeId = 0
  private priming = false
  /** Перемотка во время прогрева: прогрев больше не нужен — стоп без звука, а не тихое воспроизведение */
  private stopPrime() {
    if (!this.priming) return
    this.primeId++
    this.priming = false
    this.video.pause()
    this.video.muted = false
  }
  pause() { this.video.pause() }
  toggle() { return this.playing ? this.pause() : this.play() }
  seek(t: number) { this.stopPrime(); this.video.currentTime = Math.max(0, Math.min(this.duration - 0.05, t)) }
  step(dir: 1 | -1) { this.seek(this.video.currentTime + dir * SEEK_STEP_S) }

  /** Кадр: время сцены — по часам страницы (дрейф, полосы), звук — от проектора к камере. */
  frame(nowS: number, camera: THREE.Camera) {
    this.holo.update(nowS)
    if (this.audio) {
      this.holo.projector.getWorldPosition(this.sourcePos)
      const p = this.manifest.effect.params
      this.audio.update(this.sourcePos, camera, this.playing && glitchActive(nowS, p.glitch_rate), p.audio_artifact)
    }
  }
}
