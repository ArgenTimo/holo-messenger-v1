// Sound per docs/06: a PannerNode at the projector position, inverse, HRTF. The voice goes through effect resynthesis (audio/voice-fx),
// dropouts in sync with picture tears — a Gain on the same graph.
import type * as THREE from 'three'
import type { Manifest } from '../../shared/manifest'
import { createVoiceFx, type VoiceFx } from '../audio/voice-fx'

export class SpatialAudio {
  readonly ctx: AudioContext
  readonly panner: PannerNode
  readonly analyser: AnalyserNode
  /** effect voice resynthesis */
  readonly voice: VoiceFx
  readonly voiceEffect: string
  readonly voiceOptions: { pitch: number; space: number; strength: number }
  private artifact: GainNode
  /** the very end of the graph: mute and the start "gate" (silent until the picture is on screen) */
  private master: GainNode
  private gateOpen = true
  private mutedFlag = false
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
    this.master = this.ctx.createGain()
    this.source.connect(this.voice.input)
    // the analyser stays before the master gain: a screen video and the checks hear the hologram even when it is muted
    this.voice.output.connect(this.artifact).connect(this.panner).connect(this.analyser).connect(this.master).connect(this.ctx.destination)
  }

  get muted() { return this.mutedFlag }
  /** The person's mute button */
  setMuted(m: boolean) { this.mutedFlag = m; this.applyMaster() }
  /** Closed — silent (the video already plays to unlock sound, the scene is not on screen yet); open — with a short fade-in */
  setGate(open: boolean) { this.gateOpen = open; this.applyMaster() }
  private applyMaster() {
    const on = this.gateOpen && !this.mutedFlag
    this.master.gain.cancelScheduledValues(this.ctx.currentTime)
    this.master.gain.setTargetAtTime(on ? 1 : 0, this.ctx.currentTime, on ? 0.05 : 0.005)
  }

  resume() { return this.ctx.resume() }

  /** A tap of the hologram sound (as the viewer hears it) — for demo recording. */
  tap(node: AudioNode) { this.analyser.connect(node) }
  untap(node: AudioNode) { try { this.analyser.disconnect(node) } catch { /* already disconnected */ } }

  /** The source is the projector, the listener is the camera. Both positions in world coordinates. */
  update(sourcePos: THREE.Vector3, camera: THREE.Camera, glitching: boolean, audioArtifact: number) {
    const t = this.ctx.currentTime
    this.panner.positionX.setTargetAtTime(sourcePos.x, t, 0.02)
    this.panner.positionY.setTargetAtTime(sourcePos.y, t, 0.02)
    this.panner.positionZ.setTargetAtTime(sourcePos.z, t, 0.02)
    const l = this.ctx.listener
    const e = camera.matrixWorld.elements
    // listener position and orientation from the camera matrix: forward = −Z, up = +Y
    if (l.positionX) {
      l.positionX.setTargetAtTime(e[12], t, 0.02); l.positionY.setTargetAtTime(e[13], t, 0.02); l.positionZ.setTargetAtTime(e[14], t, 0.02)
      l.forwardX.setTargetAtTime(-e[8], t, 0.02); l.forwardY.setTargetAtTime(-e[9], t, 0.02); l.forwardZ.setTargetAtTime(-e[10], t, 0.02)
      l.upX.setTargetAtTime(e[4], t, 0.02); l.upY.setTargetAtTime(e[5], t, 0.02); l.upZ.setTargetAtTime(e[6], t, 0.02)
    } else {
      l.setPosition(e[12], e[13], e[14])
      l.setOrientation(-e[8], -e[9], -e[10], e[4], e[5], e[6])
    }
    // a dropout in sync with a picture tear
    this.artifact.gain.setTargetAtTime(glitching ? 1 - 0.85 * audioArtifact : 1, t, 0.008)
  }

  /** Loudness at the graph output (after panning) — for checks C3/C4. */
  rms(): number {
    this.analyser.getFloatTimeDomainData(this.buf)
    let s = 0
    for (const v of this.buf) s += v * v
    return Math.sqrt(s / this.buf.length)
  }
}

/** The same hash as in the shader: a tear happens on the same "tick" as the picture. */
export function glitchActive(time: number, glitchRate: number): boolean {
  const tick = Math.floor(time * 12)
  const h = (x: number, y: number) => { const v = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return v - Math.floor(v) }
  let hits = 0
  for (let band = 0; band < 28; band++) if (h(band, tick) < glitchRate * 0.35) hits++
  return hits >= 2
}
