// Demo recording while viewing: the picture is the canvas that already has the background (camera) and the hologram;
// the sound is the hologram as the viewer hears it (after panning), plus the microphone.
import type { SpatialAudio } from './audio'
import { afterFrame } from './frame-hook'

/** Caption in the corner of the clip: clips go to social networks and people find the service by it (2026-10-09, virality) */
export interface Watermark { title: string; url: string }

export function pickRecordMime(): string {
  const c = ['video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
  return c.find((m) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m)) ?? ''
}

export interface DemoResult { blob: Blob; file: File; withMic: boolean; seconds: number }

export class DemoRecorder {
  private rec?: MediaRecorder
  private chunks: Blob[] = []
  private mic?: MediaStream
  private micNode?: MediaStreamAudioSourceNode
  private dest?: MediaStreamAudioDestinationNode
  private t0 = 0
  private unhook?: () => void
  /** the canvas being recorded: scene frame + caption (tests/e2e/demo-record.e2e.ts) */
  readonly canvas = document.createElement('canvas')
  withMic = false

  constructor(private audio: SpatialAudio, private mark?: Watermark) {}

  /** Scene frame → recording canvas, caption on top. Called right after a frame is rendered (frame-hook). */
  private compose(src: HTMLCanvasElement) {
    const c = this.canvas
    if (!src.width || !src.height) return
    if (c.width !== src.width || c.height !== src.height) { c.width = src.width; c.height = src.height }
    const g = c.getContext('2d')!
    g.drawImage(src, 0, 0)
    if (!this.mark) return
    const s = Math.max(12, Math.round(c.width * 0.034)) // from the frame width: phone in portrait or landscape
    const x = Math.round(s * 1.1), y = c.height - Math.round(s * 1.2)
    g.save()
    g.textBaseline = 'alphabetic'
    g.shadowColor = 'rgba(94, 200, 255, 0.9)'
    g.shadowBlur = s * 0.6
    g.fillStyle = 'rgba(255, 255, 255, 0.92)'
    g.font = `600 ${s}px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`
    g.fillText(`◉ ${this.mark.title}`, x, y - s * 1.15)
    g.font = `${Math.round(s * 0.8)}px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`
    g.fillStyle = 'rgba(200, 236, 255, 0.85)'
    g.fillText(this.mark.url, x, y)
    g.restore()
  }

  get active() { return this.rec?.state === 'recording' }

  async start(canvas: HTMLCanvasElement, fps = 30) {
    const ctx = this.audio.ctx
    this.dest = ctx.createMediaStreamDestination()
    this.audio.tap(this.dest)
    try {
      // echo cancellation removes the hologram sound from the speaker out of the mic — it goes into the recording directly anyway
      this.mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } })
      this.micNode = ctx.createMediaStreamSource(this.mic)
      this.micNode.connect(this.dest)
      this.withMic = this.mic.getAudioTracks().length > 0
    } catch {
      this.withMic = false // without a microphone record the hologram — better than not recording
    }
    // we record not the scene canvas itself but a captioned copy — copied right after each frame
    this.compose(canvas)
    this.unhook = afterFrame(() => this.compose(canvas))
    const video = this.canvas.captureStream(fps)
    const stream = new MediaStream([...video.getVideoTracks(), ...this.dest.stream.getAudioTracks()])
    const mime = pickRecordMime()
    this.chunks = []
    this.rec = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 6_000_000, audioBitsPerSecond: 128_000 } : undefined)
    this.rec.ondataavailable = (e) => { if (e.data.size) this.chunks.push(e.data) }
    this.rec.start(500)
    this.t0 = performance.now()
  }

  stop(): Promise<DemoResult> {
    const rec = this.rec!
    return new Promise((resolve) => {
      rec.onstop = () => {
        const type = rec.mimeType || 'video/webm'
        const blob = new Blob(this.chunks, { type })
        const ext = type.includes('mp4') ? 'mp4' : 'webm'
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
        this.cleanup()
        resolve({ blob, file: new File([blob], `holo-demo-${stamp}.${ext}`, { type }), withMic: this.withMic, seconds: (performance.now() - this.t0) / 1000 })
      }
      rec.stop()
      rec.stream.getVideoTracks().forEach((t) => t.stop())
    })
  }

  private cleanup() {
    this.unhook?.()
    this.micNode?.disconnect()
    this.mic?.getTracks().forEach((t) => t.stop())
    if (this.dest) this.audio.untap(this.dest)
    this.mic = this.micNode = this.dest = undefined
  }
}
