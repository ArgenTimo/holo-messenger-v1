import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import type { Browser, Frame, Page } from 'playwright-core'
import { startServer, getJson, type RunningServer } from '../helpers/server'
import { upload, api, account } from '../helpers/api'
import { PRESETS } from '../../src/shared/effects'
import { launch, phoneContext } from './browser'

// Mobile app emulator (docs/mobile/08, docs/ux-upgrade-2026-10-11.md A1–A9): two "phones" /emu.html → /app.html?profile=a|b,
// each with its own account; everything on the real API — onboarding with a live nick check, friends (and the requester
// learning it was accepted), chat with send button, ticks, typing, reply, video note, holo poster and one-time privacy,
// the person menu (block/report reachable), real confirm dialogs, store deep link and purchase.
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
      const f = page.frames().find((x) => x.url().includes(part) && !x.isDetached())
      if (f && await f.evaluate(() => document.readyState === 'complete').catch(() => false)) return f
      await page.waitForTimeout(100)
    }
    throw new Error(`no frame ${part}`)
  }
  const onboard = async (f: Frame, nick: string) => {
    await f.click('text=Get started')
    await f.fill('.nick-field input', 'ab')
    await f.waitForSelector('.field-state.bad >> text=At least 3 characters') // the rule is shown before pressing anything
    await f.fill('.nick-field input', nick)
    await f.waitForSelector(`.field-state.good >> text=@${nick} is available`)
    await f.click('button:has-text("Continue")')
    await f.waitForSelector('.tabs')
  }
  const addFriend = async (f: Frame, nick: string) => {
    await f.click('.tabs [data-tab=contacts]')
    await f.waitForSelector('.add-card')
    await f.fill('.add-card .nick-field input', nick)
    await f.waitForSelector(`.field-state.good >> text=@${nick} found`)
    await f.click('.add-card button.primary')
  }

  it('two phones: onboarding, friends, chat (send, ticks, typing, reply), video note, holo poster and one-time privacy, menus, store', async () => {
    const ctx = await phoneContext(browser, { viewport: { width: 1400, height: 950 }, isMobile: false, hasTouch: false, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    try {
      await page.goto(`${s.base}/emu.html?phones=2`)
      await page.waitForSelector('#status .on') // rights locked, test receipts
      const A = await frameOf(page, 'profile=a'), B = await frameOf(page, 'profile=b')
      const stamp = Date.now().toString(36).slice(-5)
      const [na, nb] = [`ann_${stamp}`, `bob_${stamp}`]
      await onboard(A, na)
      await onboard(B, nb)
      const tokenA = await A.evaluate(() => JSON.parse(localStorage.getItem('holo.app.a.token')!))

      // friends: a request → B sees it (badge + banner); B accepts → A learns it was accepted
      await A.click('.tabs [data-tab=contacts]')
      await A.waitForSelector('.add-card')
      await A.fill('.add-card .nick-field input', 'nobody_here')
      await A.waitForSelector('.field-state.bad >> text=No one with the nick @nobody_here')
      await addFriend(A, nb)
      await A.waitForSelector('text=Sent requests')
      await B.waitForSelector(`#toast >> text=@${na} wants to be friends`)
      await B.waitForSelector('.tabs [data-tab=contacts] .tab-badge:not([hidden]) >> text=1')
      await B.click('.tabs [data-tab=contacts]')
      await B.click(`[data-person="${na}"] button:has-text("Accept")`)
      await B.waitForSelector(`#toast >> text=You and @${na} are friends now`) // accepting is not a dead end: "Say hi"
      expect(await B.isVisible('#toast button:has-text("Say hi")')).toBe(true)
      await A.waitForSelector(`#toast >> text=@${nb} accepted your request`)

      // A1: the person menu opens (it used to be replaced by a re-render) — block asks a real confirmation
      await B.click(`[data-person="${na}"] button[aria-label="More about @${na}"]`)
      await B.waitForSelector('.action-sheet >> text=Block')
      expect(await B.isVisible('.action-sheet >> text=Report')).toBe(true)
      await B.click('.action-sheet >> text=Block')
      await B.waitForSelector('.dialog >> text=They will not be able to find you')
      await B.click('.dialog button:has-text("Cancel")')
      expect((await api(s.base, 'GET', '/api/v2/friends', undefined, tokenA)).json.friends.map((x: any) => x.nick), 'cancel blocks nothing').toEqual([nb])

      // chat: the send button appears with text; ticks turn "read" when B opens it; typing shows in the header
      await A.click('.tabs [data-tab=contacts]')
      await A.click(`[data-person="${nb}"] .ri-hit`)
      await A.waitForSelector('.feed-empty >> text=Say hi')
      expect(await A.isVisible('.compose .send-btn')).toBe(false)
      await A.fill('#composer-input', 'hello')
      await A.waitForSelector('.compose .send-btn')
      await A.click('.compose .send-btn')
      await A.waitForSelector('.msg.me >> text=hello')
      await A.waitForSelector('.msg.me .tick[aria-label="Sent"]')
      await B.waitForSelector(`#toast >> text=@${na}: hello`)
      await B.click('#toast button:has-text("Open")')
      await B.waitForSelector('.msg >> text=hello')
      await A.waitForSelector('.msg.me .tick[aria-label="Read"]')
      await B.type('#composer-input', 'hi')
      await A.waitForSelector('#chat-sub.typing >> text=typing…')
      await B.fill('#composer-input', '')

      // reply via the message menu (right click = long press)
      await B.click('.msg >> text=hello', { button: 'right' })
      await B.click('.action-sheet >> text=Reply')
      await B.waitForSelector('.reply-bar >> text=hello')
      await B.fill('#composer-input', 'hi back')
      await B.press('#composer-input', 'Enter')
      await A.waitForSelector('.msg:not(.me) .quote >> text=hello')
      await A.waitForSelector('.msg:not(.me) >> text=hi back')

      // reaction from the lifted-message menu → the other phone sees it live; tap your chip to take it back
      await B.click('.msg >> text=hello', { button: 'right' })
      await B.waitForSelector('.msg-menu .lifted >> text=hello')
      await B.click('.react-bar button[aria-label="React ❤️"]')
      await A.waitForSelector('.msg.me .react-chip >> text=1')
      await B.click('.react-chip.on')
      await A.waitForSelector('.msg.me .react-chip', { state: 'detached' })
      // edit own text: the composer becomes an edit field; the other side gets "edited"
      await A.click('.msg.me >> text=hello', { button: 'right' })
      await A.click('.action-sheet >> text=Edit')
      await A.waitForSelector('.reply-bar >> text=Edit message')
      await A.fill('#composer-input', 'hello there')
      await A.press('#composer-input', 'Enter')
      await B.waitForSelector('.msg:not(.me) >> text=hello there')
      await B.waitForSelector('.msg:not(.me) .edited')

      // video note: recording bar with a timer → preview → send; the other side gets a playable circle
      await A.click('button[aria-label="Record a video message"]')
      await A.waitForSelector('#rec-bar .rec-time')
      await page.waitForTimeout(1500)
      await A.click('button[aria-label="Stop recording"]')
      await A.waitForSelector('#rec-bar.preview button[aria-label="Send"]')
      await A.click('#rec-bar.preview button[aria-label="Send"]')
      await A.waitForSelector('.msg.me .note-box')
      await B.waitForFunction(() => [...document.querySelectorAll<HTMLVideoElement>('.note-box video')].some((v) => v.src.startsWith('blob:')), null, { timeout: 30000 })

      // holo from A's studio into the chat: a poster of the sender's frame for a normal holo…
      const send = async (lifetime: string) => {
        const h = await upload(`${s.base}/api/v1/messages`, { mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime },
          { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') }, tokenA)
        expect(h.status).toBe(202)
        await A.click('.compose .holo-btn')
        const st = await frameOf(page, '/?app=1&profile=a')
        await st.evaluate((b) => window.parent.postMessage({ type: 'holo:sent', id: b.id, token: b.token, url: b.url, delete_key: b.delete_key, lifetime: 'days_7' }, location.origin), h.json)
        await A.waitForSelector('#sheet[hidden]', { state: 'attached', timeout: 15000 })
        return h.json
      }
      await send('days_7')
      await B.waitForSelector('.holo-card .cta >> text=View in your room', { timeout: 60000 })
      await B.waitForSelector('.holo-art.has-poster', { timeout: 20000 })
      // …and never a face for a one-time one
      await send('once')
      await B.waitForFunction(() => document.querySelectorAll('.holo-card .cta').length >= 2, null, { timeout: 60000 })
      await B.waitForSelector('.holo-chips >> text=One-time')
      const onceArt = B.locator('.holo-card', { has: B.locator('text=One-time') }).locator('.holo-art')
      expect(await onceArt.getAttribute('class')).not.toContain('has-poster')
      expect(await onceArt.evaluate((el) => getComputedStyle(el).backgroundImage)).not.toContain('blob:')
      // B opens it in the full-screen viewer with B's account; on closing, the card says "Opened" and invites nothing
      await B.click('.holo-card:has-text("One-time")')
      const viewer = await frameOf(page, '/m/')
      await viewer.waitForFunction(() => (window as any).__holo?.manifest, null, { timeout: 30000 }).catch(() => {})
      await B.click('#sheet-close')
      const onceCard = B.locator('.holo-card', { has: B.locator('text=One-time') })
      await onceCard.locator('.holo-foot >> text=Opened').waitFor()
      expect(await onceCard.locator('.cta').count()).toBe(0)
      // the sender learns it at once: "Opened 12:34" on their own card
      await A.waitForSelector('.msg.me .holo-card:has-text("One-time") .hstatus >> text=Opened', { timeout: 20000 })

      // a locked effect from the studio → the store opens at the right pack
      await A.click('.compose .holo-btn')
      const st = await frameOf(page, '/?app=1&profile=a')
      await st.evaluate(() => window.parent.postMessage({ type: 'holo:locked', features: ['effect:ice'], products: ['pack.elements', 'pro'] }, location.origin))
      await A.waitForSelector('#toast >> text=part of a paid pack')
      await A.click('#toast button:has-text("See options")')
      await A.waitForSelector('[data-sku="pack.elements"].focus')
      await A.click('[data-sku="pack.elements"] button:has-text("Buy")')
      await A.waitForSelector('.celebrate >> text=Elements pack is yours')
      await A.click('.celebrate button:has-text("Later")')
      await A.waitForSelector('[data-sku="pack.elements"] .owned')
      expect((await api(s.base, 'GET', '/api/v2/me/entitlements', undefined, tokenA)).json.features).toContain('effect:ice')
      // no developer text in product screens
      expect(await A.textContent('body')).not.toMatch(/fake:|402|docs\/mobile/)
    } finally { await ctx.close() }
  }, 300000)

  it('moving to a new phone by code (with QR and countdown) and deleting the account by typing the nick', async () => {
    const ctx = await phoneContext(browser, { viewport: { width: 1400, height: 950 }, isMobile: false, hasTouch: false, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    try {
      await page.goto(`${s.base}/emu.html?phones=2`)
      const A = await frameOf(page, 'profile=a'), B = await frameOf(page, 'profile=b')
      const n = `mov_${Date.now().toString(36).slice(-5)}`
      await onboard(A, n)
      await A.click('.tabs [data-tab=profile]')
      await A.click('.menu-item:has-text("Move to another phone")')
      await A.waitForSelector('img.qr[src^="data:image/png"]')
      await A.waitForSelector('.countdown >> text=Valid for')
      const code = (await A.textContent('.transfer-code'))!.replace(/\s/g, '')
      expect(code).toMatch(/^[a-z0-9]{10}$/)
      // B — the "new phone": "I already have an account" → the code → the same account
      await B.click('text=I already have an account')
      await B.fill('.code-input', code)
      await B.click('button:has-text("Sign in")')
      await B.click('.tabs [data-tab=profile]')
      await B.waitForSelector(`.profile-head >> text=@${n}`)
      // deletion: a screen with the consequences; the button works only after typing the nick
      await B.click('.menu-item:has-text("Delete account")')
      await B.waitForSelector(`text=the nick @${n} becomes free`)
      const del = B.locator('button:has-text("Delete my account")')
      expect(await del.isDisabled()).toBe(true)
      await B.fill(`input[aria-label="Type ${n} to confirm"]`, n)
      await del.click()
      await B.waitForSelector('text=Get started')
      expect((await getJson(`${s.base}/api/v2/users/${n}`)).status).toBe(404)
    } finally { await ctx.close() }
  }, 120000)

  it('invite link: the app shows who invites and asks first — nothing is sent until "Add friend"', async () => {
    const stamp = Date.now().toString(36).slice(-5)
    const [na, nb] = [`inv_a_${stamp}`, `inv_b_${stamp}`]
    const host = await account(s.base, na)
    const code = (await api(s.base, 'GET', '/api/v2/me', undefined, host)).json.referral_code
    const ctx = await phoneContext(browser)
    const page = await ctx.newPage()
    try {
      // a new phone opened from the invitation (the account is created from it — a real invite)
      await page.goto(`${s.base}/app.html?profile=inv${stamp}&ref=${code}`)
      const start = page.locator('button:has-text("Get started")')
      if (await start.count()) await start.click()
      await page.fill('input', nb)
      await page.locator('button:has-text("Continue"), button:has-text("Done")').first().click()
      const dialog = page.locator('.dialog', { hasText: `@${na} invites you` })
      await dialog.waitFor()
      expect((await api(s.base, 'GET', '/api/v2/friends', undefined, host)).json.friends, 'nothing is sent before the tap').toEqual([])
      await dialog.locator('[data-confirm]').click()
      await page.waitForSelector(`text=You and @${na} are friends now`)
      expect((await api(s.base, 'GET', '/api/v2/friends', undefined, host)).json.friends.map((x: any) => x.nick)).toContain(nb)
    } finally { await ctx.close() }
  }, 120000)

  it('the catalog tells the app whether rights are locked and whether test purchases work', async () => {
    const c = await getJson(`${s.base}/api/v2/catalog`)
    expect(c.json.enforced).toBe(true)
    expect(c.json.test_purchases).toBe(true)
  })
})
