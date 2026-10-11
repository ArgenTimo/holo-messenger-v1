// Data lifetime (docs/09-security.md): once — one hour after the first view, days_7/days_30 — from the send time,
// deletion is physical, the record is kept 90 more days after the bundle is gone (complaint review). Studio drafts — one day.
// Plus leftovers after crashes: sources of failed jobs and work directories.
import { readdirSync } from 'node:fs'
import type { Store, MessageRecord } from './store'

const H = 3600_000, D = 24 * H
export const LIFE = { onceAfterView: H, onceUnviewed: 30 * D, draft: D, recordKeep: 90 * D, days_7: 7 * D, days_30: 30 * D }

/** When the bundle stops being available (ms) */
export function expiresAt(r: MessageRecord): number {
  const created = Date.parse(r.created_at)
  if (r.published === false) return created + LIFE.draft
  const sent = Date.parse(r.published_at ?? r.created_at)
  if (r.lifetime === 'once' && r.audience?.length) {
    // in a chat: lives until every recipient has viewed it, plus one hour after the last view
    const seen = Object.entries(r.viewers ?? {}).filter(([a]) => r.audience!.includes(a)).map(([, t]) => Date.parse(t))
    return seen.length >= r.audience.length ? Math.max(...seen) + LIFE.onceAfterView : sent + LIFE.onceUnviewed
  }
  if (r.lifetime === 'once') return r.first_viewed_at ? Date.parse(r.first_viewed_at) + LIFE.onceAfterView : sent + LIFE.onceUnviewed
  return sent + LIFE[r.lifetime]
}

export const isExpired = (r: MessageRecord, now = Date.now()) => now >= expiresAt(r)

/** A published message expired: files go, the record gets a mark. A draft goes entirely. */
export function expire(store: Store, r: MessageRecord, now = Date.now()) {
  if (r.published === false) return store.remove(r.id)
  store.purgeFiles(r.id)
  store.update(r.id, { deleted_at: new Date(now).toISOString() })
}

/**
 * Cleanup (at startup and every 10 minutes). busy(id) — being processed right now: leave it alone.
 */
export function sweep(store: Store, now = Date.now(), busy: (id: string) => boolean = () => false) {
  let expired = 0, drafts = 0, records = 0, leftovers = 0
  const ids = new Set<string>()
  for (const r of store.all()) {
    ids.add(r.id)
    if (busy(r.id) || r.status === 'queued' || r.status === 'processing') continue
    if (r.deleted_at) {
      if (now - Date.parse(r.deleted_at) >= LIFE.recordKeep) { store.remove(r.id); records++ }
      continue
    }
    if (isExpired(r, now)) {
      if (r.published === false) drafts++; else expired++
      expire(store, r, now)
      continue
    }
    // failed processing: there is no bundle and never will be — the source and work directory are no longer needed
    if (r.status === 'failed') { store.purgeFiles(r.id); leftovers++ }
  }
  // orphans: directories and sources without a record
  for (const name of readdirSync(store.bundlesDir)) {
    const id = name.replace(/\.work$/, '')
    if (!ids.has(id) && !busy(id)) { store.purgeFiles(id); leftovers++ }
  }
  for (const name of readdirSync(store.uploadsDir)) {
    const id = name.replace(/\.src$/, '')
    if (name.endsWith('.src') && !ids.has(id) && !busy(id)) { store.purgeFiles(id); leftovers++ }
  }
  return { expired, drafts, records, leftovers }
}
