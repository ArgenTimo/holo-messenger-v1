import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import type { Browser } from 'playwright-core'
import { startServer, postForm, waitStatus, type RunningServer } from '../helpers/server'
import { PRESETS } from '../../src/shared/effects'
import { launch, phoneContext, sleep } from './browser'

// Запись в AR (camera-access): захват рисует сцену второй раз в свой буфер. Он не должен ломать основной вывод —
// на Android голограмма пропадала с экрана после нажатия «Запись», а в файле была. WebXR в headless нет,
// поэтому захват вызывается в обычном 3D-просмотре с подставной XR-сессией: тот же код, тот же контекст WebGL.
describe('захват AR не ломает основной вывод', () => {
  let s: RunningServer
  let browser: Browser
  let token: string
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npx vite build', { stdio: 'ignore' })
    s = await startServer()
    const r = await postForm(`${s.base}/api/v1/messages`, {
      mode: 'volumetric', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7',
    }, { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/long.webm') })
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready', 90000)
    token = r.json.token
    browser = await launch()
  })
  afterAll(async () => { await browser?.close(); await s?.stop() })

  it('после нескольких кадров захвата голограмма на экране на месте, а в буфере захвата — тоже', async () => {
    const page = await (await phoneContext(browser)).newPage()
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.goto(`${s.base}/m/${token}`)
    await page.waitForFunction(() => document.body.dataset.state === 'splash')
    await page.click('#btn-view')
    await page.waitForFunction(() => (window as any).__holo.frames > 5)
    await page.waitForFunction(() => (window as any).__holo.player.holo.state.reveal >= 1, null, { timeout: 15000 }) // вступление закончилось
    await page.click('#btn-play')
    await sleep(800)

    const r = await page.evaluate(async () => {
      const h = (window as any).__holo
      const renderer = h.renderer, scene = h.scene, camera = h.camera
      const THREE_Texture = camera.constructor // конструкторы three доступны только через объекты сцены
      const gl: WebGL2RenderingContext = renderer.getContext()
      // яркость центра экрана — голограмма стоит в середине кадра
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

      // подставная XR-сессия: камера вида = камера сцены, изображение камеры — серая текстура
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
      const extTex = new (h.player.texture.constructor.__proto__)() // любой Texture: подменяется ниже
      renderer.xr.getCameraTexture = () => { const p = renderer.properties.get(extTex); p.__webglTexture = camTexGl; p.__webglInit = true; return extTex }
      const session = { enabledFeatures: ['camera-access', 'hit-test'] }
      const frame = { getViewerPose: () => ({ views: [{ camera: xrCam }] }) }
      const capture = new h.ArCapture(renderer, session)
      capture.active = true
      for (let i = 0; i < 6; i++) {
        renderer.render(scene, camera) // основной вывод
        capture.frame(frame, {}, scene) // захват — после него, как в настоящем XR-кадре
      }
      const after = centerLuma()
      const cap = capture.canvas.getContext('2d')!.getImageData(capture.canvas.width / 2 - 20, capture.canvas.height / 2 - 20, 40, 40).data
      let capSum = 0
      for (let i = 0; i < cap.length; i += 4) capSum += cap[i] + cap[i + 1] + cap[i + 2]
      return { before, after, captured: capSum / (cap.length / 4) / 3, size: [capture.canvas.width, capture.canvas.height] }
    })
    console.log(`центр экрана: до захвата ${r.before.toFixed(1)}, после ${r.after.toFixed(1)}; в захвате ${r.captured.toFixed(1)}; кадр захвата ${r.size.join('×')}`)
    expect(r.before).toBeGreaterThan(20) // голограмма видна до записи
    expect(r.after).toBeGreaterThan(r.before * 0.7) // и после кадров захвата не пропала
    expect(r.captured).toBeGreaterThan(20) // в записи она тоже есть
    expect(errors).toEqual([])
  })
})
