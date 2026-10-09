// Звук docs/06: PannerNode в позиции проектора, inverse, HRTF; артефакты эффекта — Biquad + Gain на том же графе.
import type * as THREE from 'three'
import type { Manifest } from '../../shared/manifest'

export class SpatialAudio {
  readonly ctx: AudioContext
  readonly panner: PannerNode
  readonly analyser: AnalyserNode
  private filter: BiquadFilterNode
  private artifact: GainNode
  private source: MediaElementAudioSourceNode
  private buf = new Float32Array(2048)

  constructor(video: HTMLVideoElement, m: Manifest) {
    this.ctx = new AudioContext()
    this.source = this.ctx.createMediaElementSource(video)
    this.filter = this.ctx.createBiquadFilter()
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
    const fx = m.effect.id
    const a = m.effect.params.audio_artifact
    // характер эффекта в звуке
    if (fx === 'vhs') { this.filter.type = 'lowpass'; this.filter.frequency.value = 5200 - 2500 * a }
    else if (fx === 'demon') { this.filter.type = 'lowshelf'; this.filter.frequency.value = 180; this.filter.gain.value = 9 * a }
    else if (fx === 'ghost') { this.filter.type = 'highpass'; this.filter.frequency.value = 120 + 500 * a }
    else if (fx === 'clean') { this.filter.type = 'allpass' }
    else { this.filter.type = 'peaking'; this.filter.frequency.value = 2400; this.filter.Q.value = 1.2; this.filter.gain.value = 4 * a }
    this.source.connect(this.filter).connect(this.artifact).connect(this.panner).connect(this.analyser).connect(this.ctx.destination)
  }

  resume() { return this.ctx.resume() }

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
