import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execSync } from 'node:child_process'
import { mkdirSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Browser, Page } from 'playwright-core'
import { startServer, type RunningServer } from '../helpers/server'
import { launch, phoneContext, sleep } from './browser'

const W = 256, H = Math.round((256 * 910) / 512)
const still = async (page: Page) => Uint8Array.from(Buffer.from(await page.evaluate(() => (window as any).__holo.still(2)), 'base64'))
const lumaAt = (px: Uint8Array, u: number, v: number) => { const i = (Math.round(v * (H - 1)) * W + Math.round(u * (W - 1))) * 4; return (px[i] + px[i + 1] + px[i + 2]) / 3 }

// Landscape camera (common on Android): "full frame" — bars above and below, "closer" — fill.
describe('the "Frame" control in the studio', () => {
  let s: RunningServer
  let browser: Browser
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer()
    mkdirSync('tests/.tmp', { recursive: true })
    const y4m = resolve('tests/.tmp/camera-landscape.y4m')
    if (!existsSync(y4m)) execSync(`ffmpeg -hide_banner -loglevel error -y -f lavfi -i testsrc2=s=640x360:r=15:d=3 -pix_fmt yuv420p ${y4m}`)
    browser = await launch([`--use-file-for-fake-video-capture=${y4m}`])
  })
  afterAll(async () => { await browser?.close(); await s?.stop() })

  it('default — full frame (bars top/bottom); "Closer" — fill; the volume is rebuilt with the new frame', async () => {
    const page = await (await phoneContext(browser)).newPage()
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.goto(s.base + '/')
    await page.click('#btn-record')
    await sleep(6200)
    await page.click('#btn-record')
    await page.waitForFunction(() => document.body.dataset.state === 'recorded')
    await page.click('#btn-next')
    await page.waitForFunction(() => (window as any).__holo?.studioReady === true)
    await page.click('[data-effect="clean"]') // no effect noise: only the frame is checked
    await page.click('[data-shape="square"]') // a square nearly the whole frame — bars are visible
    const whole = await still(page)
    expect(Number(await page.inputValue('#frame-zoom'))).toBe(0)
    // middle of the height — picture; near the top of the square — bar (a landscape frame is fitted by width)
    expect(lumaAt(whole, 0.5, 0.5)).toBeGreaterThan(30)
    expect(lumaAt(whole, 0.5, 0.29)).toBeLessThan(12) // a 640×360 frame fitted by width spans ≈0.34–0.66 of the height
    await page.evaluate(() => { const el = document.getElementById('frame-zoom') as HTMLInputElement; el.value = '1'; el.dispatchEvent(new Event('input')); el.dispatchEvent(new Event('change')) })
    const close = await still(page)
    expect(lumaAt(close, 0.5, 0.29)).toBeGreaterThan(30) // filled

    // volume: the draft is built with the chosen frame
    await page.click('#mode-volumetric')
    // the preview renders only when on screen: scroll back to it, as a person who wants to look would
    await page.evaluate(() => document.getElementById('volume-preview')!.scrollIntoView())
    await page.waitForFunction(() => (window as any).__holo.volume?.frames > 5, null, { timeout: 60000 })
    const drafts = () => readdirSync(join(s.storage, 'messages')).map((f) => JSON.parse(readFileSync(join(s.storage, 'messages', f), 'utf8'))).filter((r) => r.published === false && r.mode === 'volumetric')
    expect(drafts().map((r) => r.frame_zoom)).toEqual([1])
    await page.evaluate(() => { const el = document.getElementById('frame-zoom') as HTMLInputElement; el.value = '0'; el.dispatchEvent(new Event('input')); el.dispatchEvent(new Event('change')) })
    await page.waitForSelector('#volume-progress:not([hidden])', { timeout: 5000 })
    await page.waitForFunction(() => document.getElementById('volume-progress')!.hidden, null, { timeout: 60000 })
    expect(drafts().map((r) => r.frame_zoom).sort()).toEqual([0, 1])
    expect(errors).toEqual([])
  }, 180000)
})
