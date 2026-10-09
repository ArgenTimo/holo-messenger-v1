import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import type { Browser, BrowserContext, Page } from 'playwright-core'
import { startServer, postForm, waitStatus, type RunningServer } from '../helpers/server'
import { PRESETS } from '../../src/shared/effects'
import { launch, phoneContext, sleep } from './browser'

describe('масштаб, подъём над проектором, лучи', () => {
  let s: RunningServer
  let browser: Browser
  let token: string
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npx vite build', { stdio: 'ignore' })
    s = await startServer()
    const r = await postForm(`${s.base}/api/v1/messages`, {
      mode: 'volumetric', effect_id: 'hologram_classic', effect: JSON.stringify(PRESETS.hologram_classic), lifetime: 'days_7', height_m: '0.42',
    }, { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/long.webm') })
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready', 90000)
    token = r.json.token
    browser = await launch()
  })
  afterAll(async () => { await browser?.close(); await s?.stop() })
  // программный WebGL тяжёлый: страница прошлого теста не должна крутиться в фоне
  const contexts: BrowserContext[] = []
  afterEach(async () => { await Promise.all(contexts.splice(0).map((c) => c.close())) })

  async function open(): Promise<Page> {
    const ctx = await phoneContext(browser)
    contexts.push(ctx)
    const page = await ctx.newPage()
    await page.goto(`${s.base}/m/${token}`)
    await page.waitForFunction(() => document.body.dataset.state === 'splash')
    await page.click('#btn-view')
    await page.waitForFunction(() => (window as any).__holo.frames > 5)
    await page.waitForFunction(() => (window as any).__holo.player.holo.state.reveal >= 1, null, { timeout: 15000 }) // вступление закончилось
    return page
  }

  /** Геометрия в координатах корня: низ/верх сообщения, верх конуса, масштаб, поворот. */
  const layout = (page: Page) => page.evaluate(() => {
    const holo = (window as any).__holo.player.holo
    const msg = holo.message
    const cone = holo.root.getObjectByName('cone')
    cone.geometry.computeBoundingBox()
    const h = 0.42
    return {
      scale: msg.scale.x,
      bottom: msg.position.y - (h * msg.scale.y) / 2,
      top: msg.position.y + (h * msg.scale.y) / 2,
      coneTop: cone.position.y + cone.geometry.boundingBox.max.y,
      quat: msg.quaternion.toArray(),
    }
  })

  const slide = (page: Page, id: string, v: number) => page.evaluate(([id, v]) => {
    const el = document.getElementById(id as string) as HTMLInputElement
    el.value = String(v)
    el.dispatchEvent(new Event('input'))
  }, [id, v])

  it('«Размер»: масштаб растит только сообщение, «Высота» поднимает его; конус дотягивается; без поворота', async () => {
    const page = await open()
    await page.click('#btn-fit')
    expect(await page.isVisible('#fit-row')).toBe(true)
    const a = await layout(page)
    await slide(page, 'fit-scale', 2)
    const b = await layout(page)
    expect(b.scale).toBe(2)
    expect(b.top - b.bottom).toBeCloseTo(2 * (a.top - a.bottom), 2)
    expect(b.bottom).toBeCloseTo(a.bottom, 2) // растёт вверх от проектора, а не в обе стороны
    await slide(page, 'fit-lift', 0.2)
    const c = await layout(page)
    expect(c.bottom - b.bottom).toBeCloseTo(0.2, 2)
    expect(Math.abs(c.coneTop - c.top)).toBeLessThan(0.01) // конус от линзы до верха сообщения
    expect(c.quat).toEqual([0, 0, 0, 1])
    const coinScale = await page.evaluate(() => (window as any).__holo.player.holo.projector.scale.x)
    expect(coinScale).toBe(1) // монетка своего размера не меняет
    await page.click('#fit-reset')
    const d = await layout(page)
    expect(d.scale).toBe(1)
    expect(d.bottom).toBeCloseTo(a.bottom, 2) // микродрейф — до 2,5 мм
  })

  it('слой жестов (после постановки в AR) не перекрывает панель: кнопки нажимаются', async () => {
    const page = await open()
    await page.evaluate(() => { document.getElementById('gestures')!.hidden = false }) // как после постановки проектора
    for (const id of ['btn-play', 'btn-rec', 'btn-fit', 'btn-reply', 'btn-exit']) {
      const top = await page.evaluate((id) => {
        const r = document.getElementById(id)!.getBoundingClientRect()
        return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.id
      }, id)
      expect(top, `над #${id}`).toBe(id)
    }
    await page.click('#btn-play')
    await page.waitForFunction(() => document.body.dataset.state === 'playing')
  })

  it('лучи от проектора видны и меняются со временем', async () => {
    const page = await open()
    await page.click('#btn-play')
    const shot = () => page.evaluate(() => {
      const h = (window as any).__holo
      // только лучи: всё остальное в сцене (пол, свет не мешает) и в голограмме скрыто
      const shown = new Map<any, boolean>()
      h.scene.traverse((o: any) => { if (o.isMesh) { shown.set(o, o.visible); o.visible = o.name === 'rays' } })
      h.renderer.setAnimationLoop(null)
      h.player.frame(performance.now() / 1000, h.camera)
      h.renderer.render(h.scene, h.camera)
      const gl = h.renderer.getContext()
      const w = gl.drawingBufferWidth, hh = gl.drawingBufferHeight
      const px = new Uint8Array(w * hh * 4)
      gl.readPixels(0, 0, w, hh, gl.RGBA, gl.UNSIGNED_BYTE, px)
      shown.forEach((v, o) => { o.visible = v })
      // фон сцены ≈ 7/9/13 (сумма ≈ 29): всё, что заметно светлее, — лучи
      let lit = 0
      const sig: number[] = []
      for (let i = 0; i < px.length; i += 4 * 97) { const v = px[i] + px[i + 1] + px[i + 2]; if (v > 45) lit++; sig.push(v > 45 ? 1 : 0) }
      return { lit, sig }
    })
    // лучи случайные и мигают: в отдельный момент их может почти не быть — смотрим серию снимков
    const shots: { lit: number; sig: number[] }[] = []
    for (let i = 0; i < 5; i++) { shots.push(await shot()); await sleep(400) }
    const lit = Math.max(...shots.map((x) => x.lit))
    const changed = Math.max(...shots.slice(1).map((x) => x.sig.filter((v, i) => v !== shots[0].sig[i]).length))
    console.log(`лучи: светлых точек ${shots.map((x) => x.lit).join(' → ')}`)
    expect(lit).toBeGreaterThan(5)
    expect(changed).toBeGreaterThan(3) // случайные: рисунок меняется
  })
})
