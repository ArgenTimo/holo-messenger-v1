import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execSync } from 'node:child_process'
import type { Browser, Frame } from 'playwright-core'
import { startServer, type RunningServer } from '../helpers/server'
import ru from '../../src/client/i18n/locales/ru.json'
import { launch, phoneContext, sleep } from './browser'

// The studio inside the app (?app=1): it says who the hologram is for, and "one-time" is a chip right by Send
describe('studio in the app', () => {
  let s: RunningServer
  let browser: Browser
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer()
    browser = await launch()
  }, 120000)
  afterAll(async () => { await browser?.close(); await s?.stop() })

  it('"Hologram → @anna" on the record screen and in the studio; the one-time chip sits in the send bar', async () => {
    const ctx = await phoneContext(browser)
    const page = await ctx.newPage()
    try {
      await page.goto(s.base + '/emu.html')
      await page.evaluate((src) => { document.body.innerHTML = `<iframe src="${src}" style="width:390px;height:800px;border:0"></iframe>` }, '/?app=1&profile=a&to=%40anna')
      let frame: Frame | undefined
      for (let i = 0; !frame && i < 50; i++) { await sleep(100); frame = page.frames().find((f) => f.url().includes('app=1')) }
      await frame!.waitForFunction(() => document.body.dataset.state === 'ready')
      const want = ru['app.holoTo'].replace('{name}', '@anna')
      expect(await frame!.textContent('#record-title')).toBe(want)
      expect(await frame!.textContent('#to-line')).toBe(want)
      expect(await frame!.$eval('#once-toggle', (e) => !!e.closest('.send-bar'))).toBe(true)
      expect(await frame!.textContent('#once-toggle')).toContain(ru['studio.onceChip'])
    } finally { await ctx.close() }
  }, 60000)
})
