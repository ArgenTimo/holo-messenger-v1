// Жизнь данных (docs/09-security.md): once — час после первого просмотра, days_7/days_30 — по сроку от отправки,
// удаление физическое, запись — ещё 90 дней после удаления бандла (разбор жалоб). Черновики студии — сутки.
// Плюс мусор после сбоев: исходники неудачных обработок и рабочие каталоги.
import { readdirSync } from 'node:fs'
import type { Store, MessageRecord } from './store'

const H = 3600_000, D = 24 * H
export const LIFE = { onceAfterView: H, onceUnviewed: 30 * D, draft: D, recordKeep: 90 * D, days_7: 7 * D, days_30: 30 * D }

/** Когда бандл перестаёт быть доступным (мс) */
export function expiresAt(r: MessageRecord): number {
  const created = Date.parse(r.created_at)
  if (r.published === false) return created + LIFE.draft
  const sent = Date.parse(r.published_at ?? r.created_at)
  if (r.lifetime === 'once' && r.audience?.length) {
    // в беседе: живёт, пока не посмотрели все получатели, и ещё час после последнего
    const seen = Object.entries(r.viewers ?? {}).filter(([a]) => r.audience!.includes(a)).map(([, t]) => Date.parse(t))
    return seen.length >= r.audience.length ? Math.max(...seen) + LIFE.onceAfterView : sent + LIFE.onceUnviewed
  }
  if (r.lifetime === 'once') return r.first_viewed_at ? Date.parse(r.first_viewed_at) + LIFE.onceAfterView : sent + LIFE.onceUnviewed
  return sent + LIFE[r.lifetime]
}

export const isExpired = (r: MessageRecord, now = Date.now()) => now >= expiresAt(r)

/** Истекло опубликованное: файлы — прочь, запись — с отметкой. Черновик — целиком. */
export function expire(store: Store, r: MessageRecord, now = Date.now()) {
  if (r.published === false) return store.remove(r.id)
  store.purgeFiles(r.id)
  store.update(r.id, { deleted_at: new Date(now).toISOString() })
}

/**
 * Уборка (при старте и раз в 10 минут). busy(id) — обрабатывается сейчас: не трогаем.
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
    // неудачная обработка: бандла нет и не будет — исходник и рабочий каталог больше не нужны
    if (r.status === 'failed') { store.purgeFiles(r.id); leftovers++ }
  }
  // осиротевшее: каталоги и исходники без записи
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
