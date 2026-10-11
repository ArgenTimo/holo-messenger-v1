import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import type { Browser } from 'playwright-core'
import { startServer, postForm, waitStatus, type RunningServer } from '../helpers/server'
import { PRESETS } from '../../src/shared/effects'
import { launch, phoneContext, sleep } from './browser'

// Recording in AR (camera-access): capture renders the scene a second time into its own buffer. It must not break the main
// output — on Android the hologram vanished from the screen after pressing "Record" but was in the file. There is no WebXR
// in headless, so capture runs in the regular 3D viewer with a fake XR session: same code, same WebGL context.
describe('AR capture does not break the main output', () => {
  let s: RunningServer
  let browser: Browser
  let token: string
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer()
    const r = await postForm(`${s.base}/api/v1/messages`, {
      mode: 'volumetric', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7',
    }, { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/long.webm') })
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready', 90000)
    token = r.json.token
    browser = await launch()
  })
  afterAll(async () => { await browser?.close(); await s?.stop() })

  it('after several capture frames the hologram is still on screen, and in the capture buffer too', async () => {
    const page = await (await phoneContext(browser)).newPage()
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.goto(`${s.base}/m/${token}`)
    await page.waitForFunction(() => document.body.dataset.state === 'splash')
    await page.click('#btn-view')
    await page.waitForFunction(() => (window as any).__holo.frames > 5)
    await page.waitForFunction(() => (window as any).__holo.player.holo.state.reveal >= 1, null, { timeout: 15000 }) // the entrance finished
    await page.evaluate(() => (window as any).__holo.player.play()) // playing (it started by itself; after the end — again)
    await sleep(800)

    const r = await page.evaluate(async () => {
      const h = (window as any).__holo
      const renderer = h.renderer, scene = h.scene, camera = h.camera
      const THREE_Texture = camera.constructor // three's constructors are reachable only through scene objects
      const gl: WebGL2RenderingContext = renderer.getContext()
      // brightness at the screen center — the hologram stands in the middle of the frame
      const centerLuma = () => {
        renderer.setAnimationLoop(null)
        renderer.render(scene, camera)
        const w = gl.drawingBufferWidth, hh = gl.drawingBufferHeight
        const px = new Uint8Array(40 * 40 * 4)
        gl.readPixels((w >> 1) - 20, (hh >> 1) - 20, 40, 40, gl.RGBA, gl.UNSIGNED_BYTE, px)
        let sum = 0
        for (let i = 0; i < px.length; i += 4) sum += px[i] + px[i + 1] + px[i + 2]
        return sum / (px.length / 4) / 3
      }
      const before = centerLuma()

      // fake XR session: view camera = scene camera, camera image = a gray texture
      const camTexGl = gl.createTexture()!
      gl.bindTexture(gl.TEXTURE_2D, camTexGl)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(16).fill(90))
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
      gl.bindTexture(gl.TEXTURE_2D, null)
      renderer.resetState()
      ;(window as any).XRWebGLBinding = class { getCameraImage() { return camTexGl } }
      const xrCam = { width: 390, height: 844 }
      const arrayCam = Object.assign(camera.clone(), { cameras: [camera] })
      renderer.xr.getCamera = () => arrayCam
      const extTex = new (h.player.texture.constructor.__proto__)() // any Texture: replaced below
      renderer.xr.getCameraTexture = () => { const p = renderer.properties.get(extTex); p.__webglTexture = camTexGl; p.__webglInit = true; return extTex }
      const session = { enabledFeatures: ['camera-access', 'hit-test'] }
      const frame = { getViewerPose: () => ({ views: [{ camera: xrCam }] }) }
      const capture = new h.ArCapture(renderer, session)
      capture.active = true
      for (let i = 0; i < 6; i++) {
        renderer.render(scene, camera) // main output
        capture.frame(frame, {}, scene) // capture — after it, as in a real XR frame
      }
      const after = centerLuma()
      const cap = capture.canvas.getContext('2d')!.getImageData(capture.canvas.width / 2 - 20, capture.canvas.height / 2 - 20, 40, 40).data
      let capSum = 0
      for (let i = 0; i < cap.length; i += 4) capSum += cap[i] + cap[i + 1] + cap[i + 2]
      return { before, after, captured: capSum / (cap.length / 4) / 3, size: [capture.canvas.width, capture.canvas.height] }
    })
    console.log(`screen center: before capture ${r.before.toFixed(1)}, after ${r.after.toFixed(1)}; in capture ${r.captured.toFixed(1)}; capture frame ${r.size.join('×')}`)
    expect(r.before).toBeGreaterThan(20) // the hologram is visible before recording
    expect(r.after).toBeGreaterThan(r.before * 0.7) // and has not vanished after capture frames
    expect(r.captured).toBeGreaterThan(20) // it is in the recording too
    expect(errors).toEqual([])
  })
})
