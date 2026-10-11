import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execSync } from 'node:child_process'
import type { Browser, Page } from 'playwright-core'
import { startServer, type RunningServer } from '../helpers/server'
import ru from '../../src/client/i18n/locales/ru.json'
import { launch, phoneContext, sleep } from './browser'

// The sender's studio from the user's side (docs/ux-upgrade-2026-10-11.md, S1–S8): the camera is its own step,
// paid choices are visible before sending, Send is always at hand, sharing is the main action after it.
describe('sender studio UX', () => {
  let s: RunningServer
  let browser: Browser
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer({ HOLO_MONETIZATION: 'on' })
    browser = await launch()
  }, 120000)
  afterAll(async () => { await browser?.close(); await s?.stop() })

  const record = async (page: Page) => {
    await page.click('#btn-record'); await sleep(6200); await page.click('#btn-record')
    await page.waitForFunction(() => document.body.dataset.state === 'recorded')
  }
  const toStudio = async (page: Page) => {
    await record(page)
    await page.click('#btn-next')
    await page.waitForFunction(() => (window as any).__holo?.studioReady === true)
  }

  it('no access yet: the first tap only turns the camera on (no recording), the second records; 5 s are counted down', async () => {
    const ctx = await phoneContext(browser, { permissions: [] })
    const page = await ctx.newPage()
    try {
      await page.goto(s.base + '/')
      expect(await page.textContent('#btn-record')).toBe(ru['rec.enableCamera'])
      expect(await page.isVisible('#camera-off')).toBe(true)
      await page.click('#btn-record')
      await page.waitForFunction(() => document.getElementById('camera-off')!.hidden)
      expect(await page.evaluate(() => document.body.dataset.state), 'turning the camera on does not record').toBe('ready')
      expect(await page.textContent('#btn-record')).toBe(ru['rec.record'])
      await page.click('#btn-record')
      await page.waitForFunction(() => document.body.dataset.state === 'recording')
      expect(await page.textContent('#min-left')).toMatch(/\d/) // "N s more" while under the minimum
      await sleep(5600)
      expect(await page.textContent('#min-left')).toBe(ru['rec.canStop'])
      await page.click('#btn-record')
      await page.waitForFunction(() => document.body.dataset.state === 'recorded')
      expect(await page.textContent('#btn-next')).toBe(ru['rec.next'])
    } finally { await ctx.close() }
  }, 60000)

  it('paid effect: badge and a note at choice time; Send stays in the studio; "choose a free one" fixes it', async () => {
    const ctx = await phoneContext(browser)
    const page = await ctx.newPage()
    try {
      await page.goto(s.base + '/')
      await toStudio(page)
      await page.waitForFunction(() => document.querySelector('[data-effect="demon"]')!.classList.contains('locked'))
      expect(await page.evaluate(() => document.querySelector('[data-effect="hologram_classic"]')!.classList.contains('locked'))).toBe(false)
      await page.click('[data-effect="demon"]')
      expect(await page.isVisible('#locked-note')).toBe(true)
      expect(await page.textContent('#locked-title')).toBe(ru['studio.lockedEffect'].replace('{name}', ru['effect.demon']))
      await page.click('#btn-send')
      await sleep(500)
      expect(await page.isVisible('#screen-studio'), 'still in the studio').toBe(true)
      expect(await page.isVisible('#screen-sent')).toBe(false)
      await page.click('#btn-pick-free')
      expect(await page.isVisible('#locked-note')).toBe(false)
      expect(await page.getAttribute('[data-effect="hologram_classic"]', 'aria-checked')).toBe('true')
    } finally { await ctx.close() }
  }, 90000)

  it('the server still says 402 (the page thought it was free): back to the studio, the recording and choice are kept', async () => {
    const ctx = await phoneContext(browser)
    const page = await ctx.newPage()
    try {
      // an outdated view of rights: the catalog claims nothing is locked — only the server knows better
      await page.route('**/api/v2/catalog', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ free: [], products: [], enforced: false }) }))
      await page.goto(s.base + '/')
      await toStudio(page)
      await page.click('[data-effect="demon"]')
      expect(await page.isVisible('#locked-note')).toBe(false)
      await page.click('#btn-send')
      await page.waitForSelector('#locked-note:not([hidden])', { timeout: 30000 })
      expect(await page.isVisible('#screen-studio')).toBe(true)
      expect(await page.getAttribute('[data-effect="demon"]', 'aria-checked'), 'the choice is kept').toBe('true')
      // the recording is kept: a free effect goes through without recording again
      await page.click('#btn-pick-free')
      await page.click('#btn-send')
      await page.waitForSelector('#link-box:not([hidden])', { timeout: 30000 })
    } finally { await ctx.close() }
  }, 120000)

  it('Send is on screen without scrolling; after sending, "Send to a friend" comes first, with the lifetime', async () => {
    const ctx = await phoneContext(browser)
    const page = await ctx.newPage()
    try {
      await page.goto(s.base + '/')
      await toStudio(page)
      const vh = page.viewportSize()!.height
      const box = (await page.locator('#btn-send').boundingBox())!
      expect(box.y + box.height).toBeLessThanOrEqual(vh)
      // the effects are visible on the first screen too (the preview does not push them below the fold)
      const fx = (await page.locator('#effects').boundingBox())!
      expect(fx.y).toBeLessThan(vh)
      await page.click('#btn-send')
      await page.waitForSelector('#link-box:not([hidden])', { timeout: 30000 })
      const share = (await page.locator('#btn-share').boundingBox())!
      const qr = (await page.locator('#qr-box').boundingBox())!
      const again = (await page.locator('#btn-new').boundingBox())!
      expect(share.y).toBeLessThan(qr.y)
      expect(qr.y).toBeLessThan(again.y)
      expect(await page.textContent('#link-expiry')).toBe(ru['sent.expires.days_7'])
      expect(await page.textContent('#sent-title')).toBe(ru['sent.ready'])
    } finally { await ctx.close() }
  }, 120000)

  it('reply: the title says whom it is for; the name from the link is shown as text and trimmed', async () => {
    const ctx = await phoneContext(browser)
    const page = await ctx.newPage()
    try {
      const evil = '<img src=x onerror=alert(1)>José' + 'x'.repeat(60)
      await page.goto(`${s.base}/?reply=1&to=${encodeURIComponent(evil)}`)
      const title = (await page.textContent('#record-title'))!
      const name = evil.slice(0, 40)
      expect(title).toBe(ru['rec.replyTo'].replace('{name}', name))
      expect(await page.$$eval('#record-title img', (x) => x.length)).toBe(0)
    } finally { await ctx.close() }
  }, 30000)

  it('in the app (?app=1 in a frame): no corner bar, name or link settings — only "one-time"', async () => {
    const ctx = await phoneContext(browser)
    const page = await ctx.newPage()
    try {
      await page.goto(s.base + '/')
      await page.evaluate(() => {
        localStorage.setItem('holo.app.a.token', JSON.stringify('x'.repeat(43)))
        document.body.innerHTML = '<iframe src="/?app=1&profile=a" style="width:390px;height:800px;border:0"></iframe>'
      })
      let frame = page.frames().find((f) => f.url().includes('app=1'))
      for (let i = 0; !frame && i < 50; i++) { await sleep(100); frame = page.frames().find((f) => f.url().includes('app=1')) }
      await frame!.waitForFunction(() => document.body.classList.contains('in-app'))
      expect(await frame!.isHidden('#prefs')).toBe(true)
      expect(await frame!.isHidden('#fold-link')).toBe(true)
      expect(await frame!.$eval('#once-toggle', (e) => (e as HTMLElement).hidden)).toBe(false)
    } finally { await ctx.close() }
  }, 30000)
})
