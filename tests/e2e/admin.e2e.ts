import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execSync } from 'node:child_process'
import type { Browser } from 'playwright-core'
import { startServer, type RunningServer } from '../helpers/server'
import { api, account } from '../helpers/api'
import { launch, phoneContext } from './browser'

// Moderation page (/admin.html): a wrong token is rejected; a report is shown as text; "remove & ban" needs a second click
const ADMIN = 'admin-token-for-e2e-1234567'
describe('moderation page', () => {
  let s: RunningServer
  let browser: Browser
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer({ HOLO_ADMIN_TOKEN: ADMIN })
    browser = await launch()
  }, 120000)
  afterAll(async () => { await browser?.close(); await s?.stop() })

  it('report → remove the message and ban the account; grants by nick', async () => {
    const stamp = Date.now().toString(36).slice(-5)
    const [na, nb] = [`mod_a_${stamp}`, `mod_b_${stamp}`]
    const [a, b] = [await account(s.base, na), await account(s.base, nb)]
    await api(s.base, 'POST', '/api/v2/friends', { nick: nb }, a)
    await api(s.base, 'POST', `/api/v2/friends/${na}/accept`, undefined, b)
    const cid = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)).json.id
    const m = (await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: '<b>nasty</b>' }, b)).json
    await api(s.base, 'POST', '/api/v2/reports', { reason: 'abuse', comment: 'insults', conversation_id: cid, message_id: m.id }, a)

    const ctx = await phoneContext(browser, { viewport: { width: 1100, height: 900 }, isMobile: false, hasTouch: false, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    try {
      await page.goto(`${s.base}/admin.html`)
      await page.fill('#token', 'x'.repeat(30))
      await page.click('#login button.primary')
      await page.waitForSelector('#error >> text=Token not accepted')
      await page.fill('#token', ADMIN)
      await page.click('#login button.primary')
      const card = page.locator('.card', { hasText: `@${nb}` })
      await card.waitFor()
      expect(await card.locator('.snapshot').textContent(), 'user text is shown as text, not markup').toBe('<b>nasty</b>')
      const ban = card.locator('button:has-text("ban")')
      await ban.click()
      expect((await api(s.base, 'GET', '/api/v2/me', undefined, b)).status, 'one click only arms it').toBe(200)
      await ban.click()
      await page.waitForFunction(() => !document.querySelector('#reports .card .actions'))
      expect((await api(s.base, 'GET', '/api/v2/me', undefined, b)).status, 'banned').toBe(401)
      expect((await api(s.base, 'GET', `/api/v2/conversations/${cid}/messages`, undefined, a)).json.messages[0].deleted).toBe(true)

      await page.click('[data-tab="grants"]')
      await page.fill('#grant [name=nick]', na)
      await page.selectOption('#grant [name=sku]', 'pro')
      await page.click('#grant button')
      await page.waitForSelector('#result >> text=201')
      expect((await api(s.base, 'GET', '/api/v2/me/entitlements', undefined, a)).json.features).toContain('quality:ultra')
    } finally { await ctx.close() }
  }, 120000)
})
