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
      // recording looks like recording, and Stop works only from the minimum (no lost "too short" take)
      expect(await page.getAttribute('#btn-record', 'class')).toContain('stop')
      expect(await page.isVisible('.rec-dot')).toBe(true)
      expect(await page.isDisabled('#btn-record'), 'Stop before 5 s').toBe(true)
      await sleep(5600)
      expect(await page.textContent('#min-left')).toBe(ru['rec.canStop'])
      expect(await page.isDisabled('#btn-record')).toBe(false)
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
      // free effects first, then the Pro ones; "Pro" is in the name of paid tiles only (screen readers read it)
      const order = await page.$$eval('#effects [data-effect]', (b) => b.map((x) => x.classList.contains('locked')))
      expect(order.indexOf(true)).toBeGreaterThan(0)
      expect(order.slice(order.indexOf(true)).every(Boolean), 'no free tile after a paid one').toBe(true)
      expect(await page.locator('[data-effect="demon"]').innerText()).toContain('Pro')
      expect(await page.locator('[data-effect="hologram_classic"]').innerText()).not.toContain('Pro')
      await page.click('[data-effect="demon"]')
      expect(await page.isVisible('#locked-note')).toBe(true)
      expect(await page.textContent('#locked-title')).toBe(ru['studio.lockedEffect'].replace('{name}', ru['effect.demon']))
      // the main button says it honestly; the note is not under the sticky bar
      expect(await page.textContent('#btn-send')).toBe(ru['studio.sendLocked'])
      await sleep(900) // the note scrolls into view smoothly
      const note = (await page.locator('#locked-note').boundingBox())!
      const bar = (await page.locator('.send-bar').boundingBox())!
      expect(note.y + note.height, 'the note above the Send bar').toBeLessThanOrEqual(bar.y + 1)
      await page.click('#btn-send')
      await sleep(500)
      expect(await page.isVisible('#screen-studio'), 'still in the studio').toBe(true)
      expect(await page.isVisible('#screen-sent')).toBe(false)
      await page.click('#btn-pick-free')
      expect(await page.isVisible('#locked-note')).toBe(false)
      expect(await page.getAttribute('[data-effect="hologram_classic"]', 'aria-checked')).toBe('true')
      expect(await page.textContent('#btn-send')).toBe(ru['studio.send'])
    } finally { await ctx.close() }
  }, 90000)

  it('3D build: the flat preview keeps playing, the build is a chip with the time left; then the 3D takes its place', async () => {
    const ctx = await phoneContext(browser)
    const page = await ctx.newPage()
    try {
      await page.goto(s.base + '/')
      await toStudio(page)
      await page.click('#mode-volumetric')
      await page.waitForSelector('#volume-progress:not([hidden])', { timeout: 10000 })
      expect(await page.isVisible('#preview'), 'the live preview stays').toBe(true)
      expect(await page.isHidden('#volume-preview')).toBe(true)
      expect(await page.textContent('#preview-note')).toBe(ru['studio.buildingNote'])
      expect(await page.isHidden('#mode-hint'), 'no stacked hints').toBe(true)
      const eta = (await page.textContent('#volume-eta'))!
      expect(eta === ru['draft.etaLess'] || /\d/.test(eta), eta).toBe(true)
      await page.waitForFunction(() => document.getElementById('volume-progress')!.hidden, null, { timeout: 90000 })
      expect(await page.isVisible('#volume-preview')).toBe(true)
      expect(await page.isHidden('#preview')).toBe(true)
      expect(await page.textContent('#preview-note')).toBe(ru['studio.previewReady'])
    } finally { await ctx.close() }
  }, 150000)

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
      // the corner capsule steps aside while scrolling down (never sits on text) and is back on scrolling up
      await page.mouse.move(200, 400)
      await page.mouse.wheel(0, 300); await sleep(600)
      expect(await page.getAttribute('#prefs', 'class')).toContain('tucked')
      await page.mouse.wheel(0, -150); await sleep(600)
      expect(await page.getAttribute('#prefs', 'class')).not.toContain('tucked')
      await page.evaluate(() => scrollTo(0, 0))
      await page.click('#btn-send')
      await page.waitForSelector('#link-box:not([hidden])', { timeout: 30000 })
      // what the friend gets is on top: a frame of the preview
      expect(await page.isVisible('#sent-preview')).toBe(true)
      expect(await page.getAttribute('#sent-still', 'src')).toMatch(/^data:image\//)
      const share = (await page.locator('#btn-share').boundingBox())!
      const tg = (await page.locator('#share-telegram').boundingBox())!
      const qr = (await page.locator('#qr-box').boundingBox())!
      const again = (await page.locator('#btn-new').boundingBox())!
      expect(share.y).toBeLessThan(tg.y) // messengers are there from the start, right under the main button
      expect(tg.y).toBeLessThan(qr.y)
      expect(qr.y).toBeLessThan(again.y)
      // the link as people read it; the full address is what gets copied
      expect(await page.textContent('#link-short')).toMatch(/^…\/m\/[A-Za-z0-9]+$/)
      expect(await page.inputValue('#link')).toMatch(/^https:\/\/.+\/m\//)
      // the QR is one tap away
      expect(await page.isVisible('#qr')).toBe(false)
      await page.click('#qr-toggle')
      expect(await page.isVisible('#qr')).toBe(true)
      await page.waitForFunction((t) => document.getElementById('qr-toggle')!.textContent === t, ru['sent.hideQr'], { timeout: 2000 })
      expect(await page.textContent('#link-expiry')).toBe(ru['sent.expires.days_7'])
      expect(await page.textContent('#sent-title')).toBe(ru['sent.ready'])
      // done is said in words: no full bar next to "ready ✓"
      await page.waitForFunction((t) => document.getElementById('progress-text')!.textContent === t, ru['sent.done'], { timeout: 60000 })
      expect(await page.isHidden('#sent-bar')).toBe(true)
    } finally { await ctx.close() }
  }, 120000)

  it('reply: whom it is for, with the name as text (nominative); the share step says "Send the reply", no QR', async () => {
    const ctx = await phoneContext(browser)
    const page = await ctx.newPage()
    try {
      const evil = '<img src=x onerror=alert(1)>José' + 'x'.repeat(60)
      await page.goto(`${s.base}/?reply=1&to=${encodeURIComponent(evil)}`)
      expect(await page.textContent('#record-title')).toBe(ru['rec.replyTitle'])
      const name = evil.slice(0, 40)
      expect(await page.textContent('#record-pitch')).toBe(ru['rec.replyPitch'].replace('{name}', name))
      expect(await page.$$eval('#record-pitch img, #record-title img', (x) => x.length)).toBe(0)
      await toStudio(page)
      await page.click('#btn-send')
      await page.waitForSelector('#link-box:not([hidden])', { timeout: 30000 })
      expect(await page.textContent('#btn-share')).toBe(ru['sent.sendReply'])
      expect(await page.isHidden('#qr-box'), 'a reply goes back into a chat — no QR').toBe(true)
    } finally { await ctx.close() }
  }, 90000)

  it('the link lifetime has one control: the list on the web (no hidden "one-time" box)', async () => {
    const ctx = await phoneContext(browser)
    const page = await ctx.newPage()
    try {
      await page.goto(s.base + '/')
      expect(await page.$$eval('#once, #once-toggle', (x) => x.length)).toBe(0)
      expect(await page.$$eval('#lifetime option', (x) => x.map((o) => (o as HTMLOptionElement).value))).toEqual(['days_7', 'days_30', 'once'])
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
      expect(await frame!.$$eval('#fold-link, #lifetime', (x) => x.length), 'one lifetime control: the chip').toBe(0)
      expect(await frame!.$eval('#once-toggle', (e) => (e as HTMLElement).hidden)).toBe(false)
    } finally { await ctx.close() }
  }, 30000)
})
