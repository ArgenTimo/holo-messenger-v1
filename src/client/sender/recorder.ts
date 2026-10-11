// Circle recording: camera + microphone → MediaRecorder (docs/04).
export const MIN_S = 5
export const MAX_S = 30

export class NoAudioError extends Error {
  constructor() { super('Cannot record without a microphone: a message without a voice is just a GIF. Allow microphone access.') }
}

export async function openCamera(facing: 'user' | 'environment'): Promise<MediaStream> {
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: facing, width: { ideal: 720 }, height: { ideal: 1280 } },
    audio: { echoCancellation: true, noiseSuppression: true },
  })
  // Sound is required: recording does not start rather than producing a silent video (A1)
  if (!stream.getAudioTracks().some((t) => t.readyState === 'live' && t.enabled)) {
    stream.getTracks().forEach((t) => t.stop())
    throw new NoAudioError()
  }
  return stream
}

export function pickMime(): string {
  const candidates = ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus', 'video/webm', 'video/mp4;codecs=avc1,mp4a', 'video/mp4']
  return candidates.find((m) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m)) ?? ''
}

export interface Recording { blob: Blob; seconds: number; mime: string }

export class CircleRecorder {
  private rec?: MediaRecorder
  private chunks: Blob[] = []
  private t0 = 0
  private timer = 0

  constructor(private onTick: (seconds: number) => void, private onAutoStop: () => void) {}

  get recording() { return this.rec?.state === 'recording' }

  start(stream: MediaStream) {
    if (!stream.getAudioTracks().length) throw new NoAudioError()
    const mime = pickMime()
    this.chunks = []
    this.rec = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 2_500_000, audioBitsPerSecond: 96_000 } : undefined)
    this.rec.ondataavailable = (e) => { if (e.data.size) this.chunks.push(e.data) }
    this.rec.start(250)
    this.t0 = performance.now()
    this.timer = window.setInterval(() => {
      const s = (performance.now() - this.t0) / 1000
      this.onTick(s)
      if (s >= MAX_S) this.onAutoStop()
    }, 100)
  }

  stop(): Promise<Recording> {
    const rec = this.rec!
    clearInterval(this.timer)
    const seconds = (performance.now() - this.t0) / 1000
    return new Promise((resolve) => {
      rec.onstop = () => resolve({ blob: new Blob(this.chunks, { type: rec.mimeType || 'video/webm' }), seconds, mime: rec.mimeType })
      rec.stop()
    })
  }
}
