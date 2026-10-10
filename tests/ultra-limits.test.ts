import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { startServer, postForm, waitStatus, type RunningServer } from './helpers/server'
import { QUALITIES, QUALITY } from '../src/shared/quality'
import { Store } from '../src/server/store'
import { Queue } from '../src/server/queue'
import { PRESETS } from '../src/shared/effects'

// «Ультра» занимает единственную очередь GPU до 30 минут (проверка безопасности, 2026-10-10): из интернета ею
// можно было держать сервис занятым. Одна «Ультра» на сервер, 3 в сутки с адреса, обычные — вперёд ждущей «Ультра».
const video = () => ({ name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })

describe('«Ультра» не забирает сервис', () => {
  let s: RunningServer
  afterEach(async () => { await s?.stop() })
  const weights = () => {
    const w = mkdtempSync(join(mkdirSync('tests/.tmp', { recursive: true }) ?? 'tests/.tmp', 'w-'))
    for (const q of QUALITIES) writeFileSync(join(w, QUALITY[q].weights), '')
    return w
  }

  it('вторая «Ультра», пока первая не готова, — 429 ultra_busy (и из своей сети: это ёмкость, а не лимит адреса)', async () => {
    s = await startServer({ HOLO_WEIGHTS: weights(), HOLO_WORKER_DELAY_MS: '20000' })
    const a = await postForm(`${s.base}/api/v1/previews`, { mode: 'volumetric', quality: 'ultra' }, video())
    expect(a.status).toBe(202)
    const b = await postForm(`${s.base}/api/v1/previews`, { mode: 'volumetric', quality: 'ultra' }, video())
    expect(b.status).toBe(429)
    expect(b.json.code).toBe('ultra_busy')
    // обычное качество — как всегда
    expect((await postForm(`${s.base}/api/v1/previews`, { mode: 'volumetric', quality: 'max' }, video())).status).toBe(202)
  }, 60000)

  // гонка: проверка была при входе, а в очередь задача встаёт после проверки видео (ffprobe) —
  // одновременные запросы проходили оба (проверка безопасности, 2026-10-10)
  it('одновременные запросы «Ультра» — проходит ровно один', async () => {
    s = await startServer({ HOLO_WEIGHTS: weights(), HOLO_WORKER_DELAY_MS: '20000' })
    const rs = await Promise.all(Array.from({ length: 4 }, () => postForm(`${s.base}/api/v1/previews`, { mode: 'volumetric', quality: 'ultra' }, video())))
    expect(rs.map((r) => r.status).sort()).toEqual([202, 429, 429, 429])
  }, 60000)

  it('одновременные черновики с адреса — не больше лимита одновременных обработок', async () => {
    s = await startServer({ HOLO_WEIGHTS: weights(), HOLO_LIMIT_LAN: '1', HOLO_LIMIT_ACTIVE: '2', HOLO_WORKER_DELAY_MS: '20000' })
    const rs = await Promise.all(Array.from({ length: 5 }, () => postForm(`${s.base}/api/v1/previews`, { mode: 'flat' }, video())))
    expect(rs.filter((r) => r.status === 202)).toHaveLength(2)
    expect(rs.filter((r) => r.status === 429).every((r) => r.json.code === 'busy')).toBe(true)
  }, 60000)

  it('с одного адреса — не больше 3 «Ультра» в сутки', async () => {
    s = await startServer({ HOLO_WEIGHTS: weights(), HOLO_LIMIT_LAN: '1', HOLO_LIMIT_ACTIVE: '10', HOLO_LIMIT_ULTRA_DAY: '2' })
    for (let i = 0; i < 2; i++) {
      const r = await postForm(`${s.base}/api/v1/previews`, { mode: 'volumetric', quality: 'ultra' }, video())
      expect(r.status, `#${i}`).toBe(202)
      await waitStatus(s.base, r.json.id, (j) => j.status === 'ready' || j.status === 'failed', 60000)
    }
    const r = await postForm(`${s.base}/api/v1/previews`, { mode: 'volumetric', quality: 'ultra' }, video())
    expect(r.status).toBe(429)
    expect(r.json.code).toBe('rate_limited')
  }, 120000)

  it('очередь: обычные сообщения обрабатываются раньше ждущей «Ультра»', () => {
    const store = new Store(mkdtempSync(join('tests', '.tmp-q-')))
    const q = new Queue(store) as unknown as { pending: string[]; next(): string | undefined }
    const mk = (id: string, quality?: 'ultra' | 'max') => store.write({ id, token: id.slice(2, 14), delete_key: 'k', status: 'queued', progress: 0, mode: 'volumetric',
      effect: { id: 'clean', params: PRESETS.clean }, lifetime: 'days_7', height_m: 0.42, created_at: new Date().toISOString(), views: 0, ...(quality ? { quality } : {}) })
    mk('m_00000000000000u1', 'ultra'); mk('m_00000000000000n1'); mk('m_00000000000000n2', 'max')
    q.pending.push('m_00000000000000u1', 'm_00000000000000n1', 'm_00000000000000n2')
    expect([q.next(), q.next(), q.next()]).toEqual(['m_00000000000000n1', 'm_00000000000000n2', 'm_00000000000000u1'])
  })
})
