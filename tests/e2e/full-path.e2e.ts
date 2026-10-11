import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execSync } from 'node:child_process'
import type { Browser } from 'playwright-core'
import { startServer, type RunningServer } from '../helpers/server'
import { launch, phoneContext, sleep } from './browser'

// End-to-end path 1–9 from the night task in one run: two "phones" — sender and recipient.
describe('end-to-end path 1–9', () => {
  let s: RunningServer
  let browser: Browser
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer()
    browser = await launch()
  })
  afterAll(async () => { await browser?.close(); await s?.stop() })

  it('record → mode → effect → send → link+QR → open on another device → watch → "Record a reply"', async () => {
    const errors: string[] = []
    const senderCtx = await phoneContext(browser)
    const sender = await senderCtx.newPage()
    sender.on('pageerror', (e) => errors.push(`sender: ${e.message}`))
    await sender.goto(s.base + '/')
    // 1. record a circle with sound
    await sender.click('#btn-record')
    await sleep(6200)
    await sender.click('#btn-record')
    await sender.waitForFunction(() => document.body.dataset.state === 'recorded')
    await sender.click('#btn-next')
    // 2. mode, 3. effect with preview
    await sender.click('#mode-volumetric')
    await sender.waitForFunction(() => (window as any).__holo?.studioReady === true)
    await sender.click('[data-effect="vhs"]')
    // 4. send → progress → link and QR
    await sender.click('#btn-send')
    await sender.waitForSelector('#link-box:not([hidden])')
    const link = await sender.inputValue('#link')
    expect(link.startsWith(s.base + '/m/')).toBe(true)
    await sender.waitForFunction(() => document.body.dataset.state === 'ready-sent', null, { timeout: 60000 })
    // the sender is done; its 3D preview in software GL must not steal frames from the recipient
    await senderCtx.close()

    // 5. another device
    const viewer = await (await phoneContext(browser)).newPage()
    viewer.on('pageerror', (e) => errors.push(`recipient: ${e.message}`))
    await viewer.goto(link)
    await viewer.waitForFunction(() => document.body.dataset.state === 'splash')
    await viewer.click('#btn-view')
    // 6. AR is unavailable in headless → 3D viewer (A5); 7. controls
    await viewer.waitForFunction(() => (window as any).__holo.frames > 5)
    expect(await viewer.evaluate(() => (window as any).__holo.manifest.effect.id)).toBe('vhs')
    expect(await viewer.evaluate(() => (window as any).__holo.manifest.mode)).toBe('volumetric')
    // 8. with sound, walking around — "View" already started playback (no second tap)
    await viewer.waitForFunction(() => (window as any).__holo.player.playing)
    // Chrome's fake microphone beeps once a second: take the peak over 1.5 s, not a single value
    const rms = await viewer.evaluate(async () => {
      const a = (window as any).__holo.player.audio
      let peak = 0
      const t0 = performance.now()
      while (performance.now() - t0 < 1500) { peak = Math.max(peak, a.rms()); await new Promise((r) => setTimeout(r, 20)) }
      return peak
    })
    expect(rms).toBeGreaterThan(0.001)
    await viewer.evaluate(() => { const h = (window as any).__holo; h.camera.position.set(-0.6, 0.3, -0.5); h.controls.update() })
    await sleep(300)
    // to the end → "Record a reply" → 9. back to step 2
    await viewer.evaluate(() => { const p = (window as any).__holo.player; p.seek(p.duration - 0.5) })
    await viewer.waitForSelector('#end-card:not([hidden])', { timeout: 10000 })
    await viewer.click('#btn-reply-end')
    await viewer.waitForSelector('#btn-record', { state: 'visible' })
    await viewer.click('#btn-record')
    await viewer.waitForFunction(() => document.body.dataset.state === 'recording')
    expect(errors).toEqual([])
  }, 180000)
})
