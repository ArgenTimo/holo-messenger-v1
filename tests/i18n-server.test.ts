import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { startServer, postForm, get, getJson, waitStatus, type RunningServer } from './helpers/server'
import { pickLang, parseAcceptLanguage } from '../src/shared/locales'
import { PRESETS } from '../src/shared/effects'

// Локализация (2026-10-09): сервер не пишет пользователю по-русски — отдаёт коды причин,
// текст выбирает страница на языке человека. Единственная страница самого сервера (404) — по Accept-Language.
describe('сервер и языки', () => {
  let s: RunningServer
  afterEach(async () => { await s?.stop() })

  it('Accept-Language → язык интерфейса: по q, по основному подтегу, иначе английский', () => {
    expect(pickLang(parseAcceptLanguage('be-BY,be;q=0.9,ru;q=0.8'))).toBe('be')
    expect(pickLang(parseAcceptLanguage('xx, uk;q=0.5, pl;q=0.7'))).toBe('pl')
    expect(pickLang(parseAcceptLanguage('zh-TW'))).toBe('zh')
    expect(pickLang(parseAcceptLanguage('sv-SE'))).toBe('en')
    expect(pickLang(parseAcceptLanguage(undefined))).toBe('en')
  })

  it('отказ загрузки — с кодом: без звука → no_audio', async () => {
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

  it('неудачная обработка → reason_code в статусе', async () => {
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

  it('404 страницы получателя — на языке браузера', async () => {
    s = await startServer()
    const be = await get(`${s.base}/m/zzzzzzzzzzzz`, { 'Accept-Language': 'be-BY,be;q=0.9' })
    expect(be.status).toBe(404)
    const ru = JSON.parse(readFileSync('src/client/i18n/locales/be.json', 'utf8'))
    expect(be.body.toString()).toContain(ru['view.notFound'])
    expect(be.body.toString()).toContain('lang="be"')
    const en = await get(`${s.base}/m/zzzzzzzzzzzz`, { 'Accept-Language': 'sv' })
    expect(en.body.toString()).toContain('wasn')
  })

  // Вирусность: истёкшая ссылка — вход для нового человека. Страница в стиле сервиса и с кнопкой «записать своё»
  it('404 — оформленная страница с кнопкой «Записать своё сообщение»', async () => {
    s = await startServer()
    const html = (await get(`${s.base}/m/zzzzzzzzzzzz`, { 'Accept-Language': 'pl' })).body.toString()
    const pl = JSON.parse(readFileSync('src/client/i18n/locales/pl.json', 'utf8'))
    expect(html).toMatch(/<style>[^<]*background/)
    expect(html).toMatch(new RegExp(`<a class="cta" href="/">${pl['view.recordOwn']}</a>`))
    expect(html).toContain('name="viewport"')
    expect(html, 'без сторонних ресурсов (docs/09)').not.toMatch(/https?:\/\//)
  })
})
