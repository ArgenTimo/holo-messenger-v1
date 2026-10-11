import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execSync } from 'node:child_process'
import type { Browser, Page } from 'playwright-core'
import { startServer, getJson, waitStatus, type RunningServer } from '../helpers/server'
import { applyKnobs, EFFECT_KNOBS } from '../../src/shared/effects'
import ru from '../../src/client/i18n/locales/ru.json'
import { launch, phoneContext, sleep } from './browser'

const STILL_T = 2.0

/** RGBA of a frame from the page hook __holo.still(t), base64. */
async function still(page: Page, t = STILL_T): Promise<Uint8Array> {
  const b64: string = await page.evaluate((t) => (window as any).__holo.still(t), t)
  return Uint8Array.from(Buffer.from(b64, 'base64'))
}

/** Mean absolute RGB difference where at least one frame has an image. */
function meanDiff(a: Uint8Array, b: Uint8Array): number {
  expect(a.length).toBe(b.length)
  let sum = 0, n = 0
  for (let i = 0; i < a.length; i += 4) {
    if (a[i + 3] < 8 && b[i + 3] < 8) continue
    sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2])
    n += 3
  }
  return sum / Math.max(1, n)
}

describe('S4 effects studio', () => {
  let s: RunningServer
  let browser: Browser
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer()
    browser = await launch()
  })
  afterAll(async () => { await browser?.close(); await s?.stop() })

  async function recordAndOpenStudio() {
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
    await page.waitForFunction(() => (window as any).__holo?.studioReady === true, null, { timeout: 15000 })
    return { page, errors }
  }

  it('all presets, three sliders; choosing a preset changes the preview at once', async () => {
    const { page, errors } = await recordAndOpenStudio()
    const ids = await page.$$eval('#effects [data-effect]', (b) => b.map((x) => (x as HTMLElement).dataset.effect))
    // there were 6 (docs/07); since 2026-10-09 — 8 more from the holo-effects studio
    expect(ids).toEqual((await import('../../src/shared/effects')).EFFECT_IDS)
    // each effect has its own three sliders + a shared "Color" (request 2026-10-09)
    expect(await page.$$eval('#knobs input[type=range]', (x) => x.length)).toBe(4)
    const labels = () => page.$$eval('#fx-knobs .knob-name', (x) => x.map((l) => l.textContent))
    const classic = await labels()
    const a = await still(page)
    await page.click('[data-effect="demon"]')
    const b = await still(page)
    expect(await labels()).toEqual(EFFECT_KNOBS.demon.map((k) => (ru as Record<string, string>)[`knob.demon.${k.key}`]))
    expect(await labels()).not.toEqual(classic)
    expect(meanDiff(a, b)).toBeGreaterThan(10)
    expect(errors).toEqual([])
  })

  it('the effect chosen in the studio matches what the recipient sees (one frame, two snapshots)', async () => {
    const { page } = await recordAndOpenStudio()
    await page.click('[data-effect="demon"]')
    await page.click('#fold-fx summary') // the effect's own sliders are folded ("Fine-tune the effect")
    await page.fill('#knob-fx-heat', '0.8')
    await page.dispatchEvent('#knob-fx-heat', 'input')
    await page.fill('#knob-hue', '0.15')
    await page.dispatchEvent('#knob-hue', 'input')
    const studioDemon = await still(page)
    await page.click('[data-effect="hologram_classic"]')
    const studioClassic = await still(page)
    await page.click('[data-effect="demon"]')
    await page.fill('#knob-fx-heat', '0.8')
    await page.dispatchEvent('#knob-fx-heat', 'input')

    await page.click('#btn-send')
    await page.waitForFunction(() => document.body.dataset.state === 'ready-sent', null, { timeout: 60000 })
    const token = (await page.inputValue('#link')).split('/m/')[1]

    // exactly the slider numbers went into the manifest
    const m = await getJson(`${s.base}/api/v1/bundles/${token}/manifest.json`)
    expect(m.json.effect.id).toBe('demon')
    const expected = applyKnobs('demon', { hue: 0.15, fx: { heat: 0.8 } })
    for (const [k, v] of Object.entries(expected)) {
      if (Array.isArray(v)) v.forEach((c, i) => expect(m.json.effect.params[k][i]).toBeCloseTo(c, 6))
      else expect(m.json.effect.params[k]).toBeCloseTo(v as number, 6)
    }

    const viewer = await (await phoneContext(browser)).newPage()
    await viewer.goto(`${s.base}/m/${token}`)
    await viewer.waitForFunction(() => document.body.dataset.state === 'splash')
    await viewer.click('#btn-view')
    await viewer.waitForFunction(() => (window as any).__holo.frames > 3)
    const received = await still(viewer)

    const same = meanDiff(studioDemon, received)
    const other = meanDiff(studioClassic, received)
    console.log(`difference studio↔recipient: same effect ${same.toFixed(2)}, other effect ${other.toFixed(2)} (of 255)`)
    expect(same).toBeLessThan(12)
    expect(other).toBeGreaterThan(same * 2.5)
  }, 180000)

  it('C2: scanlines live in world coordinates — move the message, the lines stay put', async () => {
    const ctx = await phoneContext(browser)
    const page = await ctx.newPage()
    await page.goto(s.base + '/')
    const r = await page.evaluate(() => (window as any).__holo.scanlineProbe())
    // Shift by half a scanline period: in world coordinates the on-screen pattern does not change,
    // in texture coordinates it would invert together with the image.
    expect(r.contrast).toBeGreaterThan(30)
    expect(r.shiftedDiff).toBeLessThan(r.contrast * 0.25)
  })
})
