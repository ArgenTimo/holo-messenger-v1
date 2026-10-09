import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execSync } from 'node:child_process'
import type { Browser } from 'playwright-core'
import { startServer, type RunningServer } from '../helpers/server'
import { launch, phoneContext, sleep } from './browser'

// Сквозной путь 1–9 из ночного задания одним прогоном: два «телефона» — отправитель и получатель.
describe('сквозной путь 1–9', () => {
  let s: RunningServer
  let browser: Browser
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npx vite build', { stdio: 'ignore' })
    s = await startServer()
    browser = await launch()
  })
  afterAll(async () => { await browser?.close(); await s?.stop() })

  it('записал → режим → эффект → отправил → ссылка+QR → открыл у другого → посмотрел → «Записать ответ»', async () => {
    const errors: string[] = []
    const senderCtx = await phoneContext(browser)
    const sender = await senderCtx.newPage()
    sender.on('pageerror', (e) => errors.push(`отправитель: ${e.message}`))
    await sender.goto(s.base + '/')
    // 1. запись кружка со звуком
    await sender.click('#btn-record')
    await sleep(6200)
    await sender.click('#btn-record')
    await sender.waitForFunction(() => document.body.dataset.state === 'recorded')
    await sender.click('#btn-next')
    // 2. режим, 3. эффект с превью
    await sender.click('#mode-volumetric')
    await sender.waitForFunction(() => (window as any).__holo?.studioReady === true)
    await sender.click('[data-effect="vhs"]')
    // 4. отправка → прогресс → ссылка и QR
    await sender.click('#btn-send')
    await sender.waitForSelector('#qr:not([hidden])')
    const link = await sender.inputValue('#link')
    expect(link.startsWith(s.base + '/m/')).toBe(true)
    await sender.waitForFunction(() => document.body.dataset.state === 'ready-sent', null, { timeout: 60000 })
    // отправитель своё сделал; его 3D-превью в программном GL не должно отнимать кадры у получателя
    await senderCtx.close()

    // 5. другое устройство
    const viewer = await (await phoneContext(browser)).newPage()
    viewer.on('pageerror', (e) => errors.push(`получатель: ${e.message}`))
    await viewer.goto(link)
    await viewer.waitForFunction(() => document.body.dataset.state === 'splash')
    await viewer.click('#btn-view')
    // 6. AR недоступен в headless → 3D-просмотрщик (A5); 7. панель
    await viewer.waitForFunction(() => (window as any).__holo.frames > 5)
    expect(await viewer.evaluate(() => (window as any).__holo.manifest.effect.id)).toBe('vhs')
    expect(await viewer.evaluate(() => (window as any).__holo.manifest.mode)).toBe('volumetric')
    // 8. со звуком, обход вокруг
    await viewer.click('#btn-play')
    // фейковый микрофон Chrome — короткий писк раз в секунду: берём пик за 1,5 с, а не одно значение
    const rms = await viewer.evaluate(async () => {
      const a = (window as any).__holo.player.audio
      let peak = 0
      const t0 = performance.now()
      while (performance.now() - t0 < 1500) { peak = Math.max(peak, a.rms()); await new Promise((r) => setTimeout(r, 20)) }
      return peak
    })
    expect(rms).toBeGreaterThan(0.001)
    await viewer.evaluate(() => { const h = (window as any).__holo; h.camera.position.set(-0.6, 0.3, -0.5); h.controls.update() })
    await sleep(300)
    // до конца → «Записать ответ» → 9. снова шаг 2
    await viewer.evaluate(() => { const p = (window as any).__holo.player; p.seek(p.duration - 0.5) })
    await viewer.waitForSelector('#end-card:not([hidden])', { timeout: 10000 })
    await viewer.click('#btn-reply-end')
    await viewer.waitForSelector('#btn-record', { state: 'visible' })
    await viewer.click('#btn-record')
    await viewer.waitForFunction(() => document.body.dataset.state === 'recording')
    expect(errors).toEqual([])
  }, 180000)
})
