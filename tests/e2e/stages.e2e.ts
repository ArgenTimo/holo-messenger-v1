import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import type { Browser } from 'playwright-core'
import { startServer, postForm, waitStatus, type RunningServer } from '../helpers/server'
import { PRESETS, EFFECT_STAGE, type EffectId } from '../../src/shared/effects'
import { launch, phoneContext, sleep } from './browser'

// Each effect has its own entrance scene: what it stands on and how it appears (EFFECT_STAGE).
const CASES: EffectId[] = ['hologram_classic', 'demon', 'ghost', 'ice', 'electric', 'gold', 'digital']

describe('effect entrance scenes', () => {
  let s: RunningServer
  let browser: Browser
  const tokens: Record<string, string> = {}
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer()
    for (const id of CASES) {
      const r = await postForm(`${s.base}/api/v1/messages`, { mode: 'volumetric', effect_id: id, effect: JSON.stringify(PRESETS[id]), lifetime: 'days_7' },
        { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
      await waitStatus(s.base, r.json.id, (j) => j.status === 'ready', 60000)
      tokens[id] = r.json.token
    }
    browser = await launch()
  }, 300000)
  afterAll(async () => { await browser?.close(); await s?.stop() })

  for (const id of CASES) {
    it(`${id}: scene "${EFFECT_STAGE[id]}" is drawn first, then the figure appears`, async () => {
      const ctx = await phoneContext(browser)
      const page = await ctx.newPage()
      const errors: string[] = []
      page.on('pageerror', (e) => errors.push(e.message))
      page.on('console', (m) => { if (/Shader Error|WebGLProgram/.test(m.text())) errors.push(m.text().slice(0, 200)) })
      await page.goto(`${s.base}/m/${tokens[id]}`)
      await page.waitForFunction(() => document.body.dataset.state === 'splash')
      await page.click('#btn-view')
      await page.waitForFunction(() => (window as any).__holo.frames > 1)
      const early = await page.evaluate(() => ({ ...(window as any).__holo.player.holo.state, children: (window as any).__holo.player.holo.projector.children.map((c: any) => c.name) }))
      expect(early.stage).toBe(EFFECT_STAGE[id])
      // the stage leads, the figure follows (it starts while the stage is still being drawn — INTRO.figureAt)
      expect(early.reveal, 'the figure has not fully appeared yet').toBeLessThan(1)
      expect(early.draw, 'the stage is ahead of the figure').toBeGreaterThanOrEqual(early.reveal)
      expect(early.children.join()).toContain(EFFECT_STAGE[id] === 'coin' ? 'projector' : `stage-${EFFECT_STAGE[id]}`)
      await page.waitForFunction(() => (window as any).__holo.player.holo.state.reveal >= 1, null, { timeout: 15000 })
      const late = await page.evaluate(() => (window as any).__holo.player.holo.state)
      expect(late.draw).toBe(1)
      const expectParticles = (PRESETS[id].p1_rate ?? 0) > 0
      expect(late.particles.length > 0, `particles for ${id}`).toBe(expectParticles)
      expect(errors).toEqual([])
      await ctx.close()
    }, 60000)
  }
})
