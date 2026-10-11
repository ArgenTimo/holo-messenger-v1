import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import type { Browser } from 'playwright-core'
import { startServer, postForm, waitStatus, type RunningServer } from '../helpers/server'
import { PRESETS } from '../../src/shared/effects'
import { launch, phoneContext, sleep } from './browser'

// Two friends' iPhones (2026-10-09): the page from the link arrives, but requests for its scripts never reach us —
// free ngrok answers them itself. So: the page is a single file (no /assets/*), and all its requests
// carry ngrok-skip-browser-warning and do not depend on cookies. Plus the very first inline script reports "page arrived".
describe('pages do not depend on the ngrok cookie', () => {
  let s: RunningServer
  let browser: Browser
  let token: string
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer()
    const r = await postForm(`${s.base}/api/v1/messages`, { mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7' },
      { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready')
    token = r.json.token
    browser = await launch()
  })
  afterAll(async () => { await browser?.close(); await s?.stop() })

  for (const [name, path] of [['recipient', () => `/m/${token}`], ['sender', () => '/']] as const) {
    it(`${name}: single-file page, every request carries the ngrok header`, async () => {
      const page = await (await phoneContext(browser)).newPage()
      const bad: string[] = []
      let first = true
      page.on('request', (r) => {
        const u = r.url()
        if (!u.startsWith(s.base)) return
        if (first) { first = false; return } // the navigation itself cannot carry the header
        if (!r.headers()['ngrok-skip-browser-warning']) bad.push(`${r.method()} ${new URL(u).pathname}`)
      })
      await page.goto(s.base + path())
      if (name === 'recipient') {
        await page.waitForFunction(() => document.body.dataset.state === 'splash')
        await page.click('#btn-view')
        await page.waitForFunction(() => (window as any).__holo.frames > 3)
      } else {
        await page.click('#btn-record')
        await sleep(6200)
        await page.click('#btn-record')
        await page.waitForFunction(() => document.body.dataset.state === 'recorded')
        await page.click('#btn-next')
        await page.click('#btn-send')
        await page.waitForSelector('#link-box:not([hidden])')
        // the QR loads right away (through fetch, with the header) even though it is folded behind "Show QR code"
        await page.waitForFunction(() => (document.getElementById('qr') as HTMLImageElement).naturalWidth > 0, null, { timeout: 60000 })
      }
      expect(bad, 'requests without the header (ngrok would replace them with its warning page)').toEqual([])
    }, 180000)
  }

  it('the first inline script reports "page arrived" — before the main script', async () => {
    const page = await (await phoneContext(browser)).newPage()
    await page.route('**/*', (r) => (r.request().url().includes('/api/v1/bundles/') ? r.abort() : r.continue()))
    await page.goto(`${s.base}/m/${token}`)
    await sleep(1500)
    const log = readFileSync(`${s.storage}/client-errors.log`, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    expect(log.some((l) => l.kind === 'boot' && l.token === token)).toBe(true)
  })
})
