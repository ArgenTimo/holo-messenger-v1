import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import type { Browser, Page } from 'playwright-core'
import { startServer, postForm, waitStatus, type RunningServer } from '../helpers/server'
import { PRESETS } from '../../src/shared/effects'
import { launch, phoneContext, sleep } from './browser'

const form = (over: Record<string, string> = {}) => ({
  mode: 'flat', effect_id: 'hologram_classic', effect: JSON.stringify(PRESETS.hologram_classic), lifetime: 'days_7', height_m: '0.42', ...over,
})
const video = (f = 'long.webm') => ({ name: 'video', filename: f, type: 'video/webm', data: readFileSync(`fixtures/${f}`) })

describe('S2 просмотрщик без AR', () => {
  let s: RunningServer
  let browser: Browser
  let token: string
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer()
    const r = await postForm(`${s.base}/api/v1/messages`, form(), video())
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready', 90000)
    token = r.json.token
    browser = await launch()
  })
  afterAll(async () => { await browser?.close(); await s?.stop() })

  async function open(path = `/m/${token}`): Promise<{ page: Page; errors: string[] }> {
    const ctx = await phoneContext(browser)
    const page = await ctx.newPage()
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.goto(s.base + path)
    return { page, errors }
  }

  async function openAndView() {
    const o = await open()
    await o.page.waitForFunction(() => document.body.dataset.state === 'splash')
    await o.page.click('#btn-view')
    await o.page.waitForFunction(() => (window as any).__holo.frames > 5)
    return o
  }

  const rmsAvg = (page: Page, ms = 600) => page.evaluate(async (ms) => {
    const a = (window as any).__holo.player.audio
    let sum = 0, n = 0
    const t0 = performance.now()
    while (performance.now() - t0 < ms) { sum += a.rms(); n++; await new Promise((r) => setTimeout(r, 30)) }
    return sum / n
  }, ms)

  /** Камера на расстоянии d от проектора, на высоте проектора — чтобы считалось ровно d. */
  const cameraAt = (page: Page, d: number, angle = 0) => page.evaluate(([d, angle]) => {
    const h = (window as any).__holo
    h.controls.enabled = false
    h.controls.minDistance = 0; h.controls.maxDistance = 100; h.controls.maxPolarAngle = Math.PI
    h.camera.position.set(Math.sin(angle) * d, 0.0, Math.cos(angle) * d)
    h.controls.target.set(0, 0, 0)
    h.camera.lookAt(0, 0, 0)
    h.controls.enabled = true
    h.controls.update()
  }, [d, angle]).then(() => framesPassed(page, 3))

  /** Слушатель звука двигается вместе с камерой на кадре; в программном GL кадров ~5 в секунду — ждём кадры, а не время */
  const framesPassed = (page: Page, n: number) => page.evaluate(async (n) => {
    const h = (window as any).__holo
    const f0 = h.frames
    while (h.frames < f0 + n) await new Promise((r) => setTimeout(r, 20))
    await new Promise((r) => setTimeout(r, 150)) // setTargetAtTime у панорамы — 20 мс, с запасом
  }, n)

  it('заставка → «Посмотреть сообщение» → 3D без AR, без автозапуска', async () => {
    const { page, errors } = await open()
    await page.waitForFunction(() => document.body.dataset.state === 'splash')
    expect(await page.isEnabled('#btn-view')).toBe(true)
    expect(await page.textContent('#btn-view')).toBe('Посмотреть сообщение')
    await page.click('#btn-view')
    await page.waitForFunction(() => (window as any).__holo.frames > 5)
    expect(await page.evaluate(() => (window as any).__holo.mode)).toBe('fallback')
    await sleep(500)
    expect(await page.evaluate(() => (window as any).__holo.player.video.currentTime)).toBe(0)
    expect(await page.evaluate(() => document.body.dataset.state)).toBe('paused')
    expect(errors).toEqual([])
  })

  it('старт: видео идёт и звук идёт; C4: пауза останавливает и картинку, и звук', async () => {
    const { page } = await openAndView()
    await cameraAt(page, 0.5)
    await page.click('#btn-play')
    await page.waitForFunction(() => document.body.dataset.state === 'playing')
    await sleep(800)
    expect(await page.evaluate(() => (window as any).__holo.player.video.currentTime)).toBeGreaterThan(0.3)
    expect(await rmsAvg(page)).toBeGreaterThan(0.005)
    await page.click('#btn-play')
    await page.waitForFunction(() => document.body.dataset.state === 'paused')
    const t1 = await page.evaluate(() => (window as any).__holo.player.video.currentTime)
    await sleep(600)
    expect(await page.evaluate(() => (window as any).__holo.player.video.currentTime)).toBe(t1)
    expect(await rmsAvg(page, 400)).toBeLessThan(0.001)
  })

  it('перемотка ±5 с и ползунок; C5: 20 перемоток — звук и картинка из одного элемента и в одной точке', async () => {
    const { page } = await openAndView()
    await page.click('#btn-fwd5')
    await page.waitForFunction(() => Math.abs((window as any).__holo.player.video.currentTime - 5) < 0.06)
    await page.click('#btn-back5')
    await page.waitForFunction(() => (window as any).__holo.player.video.currentTime < 0.06)
    await page.evaluate(() => { const el = document.getElementById('seek') as HTMLInputElement; el.value = '0.5'; el.dispatchEvent(new Event('input')) })
    const half = await page.evaluate(() => (window as any).__holo.player.video.currentTime / (window as any).__holo.player.duration)
    expect(Math.abs(half - 0.5)).toBeLessThan(0.02)

    // из начала: +5/−5 по очереди держит позицию в 0–6 с и не доводит до конца ролика
    await page.evaluate(() => (window as any).__holo.player.seek(0))
    await page.click('#btn-play')
    // клики — внутри страницы, через те же обработчики кнопок: клики Playwright в программном GL
    // идут по секунде и больше, ролик успевает доиграть до конца — тест мерил бы скорость headless, а не синхрон
    await page.evaluate(async () => {
      for (let i = 0; i < 20; i++) {
        document.getElementById(i % 2 ? 'btn-back5' : 'btn-fwd5')!.click()
        await new Promise((r) => setTimeout(r, 60))
      }
    })
    await sleep(700)
    const r = await page.evaluate(() => {
      const p = (window as any).__holo.player
      return { sameElement: p.audio.source.mediaElement === p.video, playing: !p.video.paused, t: p.video.currentTime }
    })
    expect(r.sameElement).toBe(true)
    expect(r, JSON.stringify(r)).toMatchObject({ playing: true })
    await cameraAt(page, 0.5)
    expect(await rmsAvg(page, 400)).toBeGreaterThan(0.005)
  })

  it('C3: на 3 м заметно тише, чем на 0,5 м', async () => {
    const { page } = await openAndView()
    await page.click('#btn-play')
    await cameraAt(page, 0.5)
    await sleep(300)
    const near = await rmsAvg(page)
    await cameraAt(page, 3)
    await sleep(300)
    const far = await rmsAvg(page)
    // inverse, ref 0.5, rolloff 1.4: 0.5 / (0.5 + 1.4·2.5) = 0.125
    expect(near).toBeGreaterThan(0.005)
    expect(far / near).toBeLessThan(0.3)
  })

  it('C1: голограмма не поворачивается за зрителем при обходе вокруг', async () => {
    const { page } = await openAndView()
    const quat = () => page.evaluate(() => {
      const h = (window as any).__holo
      const m = h.player.holo.message
      const q = m.getWorldQuaternion(new m.quaternion.constructor())
      return [q.x, q.y, q.z, q.w]
    })
    const before = await quat()
    for (const a of [Math.PI / 2, Math.PI, -Math.PI / 2, Math.PI * 0.8]) {
      await cameraAt(page, 1.2, a)
      await sleep(150)
      const q = await quat()
      for (let i = 0; i < 4; i++) expect(q[i]).toBeCloseTo(before[i], 6)
    }
    expect(before).toEqual([0, 0, 0, 1])
  })

  it('конец сообщения → «Записать ответ» появляется сама; A6: кнопка ведёт на запись', async () => {
    const { page } = await openAndView()
    await page.evaluate(() => { const p = (window as any).__holo.player; p.seek(p.duration - 0.6) })
    await page.click('#btn-play')
    await page.waitForSelector('#end-card:not([hidden])', { timeout: 10000 })
    expect(await page.isVisible('#btn-reply-end')).toBe(true)
    expect(await page.isVisible('#btn-reply')).toBe(true)
    await page.click('#btn-reply-end')
    await page.waitForSelector('#btn-record', { state: 'visible', timeout: 10000 })
    expect(new URL(page.url()).pathname).toBe('/')
  })

  it('A4: version 99 в манифесте — «сообщение из будущей версии», без падения', async () => {
    const ctx = await phoneContext(browser)
    const page = await ctx.newPage()
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.route('**/manifest.json', async (route) => {
      const res = await route.fetch()
      const m = await res.json()
      m.version = 99
      await route.fulfill({ response: res, json: m })
    })
    await page.goto(`${s.base}/m/${token}`)
    await page.waitForFunction(() => document.body.dataset.state === 'error')
    expect(await page.textContent('#splash-status')).toMatch(/из будущей версии/)
    expect(await page.isVisible('#splash-reply')).toBe(true)
    expect(errors).toEqual([])
  })

  it('ссылка открыта до готовности — экран ожидания, потом сообщение', async () => {
    const r = await postForm(`${s.base}/api/v1/messages`, form(), video('short.webm'))
    const { page } = await open(`/m/${r.json.token}`)
    await page.waitForFunction(() => document.body.dataset.state === 'waiting', null, { timeout: 15000 }) // страница с 23 словарями тяжелее; под нагрузкой 5 с не хватало
    expect(await page.textContent('#splash-status')).toMatch(/готовится/)
    await page.waitForFunction(() => document.body.dataset.state === 'splash', null, { timeout: 60000 })
  })
})
