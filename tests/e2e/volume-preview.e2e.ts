import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execSync } from 'node:child_process'
import type { Browser } from 'playwright-core'
import { startServer, getJson, type RunningServer } from '../helpers/server'
import ru from '../../src/client/i18n/locales/ru.json'
import { launch, phoneContext, sleep } from './browser'

// The sender switches to "Volumetric" → sees processing progress → spins the ready volume → sends that same one.
describe('volume preview in the studio', () => {
  let s: RunningServer
  let browser: Browser
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer({ HOLO_WORKER_DELAY_MS: '1500' }) // so the progress is visible
    browser = await launch()
  })
  afterAll(async () => { await browser?.close(); await s?.stop() })

  it('"Volumetric" → "building volume" bar → 3D: pause, no auto-rotate, finger spins → effect changes on the ready volume → sent without re-upload', async () => {
    const page = await (await phoneContext(browser)).newPage()
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    const posts: { url: string; hasVideo: boolean; hasPreviewId: boolean }[] = []
    page.on('request', (r) => {
      if (r.method() !== 'POST') return
      const body = r.postDataBuffer()?.toString('latin1') ?? ''
      posts.push({ url: new URL(r.url()).pathname, hasVideo: body.includes('name="video"'), hasPreviewId: body.includes('name="preview_id"') })
    })
    await page.goto(s.base + '/')
    await page.click('#btn-record')
    await sleep(6200)
    await page.click('#btn-record')
    await page.waitForFunction(() => document.body.dataset.state === 'recorded')
    await page.click('#btn-next')
    await page.waitForFunction(() => (window as any).__holo?.studioReady === true)

    await page.click('#mode-volumetric')
    await page.waitForSelector('#volume-progress:not([hidden])', { timeout: 5000 })
    expect(await page.textContent('#volume-progress')).toContain(ru['draft.volumetric.title'])
    await page.waitForFunction(() => (window as any).__holo.volume?.frames > 10, null, { timeout: 60000 })
    expect(await page.isHidden('#volume-progress')).toBe(true)
    expect(await page.evaluate(() => (window as any).__holo.volume.manifest.mode)).toBe('volumetric')

    // it does not spin by itself (request 2026-10-09: no rotation while adjusting)
    const still0 = await page.evaluate(() => (window as any).__holo.volume.camera.position.toArray())
    await sleep(800)
    const still1 = await page.evaluate(() => (window as any).__holo.volume.camera.position.toArray())
    expect(Math.hypot(still1[0] - still0[0], still1[2] - still0[2])).toBeLessThan(1e-4)
    // pause right on the preview: video stops, the scene keeps rendering; a second press resumes
    await page.click('#btn-preview-pause')
    const t0 = await page.evaluate(() => (window as any).__holo.volume.video.currentTime)
    const f0 = await page.evaluate(() => (window as any).__holo.volume.frames)
    await sleep(800)
    expect(await page.evaluate(() => (window as any).__holo.volume.video.paused)).toBe(true)
    expect(await page.evaluate(() => (window as any).__holo.volume.video.currentTime)).toBe(t0)
    await page.waitForFunction((f0) => (window as any).__holo.volume.frames > f0, f0, { timeout: 20000 }) // the scene renders while paused too
    expect(await page.getAttribute('#btn-preview-pause', 'aria-label')).toBe(ru['studio.resume'])
    await page.click('#btn-preview-pause')
    await page.waitForFunction(() => !(window as any).__holo.volume.video.paused)

    // touch: a finger on the preview rotates the camera
    const before = await page.evaluate(() => (window as any).__holo.volume.camera.position.toArray())
    const box = (await page.locator('#volume-preview canvas').boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2 + 120, box.y + box.height / 2, { steps: 8 })
    await page.mouse.up()
    const after = await page.evaluate(() => (window as any).__holo.volume.camera.position.toArray())
    expect(Math.hypot(after[0] - before[0], after[2] - before[2])).toBeGreaterThan(0.05)

    // size and lift above the projector — right below the preview, no scrolling, applied to the volume at once
    for (const id of ['#height', '#lift']) {
      const b = (await page.locator(id).boundingBox())!
      expect(b.y + b.height, `${id} visible without scrolling`).toBeLessThan(852)
    }
    await page.evaluate(() => { const el = document.getElementById('lift') as HTMLInputElement; el.value = '0.2'; el.dispatchEvent(new Event('input')) })
    expect(await page.evaluate(() => (window as any).__holo.volume.fit().lift)).toBeCloseTo(0.2, 3)
    expect(await page.textContent('#lift-label')).toBe(ru['studio.cm'].replace('{v}', '20'))

    // effect on the ready volume — no reprocessing
    await page.click('[data-effect="demon"]')
    expect(await page.evaluate(() => (window as any).__holo.volume.effectIndex())).toBe(2)

    // back and forth: flat is instant, volumetric comes from the ready draft
    await page.click('#mode-flat')
    expect(await page.isVisible('#volume-preview')).toBe(false)
    await page.click('#mode-volumetric')
    await sleep(300)
    expect(await page.isHidden('#volume-progress')).toBe(true)
    expect(posts.filter((p) => p.url === '/api/v1/previews').length).toBe(1)

    await page.click('#btn-send')
    await page.waitForFunction(() => document.body.dataset.state === 'ready-sent', null, { timeout: 30000 })
    const send = posts.find((p) => p.url === '/api/v1/messages')!
    expect(send).toMatchObject({ hasPreviewId: true, hasVideo: false })
    const token = (await page.inputValue('#link')).split('/m/')[1]
    const m = await getJson(`${s.base}/api/v1/bundles/${token}/manifest.json`)
    expect(m.json).toMatchObject({ mode: 'volumetric', effect: { id: 'demon' } })
    expect(m.json.geometry.lift_m).toBeCloseTo(0.2, 3)

    // the recipient sees the hologram already lifted
    const viewer = await (await phoneContext(browser)).newPage()
    await viewer.goto(await page.inputValue('#link'))
    await viewer.waitForFunction(() => document.body.dataset.state === 'splash')
    await viewer.click('#btn-view')
    await viewer.waitForFunction(() => (window as any).__holo.frames > 3)
    expect(await viewer.evaluate(() => (window as any).__holo.player.holo.fit.lift)).toBeCloseTo(0.2, 3)
    expect(await viewer.evaluate(() => Number((document.getElementById('fit-lift') as HTMLInputElement).value))).toBeCloseTo(0.2, 3)
    expect(errors).toEqual([])
  }, 180000)
})
