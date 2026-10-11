import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { PNG } from 'pngjs'
import type { Browser, Page } from 'playwright-core'
import { startServer, postForm, waitStatus, type RunningServer } from '../helpers/server'
import { PRESETS } from '../../src/shared/effects'
import { CONTACT } from '../../src/client/scene/contact'
import { launch, phoneContext, sleep } from './browser'

// Contact glitch (request 2026-10-09; idea from holo-web, decision 0028): an object enters the hologram —
// around it ~1 cm of clear space, then 1–2 cm of glitch, further out the hologram as before.
// In AR the object comes from the phone's depth map; here — a probe (?probe=1): a 4 cm ball written into the same map.
const R = 0.04

describe('contact glitch', () => {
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
    // the viewer plays and turns slowly by itself; the comparison needs one still frame — pause at the start, stop the turn
    await page.evaluate(() => { const h = (window as any).__holo; h.player.pause(); h.player.seek(0); h.controls.autoRotate = false })
    return { page, errors }
  }

  /** Mean brightness of a ring on screen: from r1 to r2 meters around the ball (in its plane). */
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
    it(`${mode}: ~1 cm clear around the object, further out the hologram as before`, async () => {
      const { page, errors } = await open(mode)
      // volumetric: the ball sits at the hologram's front surface in the center (the shader knows the depth there; here it is searched for)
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
      // the same frame without contact: ball removed — the gap would show the hologram
      await page.evaluate(() => (window as any).__holo.probe.hide())
      await sleep(600)
      await page.evaluate(([y, zz]) => { const p = (window as any).__holo.probe; p.set(0.0, y, zz) }, [h * 0.55, best.z])
      best.base = await ring(page, R + 0.002, R + CONTACT.clear - 0.002)
      const farBase = await ring(page, R + CONTACT.clear + CONTACT.band + 0.01, R + CONTACT.clear + CONTACT.band + 0.025)
      console.error(`${mode}: gap ${best.clear.toFixed(1)} (no contact ${best.base.toFixed(1)}), further ${best.far.toFixed(1)} / ${farBase.toFixed(1)}, z=${best.z}`)
      expect(best.base, 'without contact the gap shows the hologram').toBeGreaterThan(40)
      expect(best.clear, 'clear around the object').toBeLessThan(best.base * 0.35)
      expect(Math.abs(best.far - farBase), 'further from the object — same as without contact').toBeLessThan(farBase * 0.25)
      expect(errors).toEqual([])
    }, 300000)
  }
})
