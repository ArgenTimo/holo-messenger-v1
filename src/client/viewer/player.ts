// Playback: a single <video> for picture and sound — pause and seek cannot drift apart (C4, C5).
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

  /** Call from a user gesture: AudioContext does not start without one. */
  initAudio() {
    if (!this.audio) this.audio = new SpatialAudio(this.video, this.manifest)
    return this.audio.resume()
  }

  /**
   * Call synchronously inside the "View" tap: the only moment iOS allows sound. The video starts right away
   * (that also decodes the first frame), but the sound gate stays closed until the scene is on screen — then begin().
   * Without a gesture (inside the app) the promise may be rejected: the caller shows a big ▶.
   */
  start(): Promise<void> {
    this.initAudio().catch(() => {})
    this.audio!.setGate(false)
    this.primeId++
    this.priming = false
    this.video.muted = false
    this.video.currentTime = 0 // opened again after "exit" — from the beginning, not from where it stopped
    return this.video.play()
  }
  /** The scene is on screen: from the very beginning, with sound (start() already unlocked it) */
  begin(): Promise<void> {
    this.video.currentTime = 0
    this.audio?.setGate(true)
    return this.play()
  }
  get muted() { return this.audio?.muted ?? false }
  setMuted(m: boolean) { this.audio?.setMuted(m) }

  get duration() { return Number.isFinite(this.video.duration) ? this.video.duration : this.manifest.duration_ms / 1000 }
  get playing() { return !this.video.paused && !this.video.ended }

  // iOS Safari allows play() with sound only synchronously in a tap handler: after an await the permission is lost
  async play() { this.primeId++; this.priming = false; this.video.muted = false; this.audio?.setGate(true); const p = this.video.play(); void this.audio?.resume(); await p }
  /** Call from the "Watch" tap: a silent start and stop — iOS decodes no frame before play(), so the hologram is empty. */
  prime() {
    const v = this.video
    if (!v.paused) return
    // ▶ or a seek before the start finished — the warm-up does not get in their way
    const id = ++this.primeId
    const t0 = v.currentTime
    this.priming = true
    v.muted = true
    v.play().then(() => { if (id === this.primeId) { v.pause(); v.currentTime = t0 } }, () => {})
      .finally(() => { if (id === this.primeId) { v.muted = false; this.priming = false } })
  }
  private primeId = 0
  private priming = false
  /** A seek during warm-up: the warm-up is no longer needed — stop silently instead of playing quietly */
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

  /** Frame: scene time follows the page clock (drift, stripes), sound goes from the projector to the camera. */
  frame(nowS: number, camera: THREE.Camera) {
    this.holo.update(nowS)
    if (this.audio) {
      this.holo.projector.getWorldPosition(this.sourcePos)
      const p = this.manifest.effect.params
      this.audio.update(this.sourcePos, camera, this.playing && glitchActive(nowS, p.glitch_rate), p.audio_artifact)
    }
  }
}
