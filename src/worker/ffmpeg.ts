import { spawn } from 'node:child_process'

export interface RunOptions {
  onProgress?: (seconds: number) => void
  signal?: AbortSignal
}

/** Запуск ffmpeg/ffprobe. Ошибка — с хвостом stderr, без стектрейса наружу. */
export function run(cmd: 'ffmpeg' | 'ffprobe', args: string[], opts: RunOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const full = cmd === 'ffmpeg' ? ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', ...(opts.onProgress ? ['-progress', 'pipe:1'] : []), ...args] : args
    const p = spawn(cmd, full, { stdio: ['ignore', 'pipe', 'pipe'], signal: opts.signal })
    let out = ''
    let err = ''
    p.stdout.on('data', (d: Buffer) => {
      const s = d.toString()
      out += s
      if (opts.onProgress) {
        const m = [...s.matchAll(/out_time_us=(\d+)/g)].pop()
        if (m) opts.onProgress(Number(m[1]) / 1e6)
      }
    })
    p.stderr.on('data', (d: Buffer) => (err += d.toString()))
    p.on('error', reject)
    p.on('close', (code, sig) => {
      if (code === 0) resolve(out)
      else reject(new Error(`${cmd} завершился ${sig ? `сигналом ${sig}` : `с кодом ${code}`}: ${err.trim().split('\n').slice(-3).join(' | ')}`))
    })
  })
}

export interface ProbeInfo {
  formatName: string
  duration: number
  tags: Record<string, string>
  video?: { width: number; height: number; codec: string; profile?: string; pixFmt?: string; fps: number; duration?: number; tags: Record<string, string> }
  audio?: { codec: string; channels: number; sampleRate: number; bitRate?: number; tags: Record<string, string> }
}

export const probe = (path: string) => probeArgs([path])

/** ffprobe с произвольными аргументами входа (например, явный демуксер для недоверенного файла). */
export async function probeArgs(input: string[], opts: RunOptions = {}): Promise<ProbeInfo> {
  const json = JSON.parse(await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', ...input], opts))
  const v = json.streams?.find((s: any) => s.codec_type === 'video')
  const a = json.streams?.find((s: any) => s.codec_type === 'audio')
  const rate = (r?: string) => { const [n, d] = (r ?? '0/1').split('/').map(Number); return d ? n / d : 0 }
  return {
    formatName: json.format?.format_name ?? '',
    duration: Number(json.format?.duration ?? 0),
    tags: json.format?.tags ?? {},
    video: v && { width: v.width, height: v.height, codec: v.codec_name, profile: v.profile, pixFmt: v.pix_fmt, fps: rate(v.avg_frame_rate || v.r_frame_rate), duration: v.duration ? Number(v.duration) : undefined, tags: v.tags ?? {} },
    audio: a && { codec: a.codec_name, channels: a.channels, sampleRate: Number(a.sample_rate), bitRate: a.bit_rate ? Number(a.bit_rate) : undefined, tags: a.tags ?? {} },
  }
}

/**
 * Длительность, которой можно верить. MediaRecorder в Chrome пишет WebM без длительности в заголовке
 * (ffprobe отдаёт 0 или N/A) — тогда считаем по последней метке времени пакетов. Только демуксинг, без декодирования.
 */
export async function measureDuration(input: string[], info: ProbeInfo, opts: RunOptions = {}): Promise<number> {
  if (Number.isFinite(info.duration) && info.duration > 0) return info.duration
  const out = await run('ffprobe', ['-v', 'error', '-show_entries', 'packet=pts_time,duration_time', '-of', 'csv=p=0', ...input], opts)
  let end = 0
  for (const line of out.split('\n')) {
    const [pts, dur] = line.split(',').map(Number)
    if (Number.isFinite(pts)) end = Math.max(end, pts + (Number.isFinite(dur) ? dur : 0))
  }
  return end
}
