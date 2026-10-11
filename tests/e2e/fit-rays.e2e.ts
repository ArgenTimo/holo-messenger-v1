import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import type { Browser, BrowserContext, Page } from 'playwright-core'
import { startServer, postForm, waitStatus, type RunningServer } from '../helpers/server'
import { PRESETS } from '../../src/shared/effects'
import { launch, phoneContext, sleep } from './browser'

describe('scale, lift above the projector, rays', () => {
  let s: RunningServer
  let browser: Browser
  let token: string
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer()
    const r = await postForm(`${s.base}/api/v1/messages`, {
      mode: 'volumetric', effect_id: 'hologram_classic', effect: JSON.stringify(PRESETS.hologram_classic), lifetime: 'days_7', height_m: '0.42',
    }, { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/long.webm') })
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready', 90000)
    token = r.json.token
    browser = await launch()
  })
  afterAll(async () => { await browser?.close(); await s?.stop() })
  // software WebGL is heavy: the previous test's page must not keep running in the background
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
    await page.waitForFunction(() => (window as any).__holo.player.holo.state.reveal >= 1, null, { timeout: 15000 }) // the entrance finished
    return page
  }

  /** Geometry in root coordinates: message bottom/top, cone top, scale, rotation. */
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

  it('"Size": scale grows only the message, "Height" lifts it; the cone reaches it; no rotation', async () => {
    const page = await open()
    await page.click('#btn-more')
    await page.click('#btn-fit')
    expect(await page.isVisible('#fit-row')).toBe(true)
    const a = await layout(page)
    await slide(page, 'fit-scale', 2)
    const b = await layout(page)
    expect(b.scale).toBe(2)
    expect(b.top - b.bottom).toBeCloseTo(2 * (a.top - a.bottom), 2)
    expect(b.bottom).toBeCloseTo(a.bottom, 2) // grows upward from the projector, not both ways
    await slide(page, 'fit-lift', 0.2)
    const c = await layout(page)
    expect(c.bottom - b.bottom).toBeCloseTo(0.2, 2)
    expect(Math.abs(c.coneTop - c.top)).toBeLessThan(0.01) // cone from the lens to the top of the message
    expect(c.quat).toEqual([0, 0, 0, 1])
    const coinScale = await page.evaluate(() => (window as any).__holo.player.holo.projector.scale.x)
    expect(coinScale).toBe(1) // the coin keeps its size
    await page.click('#fit-reset')
    const d = await layout(page)
    expect(d.scale).toBe(1)
    expect(d.bottom).toBeCloseTo(a.bottom, 2) // micro drift — up to 2.5 mm
  })

  it('the gesture layer (after placing in AR) does not cover the controls: buttons are clickable', async () => {
    const page = await open()
    await page.evaluate(() => { document.getElementById('gestures')!.hidden = false }) // as after placing the projector
    await page.click('#btn-more') // the "⋯" sheet items too
    for (const id of ['btn-play', 'btn-mute', 'btn-more', 'btn-rec', 'btn-fit', 'btn-reply', 'btn-exit']) {
      const top = await page.evaluate((id) => {
        const r = document.getElementById(id)!.getBoundingClientRect()
        // the icon inside a button is the button
        return (document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) as HTMLElement | null)?.closest('button, a, input')?.id
      }, id)
      expect(top, `over #${id}`).toBe(id)
    }
    const before = await page.evaluate(() => document.body.dataset.state)
    await page.click('#btn-play')
    await page.waitForFunction((b) => document.body.dataset.state !== b, before)
  })

  it('projector rays are visible and change over time', async () => {
    const page = await open()
    await page.evaluate(() => (window as any).__holo.player.play())
    const shot = () => page.evaluate(() => {
      const h = (window as any).__holo
      // rays only: everything else in the scene (floor; lights do not matter) and the hologram is hidden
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
      // scene background ≈ 7/9/13 (sum ≈ 29): anything noticeably brighter is rays
      let lit = 0
      const sig: number[] = []
      for (let i = 0; i < px.length; i += 4 * 97) { const v = px[i] + px[i + 1] + px[i + 2]; if (v > 45) lit++; sig.push(v > 45 ? 1 : 0) }
      return { lit, sig }
    })
    // rays are random and flicker: at a given moment there may be almost none — look at a series of shots
    const shots: { lit: number; sig: number[] }[] = []
    for (let i = 0; i < 5; i++) { shots.push(await shot()); await sleep(400) }
    const lit = Math.max(...shots.map((x) => x.lit))
    const changed = Math.max(...shots.slice(1).map((x) => x.sig.filter((v, i) => v !== shots[0].sig[i]).length))
    console.log(`rays: lit points ${shots.map((x) => x.lit).join(' → ')}`)
    expect(lit).toBeGreaterThan(5)
    expect(changed).toBeGreaterThan(3) // random: the pattern changes
  })
})
