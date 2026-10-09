import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execSync } from 'node:child_process'
import { mkdirSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Browser, Page } from 'playwright-core'
import { startServer, getJson, type RunningServer } from '../helpers/server'
import { launch, phoneContext, sleep } from './browser'

const W = 256, H = Math.round((256 * 910) / 512)
/** Альфа кадра-снимка в точке p (доли ширины от центра, y вверх) */
function alphaAt(px: Uint8Array, p: [number, number]) {
  const x = Math.round((0.5 + p[0]) * W), y = Math.round((0.5 + p[1] / (910 / 512)) * H)
  return px[(y * W + x) * 4 + 3]
}
const still = async (page: Page, t = 2) => Uint8Array.from(Buffer.from(await page.evaluate((t) => (window as any).__holo.still(t), t), 'base64'))
const meanDiff = (a: Uint8Array, b: Uint8Array) => { let s = 0, n = 0; for (let i = 0; i < a.length; i += 4) { if (a[i + 3] < 8 && b[i + 3] < 8) continue; s += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) + Math.abs(a[i + 3] - b[i + 3]); n += 4 } return s / Math.max(1, n) }

describe('форма плоского сообщения', () => {
  let s: RunningServer
  let browser: Browser
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer()
    // камера — насыщенная тестовая таблица вместо почти сплошного зелёного фейка Chrome: любой сдвиг заметен
    mkdirSync('tests/.tmp', { recursive: true })
    const y4m = resolve('tests/.tmp/camera.y4m')
    if (!existsSync(y4m)) execSync(`ffmpeg -hide_banner -loglevel error -y -f lavfi -i testsrc2=s=360x640:r=15:d=3 -pix_fmt yuv420p ${y4m}`)
    browser = await launch([`--use-file-for-fake-video-capture=${y4m}`])
  })
  afterAll(async () => { await browser?.close(); await s?.stop() })

  it('выбор формы в студии: круг/квадрат/сердце — разная геометрия, получатель видит ту же форму', async () => {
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

    const ids = await page.$$eval('#shapes [data-shape]', (b) => b.map((x) => (x as HTMLElement).dataset.shape))
    expect(ids).toEqual(['silhouette', 'circle', 'square', 'heart', 'star', 'hexagon', 'diamond'])
    expect(await page.isVisible('#shapes')).toBe(true)

    await page.click('[data-shape="circle"]')
    const circle = await still(page)
    await page.click('[data-shape="square"]')
    const square = await still(page)
    // угол квадрата: внутри квадрата, снаружи круга
    expect(alphaAt(square, [0.4, 0.4])).toBeGreaterThan(100)
    expect(alphaAt(circle, [0.4, 0.4])).toBeLessThan(20)
    // середина — внутри обоих
    expect(alphaAt(circle, [0, 0])).toBeGreaterThan(100)
    await page.click('[data-shape="heart"]')
    const heart = await still(page)
    // у сердца выемка сверху посередине и острие внизу: точка под острием — снаружи, над выемкой — тоже
    expect(alphaAt(heart, [0, -0.5])).toBeLessThan(20)
    expect(alphaAt(heart, [0.2, 0.15])).toBeGreaterThan(100) // лепесток

    await page.click('#btn-send')
    await page.waitForFunction(() => document.body.dataset.state === 'ready-sent', null, { timeout: 60000 })
    const token = (await page.inputValue('#link')).split('/m/')[1]
    expect((await getJson(`${s.base}/api/v1/bundles/${token}/manifest.json`)).json.shape).toBe('heart')

    const viewer = await (await phoneContext(browser)).newPage()
    await viewer.goto(`${s.base}/m/${token}`)
    await viewer.waitForFunction(() => document.body.dataset.state === 'splash')
    await viewer.click('#btn-view')
    await viewer.waitForFunction(() => (window as any).__holo.frames > 3)
    const received = await still(viewer)
    const same = meanDiff(heart, received), other = meanDiff(square, received)
    console.log(`форма: студия↔получатель ${same.toFixed(1)}, другая форма ${other.toFixed(1)}`)
    expect(same).toBeLessThan(12)
    expect(other).toBeGreaterThan(same * 2.5)
    expect(errors).toEqual([])
  }, 180000)

  it('подгонка видео в форме: перетаскивание и масштаб, с ограничением; получатель видит так же', async () => {
    const page = await (await phoneContext(browser)).newPage()
    await page.goto(s.base + '/')
    await page.click('#btn-record')
    await sleep(6200)
    await page.click('#btn-record')
    await page.waitForFunction(() => document.body.dataset.state === 'recorded')
    await page.click('#btn-next')
    await page.waitForFunction(() => (window as any).__holo?.studioReady === true)
    expect(await page.isVisible('#shape-fit')).toBe(false) // у силуэта подгонки нет
    await page.click('[data-shape="circle"]')
    expect(await page.isVisible('#shape-fit')).toBe(true)
    const before = await still(page)
    await page.evaluate(() => { const el = document.getElementById('shape-zoom') as HTMLInputElement; el.value = '2'; el.dispatchEvent(new Event('input')) })
    // нажатие на форму прокручивает страницу вниз — превью надо вернуть на экран, как сделал бы человек
    await page.evaluate(() => document.getElementById('preview')!.scrollIntoView({ block: 'center' }))
    const box = (await page.locator('#preview').boundingBox())!
    const cx = box.x + box.width / 2, cy = box.y + box.height / 2
    await page.mouse.move(cx, cy); await page.mouse.down(); await page.mouse.move(cx + 40, cy + 30, { steps: 5 }); await page.mouse.up()
    const v1 = await page.evaluate(() => (window as any).__holo.shapeView)
    expect(v1.zoom).toBe(2)
    expect(v1.x).toBeGreaterThan(0.02)
    expect(v1.y).toBeLessThan(-0.01) // палец вниз — видео вниз
    await page.mouse.move(cx, cy); await page.mouse.down(); await page.mouse.move(cx + 2000, cy, { steps: 5 }); await page.mouse.up()
    const v2 = await page.evaluate(() => (window as any).__holo.shapeView)
    expect(v2.x).toBeCloseTo(0.5 - 0.48 / 2, 3) // упёрлось в ограничение — без пустоты в форме
    const after = await still(page)
    expect(meanDiff(before, after)).toBeGreaterThan(5)

    await page.click('#btn-send')
    await page.waitForFunction(() => document.body.dataset.state === 'ready-sent', null, { timeout: 60000 })
    const token = (await page.inputValue('#link')).split('/m/')[1]
    const m = (await getJson(`${s.base}/api/v1/bundles/${token}/manifest.json`)).json
    expect(m.shape_view.zoom).toBe(2)
    expect(m.shape_view.x).toBeCloseTo(v2.x, 6)
    const viewer = await (await phoneContext(browser)).newPage()
    await viewer.goto(`${s.base}/m/${token}`)
    await viewer.waitForFunction(() => document.body.dataset.state === 'splash')
    await viewer.click('#btn-view')
    await viewer.waitForFunction(() => (window as any).__holo.frames > 3)
    const received = await still(viewer)
    console.log(`подгонка: студия↔получатель ${meanDiff(after, received).toFixed(1)}, без подгонки ${meanDiff(before, received).toFixed(1)}`)
    expect(meanDiff(after, received)).toBeLessThan(12)
    expect(meanDiff(before, received)).toBeGreaterThan(meanDiff(after, received) * 2)
  }, 180000)

  it('в объёмном режиме выбора формы нет', async () => {
    const page = await (await phoneContext(browser)).newPage()
    await page.goto(s.base + '/')
    await page.click('#btn-record')
    await sleep(6200)
    await page.click('#btn-record')
    await page.waitForFunction(() => document.body.dataset.state === 'recorded')
    await page.click('#btn-next')
    await page.click('#mode-volumetric')
    await page.waitForFunction(() => document.getElementById('shapes')!.hidden)
  })
})
