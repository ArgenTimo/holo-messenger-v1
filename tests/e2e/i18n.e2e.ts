import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import type { Browser } from 'playwright-core'
import { startServer, postForm, waitStatus, type RunningServer } from '../helpers/server'
import { PRESETS } from '../../src/shared/effects'
import { LOCALES } from '../../src/shared/locales'
import { launch, phoneContext, sleep } from './browser'

const dict = (code: string) => JSON.parse(readFileSync(`src/client/i18n/locales/${code}.json`, 'utf8')) as Record<string, string>

// Languages and theme (2026-10-09): defaults come from the browser and system, switches in the corner, the choice is remembered.
describe('languages and theme', () => {
  let s: RunningServer
  let browser: Browser
  let token: string
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer()
    const r = await postForm(`${s.base}/api/v1/messages`, { mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7' },
      { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready')
    token = r.json.token
    browser = await launch()
  })
  afterAll(async () => { await browser?.close(); await s?.stop() })

  it('browser language German — German UI, all 23 languages in the list', async () => {
    const page = await (await phoneContext(browser, { locale: 'de-DE' })).newPage()
    await page.goto(s.base + '/')
    await page.waitForSelector('#lang-select')
    expect(await page.getAttribute('html', 'lang')).toBe('de')
    expect(await page.textContent('#btn-record')).toBe(dict('de')['rec.record'])
    expect(await page.textContent('h1')).toBe(dict('de')['rec.title'])
    // a newcomer understands right away what this is (came via a video watermark or a link)
    expect(await page.textContent('#record-pitch')).toBe(dict('de')['rec.pitch'])
    // numbers in labels — German formatting and German units, not the markup default
    expect(await page.textContent('#height-label')).toBe(dict('de')['studio.meters'].replace('{v}', '0,42'))
    expect(await page.textContent('#lift-label')).toBe(dict('de')['studio.cm'].replace('{v}', '0'))
    const options = await page.$$eval('#lang-select option', (o) => o.map((x) => (x as HTMLOptionElement).value))
    expect(options.sort()).toEqual(LOCALES.map((l) => l.code).sort())
  })

  it('garbage in ?lang= (including object properties) — browser language, nothing remembered', async () => {
    for (const bad of ['toString', '__proto__', 'constructor', 'xx']) {
      const page = await (await phoneContext(browser, { locale: 'de-DE' })).newPage()
      await page.goto(`${s.base}/?lang=${bad}`)
      await page.waitForSelector('#lang-select')
      expect(await page.getAttribute('html', 'lang'), bad).toBe('de')
      expect(await page.evaluate(() => localStorage.getItem('holo.lang')), bad).toBeNull()
      await page.context().close()
    }
  })

  it('sender name on the recipient splash, as text', async () => {
    const r = await postForm(`${s.base}/api/v1/messages`, { mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7', sender_name: 'José <i>' },
      { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready')
    const page = await (await phoneContext(browser)).newPage()
    await page.goto(`${s.base}/m/${r.json.token}`)
    await page.waitForFunction(() => document.body.dataset.state === 'splash')
    expect(await page.textContent('#splash-title')).toBe(dict('ru')['view.from'].replace('{name}', 'José <i>'))
    expect(await page.$('#splash-title i'), 'the name is text, not markup').toBeNull()
  })

  it('unknown browser language — English', async () => {
    const page = await (await phoneContext(browser, { locale: 'sv-SE' })).newPage()
    await page.goto(s.base + '/')
    await page.waitForSelector('#lang-select')
    expect(await page.textContent('#btn-record')).toBe(dict('en')['rec.record'])
  })

  it('switching language in the corner: Belarusian at once and after reload; the studio too', async () => {
    const page = await (await phoneContext(browser)).newPage()
    await page.goto(s.base + '/')
    await page.selectOption('#lang-select', 'be')
    expect(await page.textContent('#btn-record')).toBe(dict('be')['rec.record'])
    expect(await page.getAttribute('#lang-select', 'aria-label')).toBe(dict('be')['prefs.language'])
    await page.reload()
    await page.waitForSelector('#lang-select')
    expect(await page.textContent('#btn-record')).toBe(dict('be')['rec.record'])
    expect(await page.inputValue('#lang-select')).toBe('be')
    expect(await page.$eval('[data-shape="heart"]', (b) => b.textContent)).toBe(dict('be')['shape.heart'])
    // effects and sliders that the studio builds itself after recording
    await page.click('#btn-record')
    await sleep(6200)
    await page.click('#btn-record')
    await page.waitForFunction(() => document.body.dataset.state === 'recorded')
    expect(await page.textContent('#record-hint')).toContain(dict('be')['rec.recorded'].replace('{time}', '').trim())
    await page.click('#btn-next')
    await page.waitForSelector('[data-effect="burn"]')
    expect(await page.$eval('[data-effect="burn"] .tile-name', (b) => b.textContent)).toBe(dict('be')['effect.burn'])
    await page.click('[data-effect="burn"]')
    expect(await page.$$eval('#fx-knobs .knob-name', (x) => x.map((l) => l.textContent))).toEqual(['char', 'dissolve', 'flame'].map((k) => dict('be')[`knob.burn.${k}`]))
    // switching language inside the studio — sliders stay and get translated
    await page.selectOption('#lang-select', 'pl')
    expect(await page.$$eval('#fx-knobs .knob-name', (x) => x.map((l) => l.textContent))).toEqual(['char', 'dissolve', 'flame'].map((k) => dict('pl')[`knob.burn.${k}`]))
    expect(await page.$$eval('#fx-knobs input[type=range]', (x) => x.length)).toBe(3)
    expect(await page.textContent('#btn-send')).toBe(dict('pl')['studio.send'])
  })

  it('Arabic — right to left; video controls — left to right', async () => {
    const page = await (await phoneContext(browser, { locale: 'ar' })).newPage()
    await page.goto(`${s.base}/m/${token}`)
    await page.waitForFunction(() => document.body.dataset.state === 'splash')
    expect(await page.getAttribute('html', 'dir')).toBe('rtl')
    expect(await page.textContent('#btn-view')).toBe(dict('ar')['view.view'])
    // "View" works before the whole file is in (the viewer streams it), so the status may still be "loading" — but in Arabic
    expect([dict('ar')['view.loadingMsg'], dict('ar')['view.loaded']]).toContain(await page.textContent('#splash-status'))
    expect(await page.getAttribute('.panel-row.main', 'dir')).toBe('ltr')
  })

  it('theme: from the system; the button switches and remembers; the hologram scene stays dark', async () => {
    const ctx = await phoneContext(browser, { colorScheme: 'light' })
    const page = await ctx.newPage()
    await page.goto(s.base + '/')
    await page.waitForSelector('#theme-toggle')
    const bg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor)
    expect(await page.getAttribute('html', 'data-theme')).toBe('light')
    expect(await bg()).toBe('rgb(243, 245, 248)')
    await page.click('#theme-toggle')
    expect(await page.getAttribute('html', 'data-theme')).toBe('dark')
    expect(await bg()).toBe('rgb(7, 9, 13)')
    await page.reload()
    await page.waitForSelector('#theme-toggle')
    expect(await page.getAttribute('html', 'data-theme')).toBe('dark') // the choice overrides the system
    await page.click('#theme-toggle')
    expect(await page.evaluate(() => getComputedStyle(document.querySelector('.circle')!).backgroundColor)).toBe('rgb(0, 0, 0)')
  })
})
