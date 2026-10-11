import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import type { Browser } from 'playwright-core'
import { startServer, postForm, waitStatus, type RunningServer } from '../helpers/server'
import { PRESETS } from '../../src/shared/effects'
import { launch, phoneContext } from './browser'

// Web viewer and the app (docs/mobile/05): no stores configured — not a word; configured — links to the right store,
// and on Android also "Open in the app" (an intent that falls back to the store).
const IOS_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.7 Mobile/15E148 Safari/604.1'
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Mobile Safari/537.36'

describe('the app on the web viewer', () => {
  let browser: Browser
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    browser = await launch()
  })
  afterAll(async () => { await browser?.close() })
  const open = async (s: RunningServer, ua: string) => {
    const r = await postForm(`${s.base}/api/v1/messages`, { mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7' },
      { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready')
    const page = await (await phoneContext(browser, { userAgent: ua })).newPage()
    await page.goto(`${s.base}/m/${r.json.token}`)
    await page.waitForFunction(() => document.body.dataset.state === 'splash')
    return page
  }

  it('no stores — no block', async () => {
    const s = await startServer()
    try { expect(await (await open(s, ANDROID_UA)).isVisible('#app-promo')).toBe(false) } finally { await s.stop() }
  }, 60000)

  it('iPhone — App Store; Android — Google Play and "Open in the app" falling back to the store', async () => {
    const s = await startServer({ HOLO_APP_IOS_ID: '1234567890', HOLO_APP_IOS_URL: 'https://apps.apple.com/app/id1234567890',
      HOLO_APP_ANDROID_PACKAGE: 'app.holo.messenger', HOLO_APP_ANDROID_URL: 'https://play.google.com/store/apps/details?id=app.holo.messenger' })
    try {
      const ios = await open(s, IOS_UA)
      expect(await ios.isVisible('#app-promo')).toBe(true)
      expect(await ios.getAttribute('#app-ios', 'href')).toBe('https://apps.apple.com/app/id1234567890')
      expect(await ios.isVisible('#app-android')).toBe(false)
      expect(await ios.isVisible('#app-open')).toBe(false)
      const and = await open(s, ANDROID_UA)
      expect(await and.isVisible('#app-android')).toBe(true)
      expect(await and.isVisible('#app-ios')).toBe(false)
      const intent = (await and.getAttribute('#app-open', 'href'))!
      expect(intent).toMatch(/^intent:\/\/[^#]+\/m\/[A-Za-z0-9]+#Intent;scheme=https;package=app\.holo\.messenger;S\.browser_fallback_url=https%3A%2F%2Fplay\.google\.com/)
    } finally { await s.stop() }
  }, 120000)
})
