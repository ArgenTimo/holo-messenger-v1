import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { startServer, postForm, type RunningServer } from './helpers/server'
import { api } from './helpers/api'
import { PRESETS } from '../src/shared/effects'

// What to cut out (head / waist up / full body / object): the subject field travels from the studio to processing — local and remote
const video = () => ({ name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
const WORKER = 'w'.repeat(32)

describe('what to cut out (subject)', () => {
  let s: RunningServer
  afterEach(async () => { await s?.stop() })

  it('is validated; stored in the draft and message records; auto is not stored; a remote worker gets it in the job', async () => {
    s = await startServer({ HOLO_LOCAL_WORKER: 'off', HOLO_WORKER_TOKENS: WORKER })
    const bad = await postForm(`${s.base}/api/v1/previews`, { mode: 'volumetric', subject: 'cat' }, video())
    expect(bad.status).toBe(422)
    expect(JSON.stringify(bad.json.errors)).toContain('subject')
    const d = await postForm(`${s.base}/api/v1/previews`, { mode: 'volumetric', subject: 'head' }, video())
    expect(d.status).toBe(202)
    const rec = (id: string) => JSON.parse(readFileSync(join(s.storage, 'messages', `${id}.json`), 'utf8'))
    expect(rec(d.json.id).subject).toBe('head')
    const m = await postForm(`${s.base}/api/v1/messages`, { mode: 'flat', subject: 'object', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7' }, video())
    expect(m.status).toBe(202)
    expect(rec(m.json.id).subject).toBe('object')
    const auto = await postForm(`${s.base}/api/v1/messages`, { mode: 'flat', subject: 'auto', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7' }, video())
    expect(rec(auto.json.id).subject).toBeUndefined()

    const jobs: Record<string, string> = {}
    for (let i = 0; i < 3; i++) {
      const c = await api(s.base, 'POST', '/api/internal/jobs/claim', { worker: 'gpu', qualities: ['standard'] }, WORKER)
      expect(c.status).toBe(200)
      jobs[c.json.id] = c.json.job.subject
    }
    expect(jobs).toEqual({ [d.json.id]: 'head', [m.json.id]: 'object', [auto.json.id]: 'auto' })
  }, 60000)
})
