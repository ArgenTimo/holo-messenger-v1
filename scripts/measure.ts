// Section E numbers from docs/11-acceptance.md that can be measured without a phone.
// npx tsx scripts/measure.ts → prints JSON. What was measured and how is in the `how` fields.
import { mkdirSync, mkdtempSync, copyFileSync, statSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { processMessage } from '../src/worker/pipeline'
import { PRESETS } from '../src/shared/effects'
import { startServer, postForm, waitStatus } from '../tests/helpers/server'
import { launch, phoneContext, sleep } from '../tests/e2e/browser'

const effect = { id: 'hologram_classic' as const, params: PRESETS.hologram_classic }

async function bundle(mode: 'flat' | 'volumetric') {
  mkdirSync('tests/.tmp', { recursive: true })
  const dir = mkdtempSync('tests/.tmp/m-')
  const src = join(dir, 'src.webm')
  copyFileSync('fixtures/long.webm', src)
  const t0 = performance.now()
  const m = await processMessage({ id: 'm_measure', sourcePath: src, outDir: join(dir, 'b'), mode, effect, heightM: 0.42 })
  const seconds = (performance.now() - t0) / 1000
  const bytes = statSync(join(dir, 'b', 'atlas.mp4')).size
  rmSync(dir, { recursive: true })
  return { mode, clip_s: m.duration_ms / 1000, atlas_mb: +(bytes / 1e6).toFixed(2), processing_s: +seconds.toFixed(1) }
}

async function viewer() {
  const s = await startServer()
  try {
    const r = await postForm(`${s.base}/api/v1/messages`, {
      mode: 'volumetric', effect_id: 'hologram_classic', effect: JSON.stringify(PRESETS.hologram_classic), lifetime: 'days_7',
    }, { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/long.webm') })
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready', 120000)
    const b = await launch()
    const page = await (await phoneContext(b)).newPage()
    await page.goto(`${s.base}/m/${r.json.token}`)
    await page.waitForFunction(() => document.body.dataset.state === 'splash')
    await page.click('#btn-view')
    await page.waitForFunction(() => (window as any).__holo.firstFrameAt)
    const first = await page.evaluate(() => { const h = (window as any).__holo; return h.firstFrameAt - h.viewClickedAt })
    await page.click('#btn-play')
    await sleep(500)
    const fps = await page.evaluate(async () => {
      const h = (window as any).__holo
      const f0 = h.frames, t0 = performance.now()
      await new Promise((r) => setTimeout(r, 4000))
      return (h.frames - f0) / ((performance.now() - t0) / 1000)
    })
    await b.close()
    return { click_to_first_frame_ms: Math.round(first), fps: +fps.toFixed(1) }
  } finally {
    await s.stop()
  }
}

const out = {
  machine: (await import('node:os')).cpus()[0].model,
  bundles: [await bundle('flat'), await bundle('volumetric')],
  viewer_headless: await viewer(),
  how: {
    bundles: 'fixtures/long.webm (15 s, synthetic testsrc2 + sine, 720×1280 VP8/Opus), processMessage on box/flat stubs, wall-clock time',
    viewer_headless: 'headless Chrome, swiftshader (software GL), 393×852 dpr2, FALLBACK 3D viewer, volumetric grid 128×228. NOT AR and NOT a phone.',
  },
}
console.log(JSON.stringify(out, null, 2))
rmSync('tests/.tmp', { recursive: true, force: true })
