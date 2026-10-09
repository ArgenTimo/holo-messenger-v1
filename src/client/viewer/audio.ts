// Звук docs/06: PannerNode в позиции проектора, inverse, HRTF. Голос — через ресинтез эффекта (audio/voice-fx),
// дропауты синхронно со срывами картинки — Gain на том же графе.
import type * as THREE from 'three'
import type { Manifest } from '../../shared/manifest'
import { createVoiceFx, type VoiceFx } from '../audio/voice-fx'

export class SpatialAudio {
  readonly ctx: AudioContext
  readonly panner: PannerNode
  readonly analyser: AnalyserNode
  /** ресинтез голоса эффекта */
  readonly voice: VoiceFx
  readonly voiceEffect: string
  readonly voiceOptions: { pitch: number; space: number; strength: number }
  private artifact: GainNode
  private source: MediaElementAudioSourceNode
  private buf = new Float32Array(2048)

  constructor(video: HTMLVideoElement, m: Manifest) {
    this.ctx = new AudioContext()
    this.source = this.ctx.createMediaElementSource(video)
    this.artifact = this.ctx.createGain()
    this.panner = new PannerNode(this.ctx, {
      panningModel: 'HRTF',
      distanceModel: 'inverse',
      refDistance: m.audio.ref_distance_m,
      rolloffFactor: m.audio.rolloff,
      maxDistance: m.audio.max_distance_m,
    })
    this.analyser = this.ctx.createAnalyser()
    this.analyser.fftSize = 2048
    this.voice = createVoiceFx(this.ctx, m.effect.id, m.effect.params.audio_artifact, { pitch: m.effect.params.voice_pitch, space: m.effect.params.voice_space })
    this.voiceEffect = m.effect.id
    this.voiceOptions = { pitch: m.effect.params.voice_pitch ?? 0, space: m.effect.params.voice_space ?? 0, strength: m.effect.params.audio_artifact }
    this.source.connect(this.voice.input)
    this.voice.output.connect(this.artifact).connect(this.panner).connect(this.analyser).connect(this.ctx.destination)
  }

  resume() { return this.ctx.resume() }

  /** Отвод звука голограммы (как его слышит зритель) — для записи демо. */
  tap(node: AudioNode) { this.analyser.connect(node) }
  untap(node: AudioNode) { try { this.analyser.disconnect(node) } catch { /* уже отключён */ } }

  /** Источник — проектор, слушатель — камера. Обе позиции в мировых координатах. */
  update(sourcePos: THREE.Vector3, camera: THREE.Camera, glitching: boolean, audioArtifact: number) {
    const t = this.ctx.currentTime
    this.panner.positionX.setTargetAtTime(sourcePos.x, t, 0.02)
    this.panner.positionY.setTargetAtTime(sourcePos.y, t, 0.02)
    this.panner.positionZ.setTargetAtTime(sourcePos.z, t, 0.02)
    const l = this.ctx.listener
    const e = camera.matrixWorld.elements
    // позиция и ориентация слушателя из матрицы камеры: вперёд = −Z, вверх = +Y
    if (l.positionX) {
      l.positionX.setTargetAtTime(e[12], t, 0.02); l.positionY.setTargetAtTime(e[13], t, 0.02); l.positionZ.setTargetAtTime(e[14], t, 0.02)
      l.forwardX.setTargetAtTime(-e[8], t, 0.02); l.forwardY.setTargetAtTime(-e[9], t, 0.02); l.forwardZ.setTargetAtTime(-e[10], t, 0.02)
      l.upX.setTargetAtTime(e[4], t, 0.02); l.upY.setTargetAtTime(e[5], t, 0.02); l.upZ.setTargetAtTime(e[6], t, 0.02)
    } else {
      l.setPosition(e[12], e[13], e[14])
      l.setOrientation(-e[8], -e[9], -e[10], e[4], e[5], e[6])
    }
    // дропаут синхронно со срывом картинки
    this.artifact.gain.setTargetAtTime(glitching ? 1 - 0.85 * audioArtifact : 1, t, 0.008)
  }

  /** Громкость на выходе графа (после панорамирования) — для проверок C3/C4. */
  rms(): number {
    this.analyser.getFloatTimeDomainData(this.buf)
    let s = 0
    for (const v of this.buf) s += v * v
    return Math.sqrt(s / this.buf.length)
  }
}

/** Тот же хеш, что в шейдере: срыв идёт в той же «тике», что и картинка. */
export function glitchActive(time: number, glitchRate: number): boolean {
  const tick = Math.floor(time * 12)
  const h = (x: number, y: number) => { const v = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return v - Math.floor(v) }
  let hits = 0
  for (let band = 0; band < 28; band++) if (h(band, tick) < glitchRate * 0.35) hits++
  return hits >= 2
}
