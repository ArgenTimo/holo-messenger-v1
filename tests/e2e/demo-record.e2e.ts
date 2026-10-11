import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { execSync } from 'node:child_process'
import type { Browser, BrowserContext, Page } from 'playwright-core'
import { startServer, postForm, waitStatus, type RunningServer } from '../helpers/server'
import { probe, run } from '../../src/worker/ffmpeg'
import { PRESETS } from '../../src/shared/effects'
import { launch, phoneContext, sleep } from './browser'

/** Level (dB) in a narrow band around f. The fixture hologram is 220 Hz, Chrome's fake microphone is 440 Hz. */
async function bandDb(file: string, f: number): Promise<number> {
  const out = await run('ffmpeg', ['-i', file, '-vn', '-af', `bandpass=f=${f}:width_type=q:w=8,astats=metadata=1:reset=0,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-`, '-f', 'null', '-'])
  const vals = [...out.matchAll(/RMS_level=(-?[\d.]+|-inf)/g)].map((m) => (m[1] === '-inf' ? -120 : Number(m[1])))
  return vals[vals.length - 1] ?? -120
}

// Demo recording while viewing: picture from the canvas + sound from the microphone and the hologram.
describe('demo recording while viewing', () => {
  let s: RunningServer
  let browser: Browser
  let token: string
  const dir = (() => { mkdirSync('tests/.tmp', { recursive: true }); return mkdtempSync('tests/.tmp/rec-') })()
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer({ HOLO_PUBLIC_BASE_URL: 'https://holo.example' }) // the address in the video watermark
    const r = await postForm(`${s.base}/api/v1/messages`, {
      mode: 'volumetric', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7',
    }, { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/long.webm') })
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready', 90000)
    token = r.json.token
    browser = await launch()
  })
  afterAll(async () => { await browser?.close(); await s?.stop() })
  // software WebGL in headless is heavy: previous tests' pages must not keep running in the background
  const contexts: BrowserContext[] = []
  afterEach(async () => { await Promise.all(contexts.splice(0).map((c) => c.close())) })

  /** "⋯" → "Record a screen video"; the recording starts the message over; the red "■ 0:05" in the top bar stops it */
  async function startRec(page: Page) {
    await page.click('#btn-more')
    await page.click('#btn-rec')
    await page.waitForFunction(() => document.body.dataset.rec === 'on')
    expect(await page.isVisible('#rec-stop')).toBe(true)
  }
  async function recordDemo(page: Page, name: string, seconds = 3) {
    await startRec(page)
    await sleep(seconds * 1000)
    await page.click('#rec-stop')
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
            return ac.createMediaStreamDestination().stream // silence instead of the microphone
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
    // camera next to the projector — the hologram is loud, as for a person holding a phone at the table
    await page.evaluate(() => { const h = (window as any).__holo; h.camera.position.set(0, 0.25, 0.6); h.controls.update() })
    return { page, errors }
  }

  it('3D: the file has video and sound — both the hologram (220 Hz) and the microphone (440 Hz)', async () => {
    const { page, errors } = await openViewer()
    const file = await recordDemo(page, 'demo.webm')
    const info = await probe(file).catch(() => undefined)
    expect(info?.video).toBeTruthy()
    expect(info?.audio).toBeTruthy()
    const holo = await bandDb(file, 220)
    const mic = await bandDb(file, 440)
    console.log(`3D recording: hologram 220 Hz ${holo.toFixed(1)} dB, microphone 440 Hz ${mic.toFixed(1)} dB`)
    expect(holo).toBeGreaterThan(-35)
    expect(mic).toBeGreaterThan(-35)
    expect(await page.isVisible('#rec-share') || await page.isVisible('#rec-save')).toBe(true)
    expect(errors).toEqual([])
  })

  // Virality (2026-10-09): AR/3D clips go to TikTok/Reels — the service name and address sit in the frame corner
  it('the recording has the service watermark in the corner', async () => {
    const { page } = await openViewer()
    const file = await recordDemo(page, 'mark.webm', 2)
    const mean = async (name: string, crop: string) => {
      const out = join(dir, name)
      // MediaRecorder WebM has no duration — cannot seek from the end: take all frames, use the last
      await run('ffmpeg', ['-i', file, '-an', '-vf', `${crop},scale=1:1:flags=area`, '-f', 'rawvideo', '-pix_fmt', 'gray', out])
      const px = readFileSync(out)
      return px[px.length - 1]
    }
    // the watermark is bottom left; compare with the same strip on the right (same floor, no text)
    const mark = await mean('mark.gray', 'crop=iw*0.36:ih*0.05:iw*0.03:ih*0.94')
    const right = await mean('right.gray', 'crop=iw*0.36:ih*0.05:iw*0.61:ih*0.94')
    console.log(`watermark: brightness ${mark}, right side without watermark ${right}`)
    expect(mark).toBeGreaterThan(right + 8)
    // the address is the public one (as in links and QR), not the home network address
    expect(await page.evaluate(() => (window as any).__holo.watermarkUrl)).toBe('holo.example')
  })

  it('control: without a microphone the 440 Hz band drops — the check tells sources apart', async () => {
    const { page } = await openViewer({ muteMic: true })
    const file = await recordDemo(page, 'nomic.webm')
    const mic = await bandDb(file, 440)
    const holo = await bandDb(file, 220)
    console.log(`no microphone: 220 Hz ${holo.toFixed(1)} dB, 440 Hz ${mic.toFixed(1)} dB`)
    expect(holo).toBeGreaterThan(-35)
    expect(mic).toBeLessThan(-40)
  })

  it('while recording, the end of the clip does not cover the scene with a card — the clip loops', async () => {
    const { page } = await openViewer()
    await startRec(page)
    await page.evaluate(() => { const p = (window as any).__holo.player; p.seek(p.duration - 0.4) })
    await sleep(1500)
    expect(await page.isHidden('#end-card')).toBe(true)
    expect(await page.evaluate(() => (window as any).__holo.player.playing)).toBe(true)
    await page.click('#rec-stop')
    await page.waitForSelector('#rec-sheet:not([hidden])')
    expect(await page.isHidden('#end-card')).toBe(true)
  })

  it('"Camera" mode: camera background, hologram on top, recording includes the camera', async () => {
    const { page, errors } = await openViewer()
    await page.click('#btn-more')
    await page.click('#btn-camera')
    await page.waitForFunction(() => (window as any).__holo.mode === 'camera' && (window as any).__holo.cameraFrames > 5, null, { timeout: 15000 })
    // software GL in headless gives ~5 fps, and on a loaded machine as little as one frame in 2 s — and the very first
    // frame may come before the camera picture: record longer and look for the camera in any frame
    const file = await recordDemo(page, 'camera.webm', 4)
    // the corner of each frame: the camera background (green with Chrome's fake camera), not black
    const png = join(dir, 'cam.rgb')
    await run('ffmpeg', ['-i', file, '-an', '-vf', 'crop=8:8:4:4,scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', png])
    const px = readFileSync(png)
    expect(px.length).toBeGreaterThanOrEqual(3)
    let brightest = 0
    for (let i = 0; i + 2 < px.length; i += 3) brightest = Math.max(brightest, px[i] + px[i + 1] + px[i + 2])
    expect(brightest).toBeGreaterThan(60)
    await page.click('#rec-close')
    await page.click('#btn-more')
    await page.click('#btn-camera')
    await page.waitForFunction(() => (window as any).__holo.mode === 'fallback')
    expect(errors).toEqual([])
  })
})
