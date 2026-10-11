import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import type { Browser, Page } from 'playwright-core'
import { startServer, type RunningServer } from '../helpers/server'
import { launch, phoneContext, sleep } from './browser'

const dict = (code: string) => JSON.parse(readFileSync(`src/client/i18n/locales/${code}.json`, 'utf8')) as Record<string, string>

// Virality (2026-10-09): "Share" after sending — a ready text in the sender's language, not a bare link;
// where there is no system share sheet (desktop) — direct Telegram and WhatsApp buttons.
describe('share the link', () => {
  let s: RunningServer
  let browser: Browser
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer()
    browser = await launch()
  })
  afterAll(async () => { await browser?.close(); await s?.stop() })

  async function sendMessage(page: Page) {
    await page.goto(s.base + '/')
    await page.click('#btn-record'); await sleep(6200); await page.click('#btn-record')
    await page.waitForFunction(() => document.body.dataset.state === 'recorded')
    await page.click('#btn-next')
    await page.click('#btn-send')
    await page.waitForSelector('#link-box:not([hidden])')
    return page.inputValue('#link')
  }

  it('phone: the system share sheet gets the ready text and the link', async () => {
    const page = await (await phoneContext(browser, { locale: 'uk-UA' })).newPage()
    await page.addInitScript(() => { (navigator as any).share = (d: unknown) => { (window as any).__shared = d; return Promise.resolve() } })
    const url = await sendMessage(page)
    await page.click('#btn-share')
    const shared = await page.evaluate(() => (window as any).__shared)
    expect(shared.url).toBe(url)
    expect(dict('uk')['share.text'], 'the text exists in the dictionary').toBeTruthy()
    expect(shared.text).toBe(dict('uk')['share.text'])
    expect(await page.isHidden('#share-direct')).toBe(true)
  }, 120000)

  it('no system share sheet — Telegram and WhatsApp buttons with text and link', async () => {
    const page = await (await phoneContext(browser, { locale: 'es-ES' })).newPage()
    await page.addInitScript(() => { delete (Navigator.prototype as any).share; delete (navigator as any).share })
    const url = await sendMessage(page)
    // one main action: "Send to a friend"; without a system sheet it reveals the messenger buttons
    expect(await page.isVisible('#share-direct')).toBe(false)
    await page.click('#btn-share')
    expect(await page.isVisible('#share-direct')).toBe(true)
    const tg = new URL((await page.getAttribute('#share-telegram', 'href'))!)
    expect(tg.origin + tg.pathname).toBe('https://t.me/share/url')
    expect(tg.searchParams.get('url')).toBe(url)
    expect(tg.searchParams.get('text')).toBe(dict('es')['share.text'])
    const wa = new URL((await page.getAttribute('#share-whatsapp', 'href'))!)
    expect(wa.origin).toBe('https://wa.me')
    expect(wa.searchParams.get('text')).toBe(`${dict('es')['share.text']} ${url}`)
  }, 120000)
})
