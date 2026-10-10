// Очередь в том же процессе, по одной задаче за раз (docs/02: «воркер может быть процессом рядом с API»).
import { existsSync, rmSync } from 'node:fs'
import { processMessage } from '../worker/pipeline'
import type { Store } from './store'

export class Queue {
  private pending: string[] = []
  private busy = false
  private running?: { id: string; abort: AbortController }

  constructor(private store: Store, private delayMs = 0) {}

  /** После рестарта: всё, что было в processing, обработку уже потеряло — failed, а не вечный processing (A3). */
  recover() {
    for (const r of this.store.all()) {
      if (r.status === 'processing') {
        // Сбой сервера посреди обработки. Отправленное сообщение доделываем (исходник ещё на диске) —
        // один раз: если обработка сама роняет машину, круга перезапусков не будет. Черновик студии — нет: человек ушёл.
        const retry = r.published !== false && (r.recovered ?? 0) < 1 && existsSync(this.store.sourcePath(r.id))
        if (retry) {
          rmSync(`${this.store.bundleDir(r.id)}.work`, { recursive: true, force: true })
          this.store.update(r.id, { status: 'queued', progress: 0, recovered: (r.recovered ?? 0) + 1 })
          this.pending.push(r.id)
          console.warn(`[worker] ${r.id}: обработка прервалась сбоем — заново`)
        } else {
          this.store.update(r.id, { status: 'failed', reason: 'обработка прервалась, запишите сообщение ещё раз', reason_code: 'interrupted' })
          this.store.purgeFiles(r.id)
        }
      }
      else if (r.status === 'queued') {
        if (existsSync(this.store.sourcePath(r.id))) this.pending.push(r.id)
        else this.store.update(r.id, { status: 'failed', reason: 'исходное видео потеряно, запишите сообщение ещё раз', reason_code: 'source_lost' })
      }
    }
    this.kick()
  }

  push(id: string) {
    this.pending.push(id)
    this.kick()
  }

  /** Идёт или ждёт в очереди — уборка такое не трогает */
  isBusy(id: string) { return this.running?.id === id || this.pending.includes(id) }

  /** Черновик больше не нужен (выбрали другое качество, режим, кадр): из очереди — сразу, идущий — прервать. */
  cancel(id: string): boolean {
    const i = this.pending.indexOf(id)
    if (i >= 0) { this.pending.splice(i, 1); return true }
    if (this.running?.id !== id) return false
    this.running.abort.abort()
    return true
  }

  private isUltra(id: string) { return this.store.read(id)?.quality === 'ultra' }

  /** «Ультра» идёт или ждёт — их на сервере одна за раз (до 30 минут на GPU) */
  ultraCount() { return [...(this.running ? [this.running.id] : []), ...this.pending].filter((id) => this.isUltra(id)).length }

  /** Следующая задача: обычные — раньше ждущей «Ультра» (она и так считается до получаса) */
  private next(): string | undefined {
    const i = this.pending.findIndex((id) => !this.isUltra(id))
    return this.pending.splice(i >= 0 ? i : 0, 1)[0]
  }

  private kick() {
    if (this.busy) return
    const id = this.next()
    if (!id) return
    this.busy = true
    this.runOne(id).finally(() => { this.busy = false; this.kick() })
  }

  private async runOne(id: string) {
    const rec = this.store.read(id)
    if (!rec) return
    this.store.update(id, { status: 'processing', progress: 0 })
    const abort = new AbortController()
    this.running = { id, abort }
    try {
      if (this.delayMs) await new Promise((r, j) => { // искусственно медленный воркер (A2)
        const t = setTimeout(r, this.delayMs)
        abort.signal.addEventListener('abort', () => { clearTimeout(t); j(new Error('отменено')) })
      })
      let last = 0
      await processMessage(
        { id, sourcePath: this.store.sourcePath(id), outDir: this.store.bundleDir(id), mode: rec.mode, effect: rec.effect, heightM: rec.height_m, quality: rec.quality, frameZoom: rec.frame_zoom, signal: abort.signal },
        (p) => { if (p - last >= 0.05 || p === 1) { last = p; this.store.update(id, { progress: Math.round(p * 100) / 100 }) } },
      )
      this.store.update(id, { status: 'ready', progress: 1 })
    } catch (e) {
      if (abort.signal.aborted) return void this.store.update(id, { status: 'failed', reason: CANCELLED, reason_code: 'cancelled' })
      console.error(`[worker] ${id}: ${(e as Error).message}`)
      this.store.update(id, { status: 'failed', ...humanReason(e as Error) })
    } finally {
      this.running = undefined
      rmSync(this.store.sourcePath(id), { force: true })
    }
  }
}

export const CANCELLED = 'черновик отменён'

/** Причина для человека: код (текст выбирает страница на его языке) и русский текст — для журнала и старых клиентов */
function humanReason(e: Error): { reason: string; reason_code: string } {
  const m = e.message
  const code = /^в записи нет звука/.test(m) ? 'no_audio' : /^(в файле нет видео|файл не похож на видео)/.test(m) ? 'not_video'
    : /^длительность/.test(m) ? 'duration' : /^слишком большое/.test(m) ? 'too_large' : null
  return code ? { reason: m, reason_code: code } : { reason: 'не удалось обработать видео, попробуйте записать ещё раз', reason_code: 'failed' }
}
