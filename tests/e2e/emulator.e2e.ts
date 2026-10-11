import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import type { Browser, Frame, Page } from 'playwright-core'
import { startServer, getJson, type RunningServer } from '../helpers/server'
import { upload } from '../helpers/api'
import { PRESETS } from '../../src/shared/effects'
import { launch, phoneContext } from './browser'

// Mobile app emulator (docs/mobile/08): two "phones" /emu.html → /app.html?profile=a|b, each with its own
// account; everything on the real API — nick, rights and store, friends, chat, text, video message, holo with once.
describe('app emulator', () => {
  let browser: Browser
  let s: RunningServer
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    browser = await launch()
    s = await startServer({ HOLO_MONETIZATION: 'on', HOLO_STORE_VERIFIER: 'fake' })
  }, 120000)
  afterAll(async () => { await s?.stop(); await browser?.close() })

  const frameOf = async (page: Page, part: string): Promise<Frame> => {
    for (let i = 0; i < 150; i++) {
      const f = page.frames().find((x) => x.url().includes(part))
      if (f && await f.evaluate(() => document.readyState === 'complete').catch(() => false)) return f
      await page.waitForTimeout(100)
    }
    throw new Error(`no frame ${part}`)
  }
  const styleHas = (f: Frame, sel: string) => f.evaluate((x) => [...document.querySelectorAll('style')].some((st) => st.textContent!.includes(x)), sel)

  it('two phones: nick, store and locks, friends, chat with text, video message and a one-time hologram', async () => {
    const ctx = await phoneContext(browser, { viewport: { width: 1400, height: 950 }, isMobile: false, hasTouch: false, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    try {
      await page.goto(`${s.base}/emu.html?phones=2`)
      await page.waitForSelector('#status .on') // rights locked, test receipts
      const A = await frameOf(page, 'profile=a'), B = await frameOf(page, 'profile=b')
      const stamp = Date.now().toString(36).slice(-5)
      const [na, nb] = [`ann_${stamp}`, `bob_${stamp}`]
      for (const [f, n] of [[A, na], [B, nb]] as const) {
        await f.waitForSelector('text=Your nick')
        await f.fill('input', n)
        await f.click('text=Done')
        await f.waitForSelector('.tabs')
      }
      const tokenA = await A.evaluate(() => JSON.parse(localStorage.getItem('holo.app.a.token')!))
      const tokenB = await B.evaluate(() => JSON.parse(localStorage.getItem('holo.app.b.token')!))
      expect(tokenA).not.toBe(tokenB)

      // studio in app A: paid items are locked; a test purchase of the Fire pack unlocks only it
      await A.click('.fab')
      let st = await frameOf(page, '/?app=1&profile=a')
      await st.waitForFunction(() => [...document.querySelectorAll('style')].some((x) => x.textContent!.includes('[data-effect="demon"]::after')))
      await A.click('#sheet-close')
      await A.click('.tabs >> text=Profile')
      await A.click('button:has-text("Store")')
      const fire = A.locator('.card', { hasText: 'Fire pack' })
      await fire.locator('button:has-text("Buy")').click()
      await fire.locator('text=owned').waitFor()
      await A.click('button[aria-label="Back"]')
      await A.click('.tabs >> text=Chats')
      await A.click('.fab')
      st = await frameOf(page, '/?app=1&profile=a')
      await st.waitForFunction(() => [...document.querySelectorAll('style')].some((x) => x.textContent!.includes('[data-effect="ice"]::after')))
      expect(await styleHas(st, '[data-effect="demon"]::after')).toBe(false)
      await A.click('#sheet-close')

      // friends: A → request; B gets an event and an incoming request; B accepts
      await A.click('.tabs >> text=Friends')
      await A.fill('input[placeholder="friend nick"]', 'nobody_here')
      await A.click('button:has-text("Add")')
      await A.waitForSelector('text=No such nick')
      await A.fill('input[placeholder="friend nick"]', nb)
      await A.click('button:has-text("Add")')
      await A.waitForSelector('text=Awaiting reply')
      await B.waitForSelector(`#toast >> text=@${na} wants to be friends`)
      await B.click('.tabs >> text=Friends')
      await B.click('button:has-text("Accept")')
      await B.waitForSelector(`.item:has-text("@${na}") >> text=message`)

      // chat: A writes — B receives it as an event, without reloading
      await A.click('.tabs >> text=Friends')
      await A.click(`.item:has-text("@${nb}")`)
      await A.fill('.compose input', 'hello')
      await A.press('.compose input', 'Enter')
      await A.waitForSelector('.msg.me >> text=hello')
      await B.waitForSelector(`#toast >> text=${na}: hello`)
      await B.click('#toast button:has-text("Open")')
      await B.waitForSelector('.msg >> text=hello')
      await B.fill('.compose input', 'hi back')
      await A.waitForSelector(`#typing:not([hidden]) >> text=${nb} is typing…`) // typing reaches the other phone as an event
      await B.press('.compose input', 'Enter')
      await A.waitForSelector('.msg:not(.me) >> text=hi back')

      // video message: real recording (fake camera), upload to the server, B gets the video from the chat media
      await A.click('button[aria-label="Video message"]')
      await page.waitForTimeout(1500)
      await A.click('button[aria-label="Video message"]')
      await A.waitForSelector('.msg.me video.note')
      await B.waitForFunction(() => [...document.querySelectorAll<HTMLVideoElement>('.msg video.note')].some((v) => v.src.startsWith('blob:')), null, { timeout: 30000 })

      // holo from A's studio into the chat: a real message (from A's account), the "sent" event as the studio posts it
      const h = await upload(`${s.base}/api/v1/messages`, { mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'once' },
        { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') }, tokenA)
      expect(h.status).toBe(202)
      await A.click('.holo-btn')
      st = await frameOf(page, '/?app=1&profile=a')
      await st.evaluate((b) => window.parent.postMessage({ type: 'holo:sent', id: b.id, token: b.token, url: b.url, delete_key: b.delete_key, lifetime: 'once', mode: 'flat', effect: 'clean' }, location.origin), h.json)
      await A.waitForSelector('.msg.holo >> text=one-time')
      await B.waitForSelector('.msg.holo >> text=view once')
      await B.waitForSelector('.msg.holo >> text=◉ Hologram', { timeout: 60000 })
      // B views with its own account; a chat one-time holo cannot be opened by link without an account
      await B.click('.msg.holo')
      await frameOf(page, `/m/${h.json.token}?app=1&profile=b`)
      expect((await getJson(`${s.base}/api/v1/bundles/${h.json.token}/manifest.json`)).json.code).toBe('members_only')
    } finally { await ctx.close() }
  }, 240000)

  it('moving to a new phone with a code and deleting the account', async () => {
    const ctx = await phoneContext(browser, { viewport: { width: 1400, height: 950 }, isMobile: false, hasTouch: false, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    try {
      await page.goto(`${s.base}/emu.html?phones=2`)
      const A = await frameOf(page, 'profile=a'), B = await frameOf(page, 'profile=b')
      const n = `mov_${Date.now().toString(36).slice(-5)}`
      await A.waitForSelector('text=Your nick')
      await A.fill('input', n)
      await A.click('text=Done')
      await A.click('.tabs >> text=Profile')
      await A.click('button:has-text("Move to another phone")')
      const code = (await A.textContent('.transfer-code'))!.trim()
      expect(code).toMatch(/^[a-z0-9]{10}$/)
      // B is the "new phone": enters the code on the first screen and ends up in the same account
      await B.waitForSelector('text=Already have an account?')
      await B.fill('input[placeholder="code from your old phone"]', code)
      await B.click('button:has-text("Sign in")')
      await B.click('.tabs >> text=Profile')
      await B.waitForSelector(`h3:has-text("@${n}")`)
      // B deletes the account: the second tap confirms; then the nick is free
      const del = B.locator('button:has-text("Delete account")')
      await del.click()
      await del.click()
      await B.waitForSelector('text=Your nick')
      expect((await getJson(`${s.base}/api/v2/users/${n}`)).status).toBe(404)
    } finally { await ctx.close() }
  }, 120000)

  it('the catalog tells the app whether rights are locked and test purchases are available', async () => {
    const c = await getJson(`${s.base}/api/v2/catalog`)
    expect(c.json.enforced).toBe(true)
    expect(c.json.test_purchases).toBe(true)
  })
})
