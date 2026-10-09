// Очередь в том же процессе, по одной задаче за раз (docs/02: «воркер может быть процессом рядом с API»).
import { existsSync } from 'node:fs'
import { processMessage } from '../worker/pipeline'
import type { Store } from './store'

export class Queue {
  private pending: string[] = []
  private busy = false

  constructor(private store: Store, private delayMs = 0) {}

  /** После рестарта: всё, что было в processing, обработку уже потеряло — failed, а не вечный processing (A3). */
  recover() {
    for (const r of this.store.all()) {
      if (r.status === 'processing') this.store.update(r.id, { status: 'failed', reason: 'обработка прервалась, запишите сообщение ещё раз' })
      else if (r.status === 'queued') {
        if (existsSync(this.store.sourcePath(r.id))) this.pending.push(r.id)
        else this.store.update(r.id, { status: 'failed', reason: 'исходное видео потеряно, запишите сообщение ещё раз' })
      }
    }
    this.kick()
  }

  push(id: string) {
    this.pending.push(id)
    this.kick()
  }

  private kick() {
    if (this.busy) return
    const id = this.pending.shift()
    if (!id) return
    this.busy = true
    this.runOne(id).finally(() => { this.busy = false; this.kick() })
  }

  private async runOne(id: string) {
    const rec = this.store.read(id)
    if (!rec) return
    this.store.update(id, { status: 'processing', progress: 0 })
    try {
      if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs)) // искусственно медленный воркер (A2)
      let last = 0
      await processMessage(
        { id, sourcePath: this.store.sourcePath(id), outDir: this.store.bundleDir(id), mode: rec.mode, effect: rec.effect, heightM: rec.height_m, quality: rec.quality },
        (p) => { if (p - last >= 0.05 || p === 1) { last = p; this.store.update(id, { progress: Math.round(p * 100) / 100 }) } },
      )
      this.store.update(id, { status: 'ready', progress: 1 })
    } catch (e) {
      console.error(`[worker] ${id}: ${(e as Error).message}`)
      this.store.update(id, { status: 'failed', reason: humanReason(e as Error) })
    }
  }
}

function humanReason(e: Error): string {
  const m = e.message
  if (/^(в записи нет звука|в файле нет видео|файл не похож на видео|длительность|слишком большое)/.test(m)) return m
  return 'не удалось обработать видео, попробуйте записать ещё раз'
}
