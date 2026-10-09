import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { execSync } from 'node:child_process'
import type { Browser, BrowserContext, Page } from 'playwright-core'
import { startServer, postForm, waitStatus, type RunningServer } from '../helpers/server'
import { probe, run } from '../../src/worker/ffmpeg'
import { PRESETS } from '../../src/shared/effects'
import { launch, phoneContext, sleep } from './browser'

/** Уровень (дБ) в узкой полосе вокруг f. Голограмма в фикстуре — 220 Гц, фейковый микрофон Chrome — 440 Гц. */
async function bandDb(file: string, f: number): Promise<number> {
  const out = await run('ffmpeg', ['-i', file, '-vn', '-af', `bandpass=f=${f}:width_type=q:w=8,astats=metadata=1:reset=0,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-`, '-f', 'null', '-'])
  const vals = [...out.matchAll(/RMS_level=(-?[\d.]+|-inf)/g)].map((m) => (m[1] === '-inf' ? -120 : Number(m[1])))
  return vals[vals.length - 1] ?? -120
}

// Запись демо при просмотре: картинка с холста + звук микрофона и голограммы.
describe('запись демо при просмотре', () => {
  let s: RunningServer
  let browser: Browser
  let token: string
  const dir = (() => { mkdirSync('tests/.tmp', { recursive: true }); return mkdtempSync('tests/.tmp/rec-') })()
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer({ HOLO_PUBLIC_BASE_URL: 'https://holo.example' }) // адрес в подписи ролика
    const r = await postForm(`${s.base}/api/v1/messages`, {
      mode: 'volumetric', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7',
    }, { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/long.webm') })
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready', 90000)
    token = r.json.token
    browser = await launch()
  })
  afterAll(async () => { await browser?.close(); await s?.stop() })
  // программный WebGL в headless тяжёлый: страницы прошлых тестов не должны крутиться в фоне
  const contexts: BrowserContext[] = []
  afterEach(async () => { await Promise.all(contexts.splice(0).map((c) => c.close())) })

  async function recordDemo(page: Page, name: string, seconds = 3) {
    await page.click('#btn-play')
    await page.click('#btn-rec')
    await page.waitForFunction(() => document.body.dataset.rec === 'on')
    await sleep(seconds * 1000)
    await page.click('#btn-rec')
    await page.waitForSelector('#rec-sheet:not([hidden])', { timeout: 15000 })
    const b64: string = await page.evaluate(async () => {
      const blob: Blob = (window as any).__holo.lastRecording
      const buf = new Uint8Array(await blob.arrayBuffer())
      let s = ''
      for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000))
      return btoa(s)
    })
    const file = join(dir, name)
    writeFileSync(file, Buffer.from(b64, 'base64'))
    return file
  }

  async function openViewer(opts: { muteMic?: boolean } = {}) {
    const ctx = await phoneContext(browser)
    contexts.push(ctx)
    if (opts.muteMic) {
      await ctx.addInitScript(() => {
        const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
        navigator.mediaDevices.getUserMedia = async (c) => {
          if (c && c.audio && !c.video) {
            const ac = new AudioContext()
            return ac.createMediaStreamDestination().stream // тишина вместо микрофона
          }
          return orig(c)
        }
      })
    }
    const page = await ctx.newPage()
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.goto(`${s.base}/m/${token}`)
    await page.waitForFunction(() => document.body.dataset.state === 'splash')
    await page.click('#btn-view')
    await page.waitForFunction(() => (window as any).__holo.frames > 5)
    // камера рядом с проектором — звук голограммы громкий, как у человека с телефоном у стола
    await page.evaluate(() => { const h = (window as any).__holo; h.camera.position.set(0, 0.25, 0.6); h.controls.update() })
    return { page, errors }
  }

  it('3D: в файле есть видео и звук — и голограмма (220 Гц), и микрофон (440 Гц)', async () => {
    const { page, errors } = await openViewer()
    const file = await recordDemo(page, 'demo.webm')
    const info = await probe(file).catch(() => undefined)
    expect(info?.video).toBeTruthy()
    expect(info?.audio).toBeTruthy()
    const holo = await bandDb(file, 220)
    const mic = await bandDb(file, 440)
    console.log(`запись 3D: голограмма 220 Гц ${holo.toFixed(1)} дБ, микрофон 440 Гц ${mic.toFixed(1)} дБ`)
    expect(holo).toBeGreaterThan(-35)
    expect(mic).toBeGreaterThan(-35)
    expect(await page.isVisible('#rec-share') || await page.isVisible('#rec-save')).toBe(true)
    expect(errors).toEqual([])
  })

  // Вирусность (2026-10-09): ролик из AR/3D уходит в TikTok/Reels — в углу кадра название и адрес сервиса
  it('в записи — подпись сервиса в углу кадра', async () => {
    const { page } = await openViewer()
    const file = await recordDemo(page, 'mark.webm', 2)
    const mean = async (name: string, crop: string) => {
      const out = join(dir, name)
      // у WebM от MediaRecorder нет длительности — с конца не перемотать: все кадры, берём последний
      await run('ffmpeg', ['-i', file, '-an', '-vf', `${crop},scale=1:1:flags=area`, '-f', 'rawvideo', '-pix_fmt', 'gray', out])
      const px = readFileSync(out)
      return px[px.length - 1]
    }
    // подпись — внизу слева; сравнение — та же полоса справа (тот же пол сцены, без текста)
    const mark = await mean('mark.gray', 'crop=iw*0.36:ih*0.05:iw*0.03:ih*0.94')
    const right = await mean('right.gray', 'crop=iw*0.36:ih*0.05:iw*0.61:ih*0.94')
    console.log(`подпись: яркость ${mark}, справа без подписи ${right}`)
    expect(mark).toBeGreaterThan(right + 8)
    // адрес — публичный (тот, что в ссылках и QR), а не адрес в домашней сети
    expect(await page.evaluate(() => (window as any).__holo.watermarkUrl)).toBe('holo.example')
  })

  it('контроль: без микрофона полоса 440 Гц проседает — проверка различает источники', async () => {
    const { page } = await openViewer({ muteMic: true })
    const file = await recordDemo(page, 'nomic.webm')
    const mic = await bandDb(file, 440)
    const holo = await bandDb(file, 220)
    console.log(`без микрофона: 220 Гц ${holo.toFixed(1)} дБ, 440 Гц ${mic.toFixed(1)} дБ`)
    expect(holo).toBeGreaterThan(-35)
    expect(mic).toBeLessThan(-40)
  })

  it('во время записи конец ролика не перекрывает сцену карточкой — ролик идёт по кругу', async () => {
    const { page } = await openViewer()
    await page.click('#btn-play')
    await page.click('#btn-rec')
    await page.waitForFunction(() => document.body.dataset.rec === 'on')
    await page.evaluate(() => { const p = (window as any).__holo.player; p.seek(p.duration - 0.4) })
    await sleep(1500)
    expect(await page.isHidden('#end-card')).toBe(true)
    expect(await page.evaluate(() => (window as any).__holo.player.playing)).toBe(true)
    await page.click('#btn-rec')
    await page.waitForSelector('#rec-sheet:not([hidden])')
    expect(await page.isHidden('#end-card')).toBe(true)
  })

  it('режим «Камера»: фон — камера, голограмма поверх, запись идёт с камерой', async () => {
    const { page, errors } = await openViewer()
    await page.click('#btn-camera')
    await page.waitForFunction(() => (window as any).__holo.mode === 'camera' && (window as any).__holo.cameraFrames > 5, null, { timeout: 15000 })
    const file = await recordDemo(page, 'camera.webm', 2)
    // кадр из записи: угол — фон с камеры (у фейковой камеры Chrome он зелёный), а не чёрный
    const png = join(dir, 'cam.rgb')
    // в headless программный GL даёт ~5 кадров/с — берём последний из всех кадров записи
    await run('ffmpeg', ['-i', file, '-an', '-vf', 'crop=8:8:4:4,scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', png])
    const px = readFileSync(png)
    expect(px.length).toBeGreaterThanOrEqual(3)
    const [r, g, b] = px.subarray(px.length - 3)
    expect(r + g + b).toBeGreaterThan(60)
    await page.click('#btn-camera')
    await page.waitForFunction(() => (window as any).__holo.mode === 'fallback')
    expect(errors).toEqual([])
  })
})
