// Queue. Jobs are taken by two kinds of workers (docs/mobile/07-scaling.md):
//  • local — in this same process, one at a time (as before; turned off with HOLO_LOCAL_WORKER=off);
//  • external — on any GPU machine, via the token API (internal-api.ts): they "lease" a job and extend it
//    with a heartbeat; no heartbeat — the job returns to the queue. Capacity grows by starting one more worker.
import { existsSync, rmSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { processMessage } from '../worker/pipeline'
import type { Store } from './store'
import type { Quality } from '../shared/quality'

/** A job held by an external worker: lease — the pass for heartbeats and the result; until — when the lease ends without a heartbeat */
export interface Lease { id: string; worker: string; lease: string; until: number }

export class Queue {
  private pending: string[] = []
  private busy = false
  private running?: { id: string; abort: AbortController }
  private remote = new Map<string, Lease>()

  /** Processing finished (local or external worker): chats learn the holo is ready (api-social) */
  onFinish?: (id: string, status: 'ready' | 'failed') => void

  constructor(private store: Store, private delayMs = 0, private opts: { local: boolean; leaseMs: number } = { local: true, leaseMs: 120_000 }) {}

  /** After a restart: everything that was processing has lost its processing — failed rather than processing forever (A3). */
  recover() {
    for (const r of this.store.all()) {
      if (r.status === 'processing') {
        // The server crashed mid-processing. A sent message is finished (the source is still on disk) —
        // once: if processing itself crashes the machine, there is no restart loop. A studio draft is not: the person is gone.
        const retry = r.published !== false && (r.recovered ?? 0) < 1 && existsSync(this.store.sourcePath(r.id))
        if (retry) {
          rmSync(`${this.store.bundleDir(r.id)}.work`, { recursive: true, force: true })
          this.store.update(r.id, { status: 'queued', progress: 0, recovered: (r.recovered ?? 0) + 1 })
          this.pending.push(r.id)
          console.warn(`[worker] ${r.id}: processing was interrupted by a crash — restarting`)
        } else {
          this.store.update(r.id, { status: 'failed', reason: 'processing was interrupted, record the message again', reason_code: 'interrupted' })
          this.store.purgeFiles(r.id)
        }
      }
      else if (r.status === 'queued') {
        if (existsSync(this.store.sourcePath(r.id))) this.pending.push(r.id)
        else this.store.update(r.id, { status: 'failed', reason: 'the source video was lost, record the message again', reason_code: 'source_lost' })
      }
    }
    this.kick()
  }

  push(id: string) {
    this.pending.push(id)
    this.kick()
  }

  /** Running (here or at an external worker) or waiting in the queue — cleanup leaves it alone */
  isBusy(id: string) { return this.running?.id === id || this.pending.includes(id) || this.remote.has(id) }

  /** The draft is no longer needed (another quality, mode or framing was picked): drop it from the queue, abort it if running. */
  cancel(id: string): boolean {
    const i = this.pending.indexOf(id)
    if (i >= 0) { this.pending.splice(i, 1); return true }
    // at an external worker: the lease is dropped — its heartbeat gets 410 and it abandons the work
    if (this.remote.delete(id)) return true
    if (this.running?.id !== id) return false
    this.running.abort.abort()
    return true
  }

  private isUltra(id: string) { return this.store.read(id)?.quality === 'ultra' }

  /** An "Ultra" is running or waiting — one at a time per server (up to 30 minutes of GPU) */
  ultraCount() { return [...(this.running ? [this.running.id] : []), ...this.pending, ...this.remote.keys()].filter((id) => this.isUltra(id)).length }

  /** Next job: regular ones go before a waiting "Ultra" (it takes up to half an hour anyway) */
  private next(): string | undefined {
    const i = this.pending.findIndex((id) => !this.isUltra(id))
    return this.pending.splice(i >= 0 ? i : 0, 1)[0]
  }

  // ---------- external workers ----------

  /** Take a job the worker can do (by quality); regular ones before "Ultra". None — undefined */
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

  /** Whose lease: ok — theirs; gone — the job no longer exists (cancelled, deleted); stolen — the lease expired and went to another */
  private check(id: string, lease: string): 'ok' | 'gone' | 'stolen' {
    const l = this.remote.get(id)
    if (l && l.lease === lease) return 'ok'
    const r = this.store.read(id)
    return !r || r.status === 'failed' || r.status === 'ready' ? 'gone' : 'stolen'
  }

  /** A heartbeat with progress — extends the lease */
  heartbeat(id: string, lease: string, progress: number, now = Date.now()) {
    this.expireLeases(now)
    const c = this.check(id, lease)
    if (c !== 'ok') return c
    this.remote.get(id)!.until = now + this.opts.leaseMs
    if (Number.isFinite(progress)) this.store.update(id, { progress: Math.round(Math.min(0.99, Math.max(0, progress)) * 100) / 100 })
    return c
  }

  /** Result accepted (the bundle is already in place) */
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

  /** Check the lease (for serving the source and accepting the result) */
  owns(id: string, lease: string) { return this.check(id, lease) === 'ok' }

  /** Leases without a heartbeat — jobs go back to the front of the queue (they already waited) */
  expireLeases(now = Date.now()) {
    for (const [id, l] of this.remote) {
      if (l.until > now) continue
      this.remote.delete(id)
      const r = this.store.read(id)
      if (r?.status === 'processing') {
        console.warn(`[queue] ${id}: worker ${l.worker} disappeared — the job is back in the queue`)
        this.store.update(id, { status: 'queued', progress: 0 })
        this.pending.unshift(id)
        this.kick()
      }
    }
  }

  private kick() {
    if (!this.opts.local) return // external workers only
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
      if (this.delayMs) await new Promise((r, j) => { // artificially slow worker (A2)
        const t = setTimeout(r, this.delayMs)
        abort.signal.addEventListener('abort', () => { clearTimeout(t); j(new Error('cancelled')) })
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

export const CANCELLED = 'draft cancelled'

/** Reason for a person: a code (the page picks the text in their language) and an English text — for the log and old clients */
export function humanReason(e: Error): { reason: string; reason_code: string } {
  const m = e.message
  // messages thrown by the pipeline (src/worker/pipeline.ts)
  const code = /^no audio in the recording/.test(m) ? 'no_audio' : /^(no video in the file|file does not look like a video)/.test(m) ? 'not_video'
    : /^duration /.test(m) ? 'duration' : /^resolution too large/.test(m) ? 'too_large' : null
  return code ? { reason: m, reason_code: code } : { reason: 'could not process the video, try recording again', reason_code: 'failed' }
}
