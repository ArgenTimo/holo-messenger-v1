import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execSync } from 'node:child_process'
import { mkdirSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Browser, Page } from 'playwright-core'
import { startServer, type RunningServer } from '../helpers/server'
import { EFFECT_IDS } from '../../src/shared/effects'
import { launch, phoneContext, sleep } from './browser'

const still = async (page: Page, t = 2) => Uint8Array.from(Buffer.from(await page.evaluate((t) => (window as any).__holo.still(t), t), 'base64'))
const coverage = (px: Uint8Array) => { let n = 0; for (let i = 3; i < px.length; i += 4) if (px[i] > 20) n++; return n / (px.length / 4) }
const diff = (a: Uint8Array, b: Uint8Array) => { let s = 0, n = 0; for (let i = 0; i < a.length; i += 4) { if (a[i + 3] < 8 && b[i + 3] < 8) continue; s += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]); n += 3 } return s / Math.max(1, n) }

// Effects ported from holo-effects: the shader compiles, there is a picture, and each one looks different.
describe('effects from the holo-effects studio', () => {
  let s: RunningServer
  let browser: Browser
  let page: Page
  const shaderErrors: string[] = []
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer()
    mkdirSync('tests/.tmp', { recursive: true })
    const y4m = resolve('tests/.tmp/camera.y4m')
    if (!existsSync(y4m)) execSync(`ffmpeg -hide_banner -loglevel error -y -f lavfi -i testsrc2=s=360x640:r=15:d=3 -pix_fmt yuv420p ${y4m}`)
    browser = await launch([`--use-file-for-fake-video-capture=${y4m}`])
    page = await (await phoneContext(browser)).newPage()
    page.on('console', (m) => { if (m.type() === 'error' || /Shader Error|WebGLProgram/.test(m.text())) shaderErrors.push(m.text().slice(0, 300)) })
    page.on('pageerror', (e) => shaderErrors.push(e.message))
    await page.goto(s.base + '/')
    await page.click('#btn-record')
    await sleep(6200)
    await page.click('#btn-record')
    await page.waitForFunction(() => document.body.dataset.state === 'recorded')
    await page.click('#btn-next')
    await page.waitForFunction(() => (window as any).__holo?.studioReady === true)
  }, 120000)
  afterAll(async () => { await browser?.close(); await s?.stop() })

  it('all 14: shader without errors, picture not empty, each differs from "Clean"', async () => {
    const shots: Record<string, Uint8Array> = {}
    for (const id of EFFECT_IDS) {
      await page.click(`[data-effect="${id}"]`)
      shots[id] = await still(page)
    }
    const report = EFFECT_IDS.map((id) => `${id}: coverage ${(coverage(shots[id]) * 100).toFixed(0)}%, difference from "Clean" ${diff(shots[id], shots.clean).toFixed(1)}`)
    console.log(report.join('\n'))
    expect(shaderErrors).toEqual([])
    for (const id of EFFECT_IDS) expect(coverage(shots[id]), id).toBeGreaterThan(0.1)
    for (const id of EFFECT_IDS.filter((x) => x !== 'clean')) expect(diff(shots[id], shots.clean), id).toBeGreaterThan(8)
  }, 120000)
})
