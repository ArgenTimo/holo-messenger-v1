import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import type { Browser } from 'playwright-core'
import { startServer, postForm, waitStatus, type RunningServer } from '../helpers/server'
import { PRESETS } from '../../src/shared/effects'
import ru from '../../src/client/i18n/locales/ru.json'
import { launch, phoneContext } from './browser'

// There is no real WebXR in headless. navigator.xr is faked — we test our own logic around it.
type XrMock = 'no-session' | 'no-hit-test'
function installXrMock(kind: XrMock) {
  const log: any[] = []
  ;(window as any).__xrLog = log
  const session = {
    addEventListener() {}, removeEventListener() {},
    async requestReferenceSpace(type: string) { log.push(['refspace', type]); return {} },
    async requestHitTestSource(opts: any) { log.push(['hit-test-source', !!opts?.space]); throw new DOMException('hit-test forbidden', 'NotSupportedError') },
    async end() { log.push(['end']) },
  }
  Object.defineProperty(navigator, 'xr', {
    configurable: true,
    value: {
      async isSessionSupported(mode: string) { log.push(['supported?', mode]); return mode === 'immersive-ar' },
      async requestSession(mode: string, init: any) {
        log.push(['requestSession', mode, init?.requiredFeatures ?? [], init?.optionalFeatures ?? [], init?.domOverlay?.root?.id ?? null])
        if (kind === 'no-session') throw new DOMException('hit-test not supported', 'NotSupportedError')
        return session
      },
    },
  })
}

describe('S3 AR: fallback path (A5)', () => {
  let s: RunningServer
  let browser: Browser
  let token: string
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer()
    const r = await postForm(`${s.base}/api/v1/messages`, {
      mode: 'flat', effect_id: 'hologram_classic', effect: JSON.stringify(PRESETS.hologram_classic), lifetime: 'days_7',
    }, { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready')
    token = r.json.token
    browser = await launch()
  })
  afterAll(async () => { await browser?.close(); await s?.stop() })

  for (const kind of ['no-session', 'no-hit-test'] as const) {
    it(`${kind}: AR requested with hit-test and DOM overlay; refusal → 3D viewer, not a white screen`, async () => {
      const ctx = await phoneContext(browser)
      await ctx.addInitScript(installXrMock, kind)
      const page = await ctx.newPage()
      const errors: string[] = []
      page.on('pageerror', (e) => errors.push(e.message))
      await page.goto(`${s.base}/m/${token}`)
      await page.waitForFunction(() => document.body.dataset.state === 'splash')
      // AR is possible here: the button says where it opens, and the camera is announced before the system asks for it
      expect(await page.textContent('#btn-view')).toBe(ru['view.viewAr'])
      expect(await page.isVisible('#ar-privacy')).toBe(true)
      await page.click('#btn-view')
      await page.waitForFunction(() => (window as any).__holo.frames > 5, null, { timeout: 15000 })
      const log = await page.evaluate(() => (window as any).__xrLog)
      const req = log.find((e: any[]) => e[0] === 'requestSession')
      expect(req, JSON.stringify(log)).toBeTruthy()
      expect(req[1]).toBe('immersive-ar')
      expect(req[2]).toContain('hit-test')
      expect(req[3]).toContain('dom-overlay')
      expect(req[4]).toBe('overlay')
      if (kind === 'no-hit-test') {
        expect(log.some((e: any[]) => e[0] === 'hit-test-source')).toBe(true)
        expect(log.some((e: any[]) => e[0] === 'end')).toBe(true) // the session was closed afterwards
      }
      expect(await page.evaluate(() => (window as any).__holo.mode)).toBe('fallback')
      expect(await page.isVisible('#stage')).toBe(true)
      expect(await page.isVisible('#panel')).toBe(true)
      expect(errors).toEqual([])
      await ctx.close()
    })
  }
})
