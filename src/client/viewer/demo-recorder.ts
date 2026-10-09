// Запись демо при просмотре: картинка — холст, на котором уже есть фон (камера) и голограмма;
// звук — голограмма в том виде, как её слышит зритель (после панорамирования), плюс микрофон.
import type { SpatialAudio } from './audio'
import { afterFrame } from './frame-hook'

/** Подпись в углу ролика: ролик уходит в соцсети — по ней находят сервис (2026-10-09, вирусность) */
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
  /** холст, который пишется: кадр сцены + подпись (tests/e2e/demo-record.e2e.ts) */
  readonly canvas = document.createElement('canvas')
  withMic = false

  constructor(private audio: SpatialAudio, private mark?: Watermark) {}

  /** Кадр сцены → холст записи, подпись поверх. Зовётся сразу после отрисовки кадра (frame-hook). */
  private compose(src: HTMLCanvasElement) {
    const c = this.canvas
    if (!src.width || !src.height) return
    if (c.width !== src.width || c.height !== src.height) { c.width = src.width; c.height = src.height }
    const g = c.getContext('2d')!
    g.drawImage(src, 0, 0)
    if (!this.mark) return
    const s = Math.max(12, Math.round(c.width * 0.034)) // от ширины кадра: телефон стоя и лёжа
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
      // эхоподавление вычитает из микрофона звук голограммы из динамика — он и так идёт в запись напрямую
      this.mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } })
      this.micNode = ctx.createMediaStreamSource(this.mic)
      this.micNode.connect(this.dest)
      this.withMic = this.mic.getAudioTracks().length > 0
    } catch {
      this.withMic = false // без микрофона пишем голограмму — лучше, чем не писать
    }
    // пишется не сам холст сцены, а копия с подписью — копируется сразу после каждого кадра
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
