import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Store, type MessageRecord } from '../src/server/store'
import { expiresAt, sweep, LIFE } from '../src/server/lifecycle'
import { startServer, postForm, get, getJson, waitStatus, type RunningServer } from './helpers/server'
import { PRESETS } from '../src/shared/effects'

// Data lifetime (docs/09): once — an hour after the first view; days_7/days_30 — from sending;
// deletion is physical; the record stays 90 more days after the bundle is deleted. Studio drafts — one day.
const H = 3600_000, D = 24 * H
const NOW = Date.parse('2026-10-09T12:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString()

function rec(over: Partial<MessageRecord>): MessageRecord {
  return {
    id: 'm_' + Math.random().toString(16).slice(2, 18).padEnd(16, '0'), token: Math.random().toString(36).slice(2, 14).padEnd(12, 'x'),
    delete_key: 'k', status: 'ready', progress: 1, mode: 'flat', effect: { id: 'clean', params: PRESETS.clean },
    lifetime: 'days_7', height_m: 0.42, created_at: iso(NOW - H), views: 0, ...over,
  }
}

describe('lifetimes', () => {
  it('when it expires', () => {
    expect(expiresAt(rec({ lifetime: 'days_7', created_at: iso(NOW) }))).toBe(NOW + 7 * D)
    expect(expiresAt(rec({ lifetime: 'days_30', created_at: iso(NOW) }))).toBe(NOW + 30 * D)
    // the draft was published later — the term runs from sending
    expect(expiresAt(rec({ lifetime: 'days_7', created_at: iso(NOW - 2 * D), published_at: iso(NOW) }))).toBe(NOW + 7 * D)
    expect(expiresAt(rec({ lifetime: 'once', first_viewed_at: iso(NOW) }))).toBe(NOW + LIFE.onceAfterView)
    expect(expiresAt(rec({ lifetime: 'once', created_at: iso(NOW) }))).toBe(NOW + 30 * D) // never opened — no longer than a month
    expect(expiresAt(rec({ published: false, created_at: iso(NOW) }))).toBe(NOW + LIFE.draft)
  })

  it('sweep: expired items and crash leftovers are physically deleted, fresh ones stay', () => {
    const root = mkdtempSync(join('tests', '.tmp-life-'))
    const store = new Store(root)
    const put = (r: MessageRecord, files = true) => {
      store.write(r)
      if (files) { mkdirSync(store.bundleDir(r.id), { recursive: true }); writeFileSync(join(store.bundleDir(r.id), 'manifest.json'), '{}') }
      return r
    }
    const old7 = put(rec({ lifetime: 'days_7', created_at: iso(NOW - 8 * D) }))
    const fresh7 = put(rec({ lifetime: 'days_7', created_at: iso(NOW - 6 * D) }))
    const onceOld = put(rec({ lifetime: 'once', first_viewed_at: iso(NOW - 2 * H), views: 1 }))
    const onceTail = put(rec({ lifetime: 'once', first_viewed_at: iso(NOW - 10 * 60_000), views: 1 }))
    const draftOld = put(rec({ published: false, created_at: iso(NOW - 2 * D) }))
    const draftNew = put(rec({ published: false, created_at: iso(NOW - H) }))
    const failed = put(rec({ status: 'failed', reason_code: 'interrupted', created_at: iso(NOW - H) }), false)
    writeFileSync(store.sourcePath(failed.id), 'src')
    mkdirSync(store.bundleDir(failed.id) + '.work', { recursive: true })
    const ancient = put(rec({ created_at: iso(NOW - 200 * D), deleted_at: iso(NOW - 91 * D) }), false)

    const r = sweep(store, NOW, () => false)

    for (const x of [old7, onceOld]) {
      expect(existsSync(store.bundleDir(x.id)), x.lifetime).toBe(false)
      expect(store.read(x.id)?.deleted_at, 'the record stays, marked').toBeTruthy()
      expect(store.byTokenRead(x.token), 'not found by link').toBeUndefined()
    }
    for (const x of [fresh7, onceTail, draftNew]) expect(existsSync(store.bundleDir(x.id))).toBe(true)
    expect(store.read(draftOld.id), 'a draft is deleted completely').toBeUndefined()
    expect(existsSync(store.bundleDir(draftOld.id))).toBe(false)
    expect(existsSync(store.sourcePath(failed.id)), 'source of a failed processing').toBe(false)
    expect(existsSync(store.bundleDir(failed.id) + '.work'), 'work directory after a crash').toBe(false)
    expect(store.read(ancient.id), 'the record 90 days after deletion').toBeUndefined()
    expect(r.expired).toBe(2)
  })
})

describe('lifetimes on the server', () => {
  let s: RunningServer
  afterEach(async () => { await s?.stop() })
  const send = async (lifetime: string) => {
    const r = await postForm(`${s.base}/api/v1/messages`, { mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime },
      { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready')
    return r.json as { id: string; token: string }
  }
  const age = (id: string, patch: (r: any) => void) => {
    const f = join(s.storage, 'messages', `${id}.json`)
    const r = JSON.parse(readFileSync(f, 'utf8')); patch(r); writeFileSync(f, JSON.stringify(r))
  }

  it('once: the view counts at the manifest; an hour of grace for reloads; then the link is dead', async () => {
    s = await startServer()
    const m = await send('once')
    const page = await get(`${s.base}/m/${m.token}`)
    expect(page.status).toBe(200)
    expect(JSON.parse(readFileSync(join(s.storage, 'messages', `${m.id}.json`), 'utf8')).views, 'opening the page does not count').toBe(0)
    expect((await getJson(`${s.base}/api/v1/bundles/${m.token}/manifest.json`)).status).toBe(200)
    const after = JSON.parse(readFileSync(join(s.storage, 'messages', `${m.id}.json`), 'utf8'))
    expect(after.views).toBe(1)
    expect(after.first_viewed_at).toBeTruthy()
    expect((await getJson(`${s.base}/api/v1/bundles/${m.token}/manifest.json`)).status, 'reload within the hour').toBe(200)
    age(m.id, (r) => { r.first_viewed_at = new Date(Date.now() - 2 * H).toISOString() })
    expect((await getJson(`${s.base}/api/v1/bundles/${m.token}/manifest.json`)).status).toBe(404)
    expect((await get(`${s.base}/m/${m.token}`)).status).toBe(404)
    expect(existsSync(join(s.storage, 'bundles', m.id)), 'files deleted immediately').toBe(false)
  })

  it('days_7: after 8 days — 404 and no files', async () => {
    s = await startServer()
    const m = await send('days_7')
    age(m.id, (r) => { r.created_at = new Date(Date.now() - 8 * D).toISOString(); delete r.published_at })
    expect((await get(`${s.base}/api/v1/bundles/${m.token}/atlas.mp4`)).status).toBe(404)
    expect((await get(`${s.base}/m/${m.token}`)).status).toBe(404)
    expect(existsSync(join(s.storage, 'bundles', m.id))).toBe(false)
  })
})
