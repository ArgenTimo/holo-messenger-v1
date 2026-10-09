import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execSync } from 'node:child_process'
import type { Browser } from 'playwright-core'
import { startServer, getJson, lanAddress, type RunningServer } from '../helpers/server'
import { validateBundle } from '../../src/worker/validate-bundle'
import { launch, phoneContext, sleep } from './browser'
import { join } from 'node:path'

describe('S1 отправитель в браузере', () => {
  let s: RunningServer
  let browser: Browser
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npx vite build', { stdio: 'ignore' })
    s = await startServer()
    browser = await launch()
  })
  afterAll(async () => { await browser?.close(); await s?.stop() })

  it('записал 6 с → объёмный → отправил → ссылка и QR на адрес сети → готово, бандл валиден', async () => {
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
    await page.waitForSelector('#qr:not([hidden])', { timeout: 15000 })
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

  it('A1: без микрофона запись не стартует (а не отдаёт немое видео)', async () => {
    const ctx = await phoneContext(browser)
    // браузер отдаёт поток без звуковых дорожек — как при выключенном микрофоне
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
    await page.click('#btn-record')
    await sleep(1500)
    expect(await page.evaluate(() => document.body.dataset.state)).toBe('ready')
    expect(await page.textContent('#record-error')).toMatch(/микрофон/i)
    await ctx.close()
  })
})
