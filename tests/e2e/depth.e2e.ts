import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execSync } from 'node:child_process'
import type { Browser } from 'playwright-core'
import { startServer, getJson, type RunningServer } from '../helpers/server'
import { launch, phoneContext, sleep } from './browser'

// "How 3D" in the studio: only for the volumetric mode; the preview changes at once (no reprocessing);
// the friend gets the same relief the sender saw
describe('how 3D slider', () => {
  let s: RunningServer
  let browser: Browser
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer()
    browser = await launch()
  }, 120000)
  afterAll(async () => { await browser?.close(); await s?.stop() })

  it('hidden for flat; for 3D the preview relief follows the slider at once; the sent hologram has the same relief', async () => {
    const ctx = await phoneContext(browser)
    const page = await ctx.newPage()
    try {
      await page.goto(s.base + '/')
      await page.click('#btn-record')
      await page.waitForFunction(() => document.body.dataset.state === 'recording')
      await sleep(6200)
      await page.click('#btn-record')
      await page.waitForFunction(() => document.body.dataset.state === 'recorded')
      await page.click('#btn-next')
      await page.waitForFunction(() => (window as any).__holo?.studioReady === true)
      expect(await page.isHidden('#depth-row'), 'not for flat').toBe(true)

      await page.click('#mode-volumetric')
      await page.waitForSelector('#depth-row:not([hidden])')
      await page.waitForFunction(() => (window as any).__holo.volume?.manifest?.mode === 'volumetric' && (window as any).__holo.volume?.frames > 5, null, { timeout: 90000 })
      const before = await page.evaluate(() => (window as any).__holo.volume.depthScale as number)
      const setDepth = (v: number) => page.evaluate((v) => { const el = document.getElementById('depth') as HTMLInputElement; el.value = String(v); el.dispatchEvent(new Event('input')) }, v)
      await setDepth(2)
      expect(await page.textContent('#depth-label')).toBe('200%')
      const after = await page.evaluate(() => (window as any).__holo.volume.depthScale as number)
      expect(after / before).toBeCloseTo(2, 3)
      // remembered for the next time
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem('holo.studio')!).depth)).toBe(2)

      await page.click('#btn-send')
      await page.waitForSelector('#link-actions:not([hidden])', { timeout: 30000 })
      const token = (await page.evaluate(() => (document.getElementById('link') as HTMLInputElement).value)).split('/m/')[1]
      // the published draft may still be finishing: the manifest answers 409 until then
      let m = await getJson(`${s.base}/api/v1/bundles/${token}/manifest.json`)
      for (let i = 0; i < 60 && m.status === 409; i++) { await sleep(1000); m = await getJson(`${s.base}/api/v1/bundles/${token}/manifest.json`) }
      expect(m.status).toBe(200)
      const served = m.json.geometry.depth_scale
      expect(served, 'the friend gets what the sender saw').toBeCloseTo(after, 6)
    } finally { await ctx.close() }
  }, 180000)
})
