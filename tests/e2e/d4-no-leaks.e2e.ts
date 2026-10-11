import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import type { Browser } from 'playwright-core'
import { startServer, postForm, waitStatus, type RunningServer } from '../helpers/server'
import { PRESETS } from '../../src/shared/effects'
import { launch, phoneContext, sleep } from './browser'

// D4: the token is a password. The recipient page makes no request anywhere except our own API.
describe('D4 the token does not leak', () => {
  let s: RunningServer
  let browser: Browser
  let token: string
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer()
    const r = await postForm(`${s.base}/api/v1/messages`, {
      mode: 'flat', effect_id: 'ghost', effect: JSON.stringify(PRESETS.ghost), lifetime: 'days_7',
    }, { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready')
    token = r.json.token
    browser = await launch()
  })
  afterAll(async () => { await browser?.close(); await s?.stop() })

  it('every request from /m/:token goes only to our own address', async () => {
    const ctx = await phoneContext(browser)
    const page = await ctx.newPage()
    const foreign: string[] = []
    const origin = new URL(s.base).origin
    page.on('request', (req) => {
      const u = req.url()
      if (!u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('blob:')) foreign.push(u)
    })
    await page.goto(`${s.base}/m/${token}`)
    await page.waitForFunction(() => document.body.dataset.state === 'splash')
    await page.click('#btn-view')
    await page.waitForFunction(() => (window as any).__holo.frames > 5 && document.body.dataset.state === 'playing') // plays by itself
    await sleep(1000)
    expect(foreign).toEqual([])
    const res = await page.goto(`${s.base}/m/${token}`)
    expect(res!.headers()['referrer-policy']).toBe('no-referrer')
  })
})
