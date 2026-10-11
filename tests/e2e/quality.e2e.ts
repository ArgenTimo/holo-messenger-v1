import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Browser } from 'playwright-core'
import { startServer, getJson, type RunningServer } from '../helpers/server'
import { QUALITY, QUALITIES } from '../../src/shared/quality'
import ru from '../../src/client/i18n/locales/ru.json'
import { launch, phoneContext, sleep } from './browser'

// Volume quality in the studio: buttons, recompute with progress, remembering, sending the computed variant.
// Models are faked: the server "sees" a GPU, but processing takes the fallback path — the logic is tested, not the models.
describe('volume quality in the studio', () => {
  let s: RunningServer
  let browser: Browser
  let env: Record<string, string>
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    mkdirSync('tests/.tmp', { recursive: true })
    const w = mkdtempSync('tests/.tmp/w-')
    for (const q of QUALITIES) writeFileSync(join(w, QUALITY[q].weights), '')
    writeFileSync(join(w, 'rvm_mobilenetv3_fp32.torchscript'), '')
    env = {
      HOLO_WEIGHTS: w, HOLO_SEGMENTATION: 'rvm', HOLO_DEPTH: 'sapiens',
      HOLO_PYTHON: resolve('tests/helpers/python-no-gpu.sh'), NO_GPU_HARD: '1', FAKE_GPU: 'yes',
    }
    s = await startServer({ ...env, HOLO_WORKER_DELAY_MS: '800' })
    browser = await launch()
  })
  afterAll(async () => { await browser?.close(); await s?.stop() })

  it('"High" → recompute with progress → denser grid; "Standard" again — no recompute; the chosen one is sent', async () => {
    const page = await (await phoneContext(browser)).newPage()
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.goto(s.base + '/')
    await page.click('#btn-record')
    await sleep(6200)
    await page.click('#btn-record')
    await page.waitForFunction(() => document.body.dataset.state === 'recorded')
    await page.click('#btn-next')
    expect(await page.isVisible('#quality')).toBe(false) // flat mode has no quality
    await page.click('#mode-volumetric')
    await page.waitForFunction(() => (window as any).__holo.volume?.frames > 5, null, { timeout: 60000 })
    await page.click('#fold-setup summary') // quality is among the folded settings ("Adjust")
    expect(await page.isVisible('#quality')).toBe(true)
    expect(await page.isEnabled('[data-quality="high"]')).toBe(true)

    await page.click('[data-quality="high"]')
    await page.waitForSelector('#volume-progress:not([hidden])', { timeout: 5000 })
    await page.waitForFunction(() => document.getElementById('volume-progress')!.hidden, null, { timeout: 60000 })
    const grid = await page.evaluate(() => { const m = (window as any).__holo.volume.manifest; return [m.geometry.grid_w, m.geometry.grid_h] })
    expect(grid).toEqual(QUALITY.high.grid)

    await page.click('[data-quality="standard"]')
    await sleep(300)
    expect(await page.isHidden('#volume-progress')).toBe(true) // already computed — no recompute
    // drafts on the server: one standard and one high, no second recompute
    const drafts = readdirSync(join(s.storage, 'messages')).filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(readFileSync(join(s.storage, 'messages', f), 'utf8'))).filter((r) => r.published === false)
    expect(drafts.map((r) => r.quality ?? 'standard').sort()).toEqual(['high', 'standard'])

    await page.click('[data-quality="high"]')
    await page.click('#btn-send')
    await page.waitForFunction(() => document.body.dataset.state === 'ready-sent', null, { timeout: 60000 })
    const token = (await page.inputValue('#link')).split('/m/')[1]
    const m = (await getJson(`${s.base}/api/v1/bundles/${token}/manifest.json`)).json
    expect([m.geometry.grid_w, m.geometry.grid_h]).toEqual(QUALITY.high.grid)
    expect(errors).toEqual([])
    await page.context().close() // open studios with a volume render in software and choke the next tests
  }, 180000)

  // Complaint 2026-10-09: switch on volume — "Standard" starts; press "Max" — you wait for the unwanted one to finish
  it('switching before ready: the unfinished draft is cancelled, the chosen one does not wait for it', async () => {
    // a dedicated server with slow "processing" — to switch while the standard draft is still building
    const slow = await startServer({ ...env, HOLO_WORKER_DELAY_MS: '8000' })
    try {
    const page = await (await phoneContext(browser)).newPage()
    await page.goto(slow.base + '/')
    await page.click('#btn-record')
    await sleep(6200)
    await page.click('#btn-record')
    await page.waitForFunction(() => document.body.dataset.state === 'recorded')
    await page.click('#btn-next')
    await page.click('#mode-volumetric')
    // progress is told in steps ("Cutting out the figure — 12%"), or "in the queue"
    const words = [ru['draft.step.cut'], ru['draft.step.depth'], ru['draft.step.pack']].map((w) => w.split(' {p}')[0].split(' — ')[0]).concat(ru['draft.queued'].replace('…', ''))
    await page.waitForFunction((words) => words.some((w) => document.getElementById('volume-text')!.textContent!.includes(w)), words, { timeout: 20000 })
    await page.click('#fold-setup summary')
    await page.click('[data-quality="max"]')
    await page.waitForFunction(() => document.getElementById('volume-progress')!.hidden, null, { timeout: 60000 })
    const grid = await page.evaluate(() => { const m = (window as any).__holo.volume.manifest; return [m.geometry.grid_w, m.geometry.grid_h] })
    expect(grid).toEqual(QUALITY.max.grid)
    await sleep(500)
    const recs = readdirSync(join(slow.storage, 'messages')).filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(readFileSync(join(slow.storage, 'messages', f), 'utf8'))).filter((r) => r.published === false && r.mode === 'volumetric')
    const std = recs.filter((r) => (r.quality ?? 'standard') === 'standard' && Date.parse(r.created_at) > Date.now() - 120000)
    expect(std.at(-1)?.status).toBe('failed')
    expect(std.at(-1)?.reason).toBe('draft cancelled') // CANCELLED in src/server/queue.ts
    await page.context().close()
    } finally { await slow.stop() }
  }, 180000)

  // "Ultra" (2026-10-10): experiment, up to 30 minutes — the button says "up to 30 min", the hint explains the gain and that the link works right away
  it('"Ultra": "up to 30 min" button, experiment hint; the result is the densest grid', async () => {
    const ru = JSON.parse(readFileSync('src/client/i18n/locales/ru.json', 'utf8')) as Record<string, string>
    const page = await (await phoneContext(browser)).newPage()
    await page.goto(s.base + '/')
    await page.click('#btn-record'); await sleep(6200); await page.click('#btn-record')
    await page.waitForFunction(() => document.body.dataset.state === 'recorded')
    await page.click('#btn-next')
    await page.click('#mode-volumetric')
    await page.click('#fold-setup summary')
    const btn = '[data-quality="ultra"]'
    await page.waitForSelector(btn)
    expect(await page.$eval(btn, (b) => b.querySelector('span')!.textContent)).toBe(ru['quality.ultra'])
    expect(await page.$eval(btn, (b) => b.querySelector('small')!.textContent)).toBe(ru['quality.upTo'].replace('{m}', '30'))
    expect(await page.isEnabled(btn)).toBe(true)
    await page.click(btn)
    expect(await page.textContent('#quality-hint')).toBe(ru['quality.hintUltra'])
    await page.waitForFunction(() => (window as any).__holo.volume?.manifest?.geometry?.grid_w === 384, null, { timeout: 90000 })
    const grid = await page.evaluate(() => { const m = (window as any).__holo.volume.manifest; return [m.geometry.grid_w, m.geometry.grid_h] })
    expect(grid).toEqual(QUALITY.ultra.grid)
    await page.context().close()
  }, 180000)
})
