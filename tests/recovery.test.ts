import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, copyFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { Store, type MessageRecord } from '../src/server/store'
import { startServer, getJson, waitStatus, type RunningServer } from './helpers/server'
import { PRESETS } from '../src/shared/effects'

// Сбой машины посреди обработки (2026-10-09, несколько раз за день). Исходник на диске остаётся —
// отправленное сообщение доделывается после перезапуска, а не «запишите ещё раз». Один раз: если обработка
// сама роняет машину, бесконечного круга перезапусков не будет. Черновик студии не доделывается — человек ушёл.
describe('после сбоя сервера', () => {
  let s: RunningServer
  afterEach(async () => { await s?.stop() })

  it('отправленное — обрабатывается заново; черновик и повторно прерванное — «прервалась», исходник удалён', async () => {
    const root = mkdtempSync(join('tests', '.tmp-recover-'))
    const store = new Store(root)
    const mk = (id: string, over: Partial<MessageRecord>) => {
      store.write({ id, token: id.slice(2, 14), delete_key: 'k', status: 'processing', progress: 0.59, mode: 'flat',
        effect: { id: 'clean', params: PRESETS.clean }, lifetime: 'days_7', height_m: 0.42, created_at: new Date().toISOString(), views: 0, ...over })
      copyFileSync('fixtures/short.webm', store.sourcePath(id))
    }
    mk('m_00000000000000a1', {})                                  // отправленное, прервано впервые
    mk('m_00000000000000a2', { published: false })                // черновик
    mk('m_00000000000000a3', { recovered: 1 })                    // уже перезапускали — второй раз не будем
    s = await startServer({ HOLO_STORAGE: root })

    const a1 = await waitStatus(s.base, 'm_00000000000000a1', (j) => j.status === 'ready' || j.status === 'failed', 60000)
    expect(a1.last.status, a1.seen.join(' → ')).toBe('ready')
    expect(store.read('m_00000000000000a1')?.recovered).toBe(1)

    for (const id of ['m_00000000000000a2', 'm_00000000000000a3']) {
      const st = (await getJson(`${s.base}/api/v1/messages/${id}/status`)).json
      expect(st.status, id).toBe('failed')
      expect(st.reason_code, id).toBe('interrupted')
      expect(existsSync(store.sourcePath(id)), `${id}: исходник`).toBe(false)
    }
  }, 90000)
})
