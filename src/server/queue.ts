// Очередь. Задачи берут два вида воркеров (docs/mobile/07-scaling.md):
//  • локальный — в этом же процессе, по одной за раз (как было; выключается HOLO_LOCAL_WORKER=off);
//  • внешние — на любой машине с GPU, по API с токеном (internal-api.ts): берут задачу «в аренду» и продлевают её
//    пульсом; пропал пульс — задача возвращается в очередь. Мощности добавляются запуском ещё одного воркера.
import { existsSync, rmSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { processMessage } from '../worker/pipeline'
import type { Store } from './store'
import type { Quality } from '../shared/quality'

/** Задача у внешнего воркера: lease — пропуск на пульс и результат; until — когда аренда кончится без пульса */
export interface Lease { id: string; worker: string; lease: string; until: number }

export class Queue {
  private pending: string[] = []
  private busy = false
  private running?: { id: string; abort: AbortController }
  private remote = new Map<string, Lease>()

  /** Обработка закончилась (своя или внешнего воркера): беседы узнают, что голо готово (api-social) */
  onFinish?: (id: string, status: 'ready' | 'failed') => void

  constructor(private store: Store, private delayMs = 0, private opts: { local: boolean; leaseMs: number } = { local: true, leaseMs: 120_000 }) {}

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

  /** Идёт (здесь или у внешнего воркера) или ждёт в очереди — уборка такое не трогает */
  isBusy(id: string) { return this.running?.id === id || this.pending.includes(id) || this.remote.has(id) }

  /** Черновик больше не нужен (выбрали другое качество, режим, кадр): из очереди — сразу, идущий — прервать. */
  cancel(id: string): boolean {
    const i = this.pending.indexOf(id)
    if (i >= 0) { this.pending.splice(i, 1); return true }
    // у внешнего воркера: аренда снимается — его пульс получит 410 и он бросит работу
    if (this.remote.delete(id)) return true
    if (this.running?.id !== id) return false
    this.running.abort.abort()
    return true
  }

  private isUltra(id: string) { return this.store.read(id)?.quality === 'ultra' }

  /** «Ультра» идёт или ждёт — их на сервере одна за раз (до 30 минут на GPU) */
  ultraCount() { return [...(this.running ? [this.running.id] : []), ...this.pending, ...this.remote.keys()].filter((id) => this.isUltra(id)).length }

  /** Следующая задача: обычные — раньше ждущей «Ультра» (она и так считается до получаса) */
  private next(): string | undefined {
    const i = this.pending.findIndex((id) => !this.isUltra(id))
    return this.pending.splice(i >= 0 ? i : 0, 1)[0]
  }

  // ---------- внешние воркеры ----------

  /** Взять задачу, которую воркер умеет (по качеству); обычные — раньше «Ультра». Нет — undefined */
  claim(worker: string, qualities: Quality[], now = Date.now()): Lease | undefined {
    this.expireLeases(now)
    const can = (id: string) => qualities.includes(this.store.read(id)?.quality ?? 'standard')
    const i = this.pending.findIndex((id) => can(id) && !this.isUltra(id))
    const j = i >= 0 ? i : this.pending.findIndex(can)
    if (j < 0) return undefined
    const [id] = this.pending.splice(j, 1)
    const lease: Lease = { id, worker, lease: randomBytes(16).toString('hex'), until: now + this.opts.leaseMs }
    this.remote.set(id, lease)
    this.store.update(id, { status: 'processing', progress: 0 })
    return lease
  }

  /** Чья аренда: ok — его; gone — задачи больше нет (отменили, удалили); stolen — аренда истекла и ушла другому */
  private check(id: string, lease: string): 'ok' | 'gone' | 'stolen' {
    const l = this.remote.get(id)
    if (l && l.lease === lease) return 'ok'
    const r = this.store.read(id)
    return !r || r.status === 'failed' || r.status === 'ready' ? 'gone' : 'stolen'
  }

  /** Пульс с прогрессом — продлевает аренду */
  heartbeat(id: string, lease: string, progress: number, now = Date.now()) {
    this.expireLeases(now)
    const c = this.check(id, lease)
    if (c !== 'ok') return c
    this.remote.get(id)!.until = now + this.opts.leaseMs
    if (Number.isFinite(progress)) this.store.update(id, { progress: Math.round(Math.min(0.99, Math.max(0, progress)) * 100) / 100 })
    return c
  }

  /** Результат принят (бандл уже на месте) */
  complete(id: string, lease: string) {
    const c = this.check(id, lease)
    if (c !== 'ok') return c
    this.remote.delete(id)
    this.store.update(id, { status: 'ready', progress: 1 })
    rmSync(this.store.sourcePath(id), { force: true })
    this.onFinish?.(id, 'ready')
    return c
  }

  fail(id: string, lease: string, message: string) {
    const c = this.check(id, lease)
    if (c !== 'ok') return c
    this.remote.delete(id)
    this.store.update(id, { status: 'failed', ...humanReason(new Error(message)) })
    rmSync(this.store.sourcePath(id), { force: true })
    this.onFinish?.(id, 'failed')
    return c
  }

  /** Проверить аренду (для выдачи исходника и приёма результата) */
  owns(id: string, lease: string) { return this.check(id, lease) === 'ok' }

  /** Аренды без пульса — задачи обратно в начало очереди (их уже ждали) */
  expireLeases(now = Date.now()) {
    for (const [id, l] of this.remote) {
      if (l.until > now) continue
      this.remote.delete(id)
      const r = this.store.read(id)
      if (r?.status === 'processing') {
        console.warn(`[queue] ${id}: воркер ${l.worker} пропал — задача снова в очереди`)
        this.store.update(id, { status: 'queued', progress: 0 })
        this.pending.unshift(id)
        this.kick()
      }
    }
  }

  private kick() {
    if (!this.opts.local) return // только внешние воркеры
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
        { id, sourcePath: this.store.sourcePath(id), outDir: this.store.bundleDir(id), mode: rec.mode, effect: rec.effect, heightM: rec.height_m, quality: rec.quality, frameZoom: rec.frame_zoom, subject: rec.subject, signal: abort.signal },
        (p) => { if (p - last >= 0.05 || p === 1) { last = p; this.store.update(id, { progress: Math.round(p * 100) / 100 }) } },
      )
      this.store.update(id, { status: 'ready', progress: 1 })
      this.onFinish?.(id, 'ready')
    } catch (e) {
      if (abort.signal.aborted) return void this.store.update(id, { status: 'failed', reason: CANCELLED, reason_code: 'cancelled' })
      console.error(`[worker] ${id}: ${(e as Error).message}`)
      this.store.update(id, { status: 'failed', ...humanReason(e as Error) })
      this.onFinish?.(id, 'failed')
    } finally {
      this.running = undefined
      rmSync(this.store.sourcePath(id), { force: true })
    }
  }
}

export const CANCELLED = 'черновик отменён'

/** Причина для человека: код (текст выбирает страница на его языке) и русский текст — для журнала и старых клиентов */
export function humanReason(e: Error): { reason: string; reason_code: string } {
  const m = e.message
  const code = /^в записи нет звука/.test(m) ? 'no_audio' : /^(в файле нет видео|файл не похож на видео)/.test(m) ? 'not_video'
    : /^длительность/.test(m) ? 'duration' : /^слишком большое/.test(m) ? 'too_large' : null
  return code ? { reason: m, reason_code: code } : { reason: 'не удалось обработать видео, попробуйте записать ещё раз', reason_code: 'failed' }
}
