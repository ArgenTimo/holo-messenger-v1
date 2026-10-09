import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { PNG } from 'pngjs'
import type { Browser, Page } from 'playwright-core'
import { startServer, postForm, waitStatus, type RunningServer } from '../helpers/server'
import { PRESETS } from '../../src/shared/effects'
import { CONTACT } from '../../src/client/scene/contact'
import { launch, phoneContext, sleep } from './browser'

// Глитч касания (просьба 2026-10-09; идея — holo-web, решение 0028): предмет входит в голограмму —
// вокруг него ~1 см чистого пространства, дальше 1–2 см глитча, ещё дальше — голограмма как была.
// В AR предмет — по карте глубины телефона; здесь — пробник (?probe=1): шар 4 см, его глубина — в ту же карту.
const R = 0.04

describe('глитч касания', () => {
  let s: RunningServer
  let browser: Browser
  const tokens: Record<string, string> = {}
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer()
    for (const mode of ['flat', 'volumetric'] as const) {
      const r = await postForm(`${s.base}/api/v1/messages`, { mode, effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7' },
        { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
      await waitStatus(s.base, r.json.id, (j) => j.status === 'ready', 120000)
      tokens[mode] = r.json.token
    }
    browser = await launch()
  })
  afterAll(async () => { await browser?.close(); await s?.stop() })

  async function open(mode: string) {
    const page = await (await phoneContext(browser)).newPage()
    const errors: string[] = []
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()) })
    await page.goto(`${s.base}/m/${tokens[mode]}?probe=1`)
    await page.waitForFunction(() => document.body.dataset.state === 'splash')
    await page.click('#btn-view')
    await page.waitForFunction(() => (window as any).__holo.frames > 3)
    await page.waitForFunction(() => (window as any).__holo.player.holo.material.uniforms.uReveal.value >= 1, null, { timeout: 20000 })
    return { page, errors }
  }

  /** Средняя яркость кольца на экране: от r1 до r2 метров вокруг шара (в его плоскости). */
  async function ring(page: Page, r1: number, r2: number): Promise<number> {
    const geo = await page.evaluate(() => {
      const h = (window as any).__holo
      const c = h.probe.mesh.position.clone().project(h.camera)
      const e = h.probe.mesh.position.clone(); e.x += 0.01
      const e2 = e.project(h.camera)
      return { cx: (c.x + 1) / 2, cy: (1 - c.y) / 2, pxPerCm: Math.abs(e2.x - c.x) / 2 }
    })
    const png = PNG.sync.read(await page.screenshot())
    const cx = geo.cx * png.width, cy = geo.cy * png.height, k = geo.pxPerCm * png.width * 100
    let sum = 0, n = 0
    for (let y = Math.floor(cy - r2 * k); y <= cy + r2 * k; y++) for (let x = Math.floor(cx - r2 * k); x <= cx + r2 * k; x++) {
      const d = Math.hypot(x - cx, y - cy) / k
      if (d < r1 || d > r2 || x < 0 || y < 0 || x >= png.width || y >= png.height) continue
      const i = (y * png.width + x) * 4
      sum += (png.data[i] + png.data[i + 1] + png.data[i + 2]) / 3
      n++
    }
    return sum / Math.max(1, n)
  }

  for (const [mode, z] of [['flat', 0], ['volumetric', null]] as const) {
    it(`${mode}: вокруг предмета ~1 см пусто, дальше — голограмма как была`, async () => {
      const { page, errors } = await open(mode)
      // объёмное: шар — у передней поверхности голограммы в центре (глубина там известна шейдеру, тут — подбором)
      const h = await page.evaluate(() => (window as any).__holo.player.manifest.geometry.world_height_m)
      const zs = z === null ? [0.04, 0.08, 0.12, 0.16, 0.2] : [z]
      let best = { clear: 1e9, far: 0, base: 0, z: 0 }
      for (const zz of zs) {
        await page.evaluate(([y, zz]) => (window as any).__holo.probe.set(0.0, y, zz), [h * 0.55, zz])
        await sleep(600)
        const clear = await ring(page, R + 0.002, R + CONTACT.clear - 0.002)
        const far = await ring(page, R + CONTACT.clear + CONTACT.band + 0.01, R + CONTACT.clear + CONTACT.band + 0.025)
        if (clear < best.clear) best = { clear, far, base: 0, z: zz }
      }
      // тот же кадр без касания: шар убран — в зазоре была бы голограмма
      await page.evaluate(() => (window as any).__holo.probe.hide())
      await sleep(600)
      await page.evaluate(([y, zz]) => { const p = (window as any).__holo.probe; p.set(0.0, y, zz) }, [h * 0.55, best.z])
      best.base = await ring(page, R + 0.002, R + CONTACT.clear - 0.002)
      const farBase = await ring(page, R + CONTACT.clear + CONTACT.band + 0.01, R + CONTACT.clear + CONTACT.band + 0.025)
      console.error(`${mode}: зазор ${best.clear.toFixed(1)} (без касания ${best.base.toFixed(1)}), дальше ${best.far.toFixed(1)} / ${farBase.toFixed(1)}, z=${best.z}`)
      expect(best.base, 'без касания в зазоре видна голограмма').toBeGreaterThan(40)
      expect(best.clear, 'вокруг предмета пусто').toBeLessThan(best.base * 0.35)
      expect(Math.abs(best.far - farBase), 'дальше от предмета — как без касания').toBeLessThan(farBase * 0.25)
      expect(errors).toEqual([])
    }, 300000)
  }
})
