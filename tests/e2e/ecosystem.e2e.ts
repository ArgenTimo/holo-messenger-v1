import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execSync } from 'node:child_process'
import type { Browser } from 'playwright-core'
import { startServer, type RunningServer } from '../helpers/server'
import ru from '../../src/client/i18n/locales/ru.json'
import { launch, phoneContext } from './browser'

// "HOLO" button in the corner: links to the other HOLO platform products (mock list, addresses from HOLO_ECOSYSTEM)
describe('HOLO ecosystem menu', () => {
  let s: RunningServer
  let browser: Browser
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer({ HOLO_ECOSYSTEM: 'studio=https://studio.example' })
    browser = await launch()
  }, 120000)
  afterAll(async () => { await browser?.close(); await s?.stop() })

  it('opens from the corner: this product marked, a product with an address is a link, the rest are "soon"', async () => {
    const ctx = await phoneContext(browser)
    const page = await ctx.newPage()
    try {
      await page.goto(s.base + '/')
      expect(await page.isVisible('#eco-menu')).toBe(false)
      await page.click('#eco-toggle')
      await page.waitForSelector('#eco-menu [data-product="studio"][href="https://studio.example"]')
      expect(await page.textContent('#eco-menu .eco-title')).toBe(ru['eco.title'])
      expect(await page.textContent('#eco-menu .current small')).toBe(ru['eco.here'])
      expect(await page.textContent('#eco-menu [data-product="viewer"] small')).toBe(ru['eco.soon'])
      await page.click('h1, body', { position: { x: 5, y: 400 } })
      expect(await page.isVisible('#eco-menu')).toBe(false)
    } finally { await ctx.close() }
  }, 60000)
})
