import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import type { Browser } from 'playwright-core'
import { startServer, postForm, waitStatus, type RunningServer } from '../helpers/server'
import { PRESETS } from '../../src/shared/effects'
import { launch, phoneContext, sleep } from './browser'

const ru = JSON.parse(readFileSync('src/client/i18n/locales/ru.json', 'utf8')) as Record<string, string>

// Small improvements (2026-10-09): reply loop, "Copied" reverts, name in the tab title, haptic feedback, space key
describe('small things', () => {
  let s: RunningServer
  let browser: Browser
  let token: string
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer()
    const r = await postForm(`${s.base}/api/v1/messages`, { mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7', sender_name: 'José' },
      { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready')
    token = r.json.token
    browser = await launch()
  })
  afterAll(async () => { await browser?.close(); await s?.stop() })

  it('recipient: tab title names the sender; reply buttons open the studio as a reply; space — play/pause', async () => {
    const page = await (await phoneContext(browser)).newPage()
    await page.goto(`${s.base}/m/${token}`)
    await page.waitForFunction(() => document.body.dataset.state === 'splash')
    expect(await page.title()).toBe(ru['view.from'].replace('{name}', 'José')) // the name stays in the nominative case, no grammatical gender
    // the reply knows whom it is for (the studio titles it "Reply → José" and addresses the share text)
    for (const id of ['#btn-reply', '#btn-reply-end', '#splash-reply']) expect(await page.getAttribute(id, 'href'), id).toBe(`/?reply=1&to=${encodeURIComponent('José')}`)
    await page.click('#btn-view')
    await page.waitForFunction(() => (window as any).__holo.frames > 3)
    // "View" starts playback at once (no second tap); Space pauses and resumes
    await page.waitForFunction(() => (window as any).__holo.player.playing)
    await page.keyboard.press('Space')
    await page.waitForFunction(() => !(window as any).__holo.player.playing)
    await page.keyboard.press('Space')
    await page.waitForFunction(() => (window as any).__holo.player.playing)
  })

  it('sender replying: "reply" title, share text is about a reply; space records; haptics; "Copied" reverts', async () => {
    const ctx = await phoneContext(browser)
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'])
    const page = await ctx.newPage()
    await page.addInitScript(() => {
      (window as any).__buzz = []
      ;(navigator as any).vibrate = (p: unknown) => { (window as any).__buzz.push(p); return true }
      ;(navigator as any).share = (d: unknown) => { (window as any).__shared = d; return Promise.resolve() }
    })
    await page.goto(s.base + '/?reply=1')
    expect(await page.textContent('h1')).toBe(ru['rec.replyTitle'])
    await page.keyboard.press('Space')
    await page.waitForFunction(() => document.body.dataset.state === 'recording')
    await sleep(6200)
    await page.keyboard.press('Space')
    await page.waitForFunction(() => document.body.dataset.state === 'recorded')
    expect((await page.evaluate(() => (window as any).__buzz)).length, 'start and stop give feedback').toBeGreaterThanOrEqual(2)
    await page.click('#btn-next')
    await page.click('#btn-send')
    await page.waitForSelector('#link-box:not([hidden])')
    await page.click('#btn-share')
    expect((await page.evaluate(() => (window as any).__shared)).text).toBe(ru['share.replyText'])
    await page.click('#btn-copy')
    // clipboard writes are async — the confirmation appears after it
    await page.waitForFunction((t) => document.getElementById('btn-copy')!.textContent === t, ru['sent.copied'], { timeout: 3000 })
    await page.waitForFunction((t) => document.getElementById('btn-copy')!.textContent === t, ru['sent.copy'], { timeout: 5000 })
  }, 120000)
})
