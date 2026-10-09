import { openSync, readSync, closeSync } from 'node:fs'

export type Container = 'webm' | 'mp4'

/**
 * Тип по содержимому, а не по расширению и не по заголовку (docs/09).
 * Знаем только два контейнера, которые отдаёт MediaRecorder: Matroska/WebM (EBML) и ISO BMFF (ftyp).
 * Всё остальное — в том числе плейлисты HLS и concat-списки, которые ffmpeg охотно «откроет», — отказ.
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

/** Аргументы входа ffmpeg/ffprobe для недоверенного файла: демуксер задан явно, только локальный файл. */
export function untrustedInput(path: string, c: Container): string[] {
  return ['-protocol_whitelist', 'file', '-f', c === 'webm' ? 'matroska' : 'mov', '-i', path]
}

/** То же для декодирования: заголовкам не верим — режем время и размер кадра уже на входе. */
export function untrustedDecodeInput(path: string, c: Container, maxSeconds: number): string[] {
  return ['-max_pixels', String(4096 * 4096), '-t', String(maxSeconds), ...untrustedInput(path, c)]
}
