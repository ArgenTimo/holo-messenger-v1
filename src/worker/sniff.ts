import { openSync, readSync, closeSync } from 'node:fs'

export type Container = 'webm' | 'mp4'

/**
 * Type by content, not by extension or header (docs/09).
 * Only the two containers MediaRecorder produces are known: Matroska/WebM (EBML) and ISO BMFF (ftyp).
 * Everything else, including HLS playlists and concat lists that ffmpeg would happily "open", is rejected.
 */
export function sniffContainer(path: string): Container | null {
  const fd = openSync(path, 'r')
  try {
    const b = Buffer.alloc(12)
    const n = readSync(fd, b, 0, 12, 0)
    if (n >= 4 && b.readUInt32BE(0) === 0x1a45dfa3) return 'webm'
    if (n >= 12 && b.toString('latin1', 4, 8) === 'ftyp') return 'mp4'
    return null
  } finally {
    closeSync(fd)
  }
}

/** ffmpeg/ffprobe input arguments for an untrusted file: explicit demuxer, local file only. */
export function untrustedInput(path: string, c: Container): string[] {
  return ['-protocol_whitelist', 'file', '-f', c === 'webm' ? 'matroska' : 'mov', '-i', path]
}

/** Same for decoding: headers are not trusted, so time and frame size are capped at the input. */
export function untrustedDecodeInput(path: string, c: Container, maxSeconds: number): string[] {
  return ['-max_pixels', String(4096 * 4096), '-t', String(maxSeconds), ...untrustedInput(path, c)]
}
