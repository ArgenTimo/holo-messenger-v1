import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execSync } from 'node:child_process'
import type { Browser } from 'playwright-core'
import { startServer, getJson, lanAddress, type RunningServer } from '../helpers/server'
import { validateBundle } from '../../src/worker/validate-bundle'
import ru from '../../src/client/i18n/locales/ru.json'
import { launch, phoneContext, sleep } from './browser'
import { join } from 'node:path'

describe('S1 sender in the browser', () => {
  let s: RunningServer
  let browser: Browser
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer()
    browser = await launch()
  })
  afterAll(async () => { await browser?.close(); await s?.stop() })

  it('recorded 6 s → volumetric → sent → link and QR to the LAN address → ready, bundle valid', async () => {
    const ctx = await phoneContext(browser)
    const page = await ctx.newPage()
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.goto(s.base + '/')
    await page.click('#btn-record')
    await page.waitForFunction(() => document.body.dataset.state === 'recording')
    await sleep(6200)
    await page.click('#btn-record')
    await page.waitForFunction(() => document.body.dataset.state === 'recorded')
    await page.click('#btn-next')
    await page.click('#mode-volumetric')
    await page.click('#btn-send')
    await page.waitForSelector('#link-box:not([hidden])', { timeout: 15000 }) // the QR is behind "Show QR code"; the link is the main thing
    const url = await page.inputValue('#link')
    expect(url).toMatch(new RegExp(`^https://${lanAddress().replace(/\./g, '\\.')}:\\d+/m/[2-9A-HJ-NP-Za-km-z]{12}$`))
    await page.waitForFunction(() => document.body.dataset.state === 'ready-sent', null, { timeout: 60000 })
    const token = url.split('/m/')[1]
    const m = await getJson(`${s.base}/api/v1/bundles/${token}/manifest.json`)
    expect(m.status).toBe(200)
    expect(m.json.mode).toBe('volumetric')
    expect(await validateBundle(join(s.storage, 'bundles', m.json.id))).toEqual([])
    expect(errors).toEqual([])
    await ctx.close()
  })

  it('A1: without a microphone recording does not start (instead of producing a silent video)', async () => {
    const ctx = await phoneContext(browser)
    // the browser returns a stream without audio tracks, as with the microphone off
    await ctx.addInitScript(() => {
      const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
      navigator.mediaDevices.getUserMedia = async (c) => {
        const st = await orig(c)
        st.getAudioTracks().forEach((t) => { t.stop(); st.removeTrack(t) })
        return st
      }
    })
    const page = await ctx.newPage()
    await page.goto(s.base + '/')
    // access is granted: the camera tries to turn on by itself (or on the first tap) — and stops at the missing microphone
    await sleep(1000)
    if (await page.isVisible('#btn-record')) await page.click('#btn-record')
    await page.waitForFunction((t) => document.getElementById('record-error')!.textContent === t, ru['rec.noMic'], { timeout: 5000 })
    expect(await page.evaluate(() => document.body.dataset.state)).toBe('ready')
    // one way forward: "Try again" (with "how to allow"), the main button steps aside
    expect(await page.isVisible('#btn-retry')).toBe(true)
    expect(await page.isHidden('#record-controls')).toBe(true)
    await page.click('#btn-retry')
    await sleep(800)
    expect(await page.evaluate(() => document.body.dataset.state), 'still no recording without a microphone').toBe('ready')
    expect(await page.textContent('#record-error')).toBe(ru['rec.noMic'])
    await ctx.close()
  })
})
