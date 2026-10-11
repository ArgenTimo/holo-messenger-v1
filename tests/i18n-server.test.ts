import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { startServer, postForm, get, getJson, waitStatus, type RunningServer } from './helpers/server'
import { pickLang, parseAcceptLanguage } from '../src/shared/locales'
import { PRESETS } from '../src/shared/effects'

// Localization (2026-10-09): the server does not write to the user in Russian — it returns reason codes,
// the page picks the text in the person's language. The only page of the server itself (404) follows Accept-Language.
describe('server and languages', () => {
  let s: RunningServer
  afterEach(async () => { await s?.stop() })

  it('Accept-Language → interface language: by q, by primary subtag, otherwise English', () => {
    expect(pickLang(parseAcceptLanguage('be-BY,be;q=0.9,ru;q=0.8'))).toBe('be')
    expect(pickLang(parseAcceptLanguage('xx, uk;q=0.5, pl;q=0.7'))).toBe('pl')
    expect(pickLang(parseAcceptLanguage('zh-TW'))).toBe('zh')
    expect(pickLang(parseAcceptLanguage('sv-SE'))).toBe('en')
    expect(pickLang(parseAcceptLanguage(undefined))).toBe('en')
  })

  it('an upload rejection has a code: no audio → no_audio', async () => {
    s = await startServer()
    const { execSync } = await import('node:child_process')
    const { mkdtempSync } = await import('node:fs')
    const dir = mkdtempSync('tests/.tmp-noaudio-')
    execSync(`ffmpeg -v error -y -i fixtures/short.webm -an -c:v copy ${dir}/a.webm`)
    const r = await postForm(`${s.base}/api/v1/messages`, { mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7' },
      { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync(`${dir}/a.webm`) })
    expect(r.status).toBe(422)
    expect(r.json.code).toBe('no_audio')
  })

  it('failed processing → reason_code in the status', async () => {
    s = await startServer({ HOLO_WORKER_DELAY_MS: '20000' })
    const p = await postForm(`${s.base}/api/v1/previews`, { mode: 'flat' }, { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
    await waitStatus(s.base, p.json.id, (j) => j.status === 'processing')
    const https = await import('node:https')
    const { ca } = await import('./helpers/server')
    await new Promise<void>((ok) => https.request(`${s.base}/api/v1/previews/${p.json.id}`, { method: 'DELETE', ca: ca() }, (r) => { r.resume(); ok() }).end())
    const st = await getJson(`${s.base}/api/v1/messages/${p.json.id}/status`)
    expect(st.json.status).toBe('failed')
    expect(st.json.reason_code).toBe('cancelled')
  })

  it('the recipient page 404 is in the browser language', async () => {
    s = await startServer()
    const be = await get(`${s.base}/m/zzzzzzzzzzzz`, { 'Accept-Language': 'be-BY,be;q=0.9' })
    expect(be.status).toBe(404)
    const bed = JSON.parse(readFileSync('src/client/i18n/locales/be.json', 'utf8'))
    const html = be.body.toString()
    expect(html).toContain(bed['view.notFoundTitle'])
    // the body explains why instead of repeating the heading
    expect(html).toContain(bed['view.notFoundWhy'])
    expect(html).not.toContain(bed['view.notFound'])
    expect(html).toContain('lang="be"')
    const en = await get(`${s.base}/m/zzzzzzzzzzzz`, { 'Accept-Language': 'sv' })
    const end = JSON.parse(readFileSync('src/client/i18n/locales/en.json', 'utf8'))
    expect(en.body.toString()).toContain(end['view.notFoundTitle'])
  })

  // Virality: an expired link is an entry point for a new person. A page in the service style with a "record your own" button
  it('404 is a styled page with a "Record your own message" button', async () => {
    s = await startServer()
    const html = (await get(`${s.base}/m/zzzzzzzzzzzz`, { 'Accept-Language': 'pl' })).body.toString()
    const pl = JSON.parse(readFileSync('src/client/i18n/locales/pl.json', 'utf8'))
    expect(html).toMatch(/<style>[^<]*background/)
    expect(html).toMatch(new RegExp(`<a class="cta"[^>]* href="/">${pl['view.recordOwn']}</a>`))
    expect(html).toContain('name="viewport"')
    expect(html, 'no third-party resources (docs/09)').not.toMatch(/https?:\/\//)
  })
})
