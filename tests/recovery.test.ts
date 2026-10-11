import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, copyFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { Store, type MessageRecord } from '../src/server/store'
import { startServer, getJson, waitStatus, type RunningServer } from './helpers/server'
import { PRESETS } from '../src/shared/effects'

// The machine crashed mid-processing (2026-10-09, several times a day). The source stays on disk —
// a sent message is finished after the restart instead of "record it again". Only once: if processing itself
// crashes the machine, there is no endless restart loop. A studio draft is not finished — the person has left.
describe('after a server crash', () => {
  let s: RunningServer
  afterEach(async () => { await s?.stop() })

  it('a sent message is processed again; a draft and a twice-interrupted one become "interrupted", source removed', async () => {
    const root = mkdtempSync(join('tests', '.tmp-recover-'))
    const store = new Store(root)
    const mk = (id: string, over: Partial<MessageRecord>) => {
      store.write({ id, token: id.slice(2, 14), delete_key: 'k', status: 'processing', progress: 0.59, mode: 'flat',
        effect: { id: 'clean', params: PRESETS.clean }, lifetime: 'days_7', height_m: 0.42, created_at: new Date().toISOString(), views: 0, ...over })
      copyFileSync('fixtures/short.webm', store.sourcePath(id))
    }
    mk('m_00000000000000a1', {})                                  // sent, interrupted for the first time
    mk('m_00000000000000a2', { published: false })                // draft
    mk('m_00000000000000a3', { recovered: 1 })                    // already restarted once — not a second time
    s = await startServer({ HOLO_STORAGE: root })

    const a1 = await waitStatus(s.base, 'm_00000000000000a1', (j) => j.status === 'ready' || j.status === 'failed', 60000)
    expect(a1.last.status, a1.seen.join(' → ')).toBe('ready')
    expect(store.read('m_00000000000000a1')?.recovered).toBe(1)

    for (const id of ['m_00000000000000a2', 'm_00000000000000a3']) {
      const st = (await getJson(`${s.base}/api/v1/messages/${id}/status`)).json
      expect(st.status, id).toBe('failed')
      expect(st.reason_code, id).toBe('interrupted')
      expect(existsSync(store.sourcePath(id)), `${id}: source`).toBe(false)
    }
  }, 90000)
})
