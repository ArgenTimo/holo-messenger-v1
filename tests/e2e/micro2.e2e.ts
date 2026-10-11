import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import type { Browser, Page } from 'playwright-core'
import { startServer, postForm, waitStatus, type RunningServer } from '../helpers/server'
import { PRESETS } from '../../src/shared/effects'
import { launch, phoneContext, sleep } from './browser'

const ru = JSON.parse(readFileSync('src/client/i18n/locales/ru.json', 'utf8')) as Record<string, string>

// Small improvements, part 2 (2026-10-10): the studio remembers choices; the recipient knows a message is one-time;
// no connection — a clear text instead of "Failed to fetch"
describe('small things 2', () => {
  let s: RunningServer
  let browser: Browser
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer()
    browser = await launch()
  })
  afterAll(async () => { await browser?.close(); await s?.stop() })

  async function toStudio(page: Page) {
    await page.click('#btn-record'); await sleep(6200); await page.click('#btn-record')
    await page.waitForFunction(() => document.body.dataset.state === 'recorded')
    await page.click('#btn-next')
    await page.waitForSelector('[data-effect="burn"]')
  }

  it('the studio remembers effect, shape and link lifetime between visits', async () => {
    const ctx = await phoneContext(browser)
    const page = await ctx.newPage()
    await page.goto(s.base + '/')
    await toStudio(page)
    await page.click('[data-effect="burn"]')
    await page.click('[data-shape="heart"]')
    await page.click('#fold-link summary') // link settings are folded (the studio shows the main choices first)
    await page.selectOption('#lifetime', 'days_30')
    const again = await ctx.newPage() // same browser, a new visit
    await again.goto(s.base + '/')
    await toStudio(again)
    expect(await again.getAttribute('[data-effect="burn"]', 'aria-checked')).toBe('true')
    expect(await again.getAttribute('[data-shape="heart"]', 'aria-checked')).toBe('true')
    expect(await again.inputValue('#lifetime')).toBe('days_30')
    await ctx.close()
  }, 120000)

  it('one-time: the recipient sees on the splash that it will disappear; a regular one has no warning', async () => {
    const mk = async (lifetime: string) => {
      const r = await postForm(`${s.base}/api/v1/messages`, { mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime },
        { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
      await waitStatus(s.base, r.json.id, (j) => j.status === 'ready')
      return r.json.token as string
    }
    const page = await (await phoneContext(browser)).newPage()
    await page.goto(`${s.base}/m/${await mk('once')}`)
    await page.waitForFunction(() => document.body.dataset.state === 'splash')
    expect(await page.isVisible('#splash-once')).toBe(true)
    expect(await page.textContent('#splash-once')).toBe(ru['view.onceHint'])
    await page.goto(`${s.base}/m/${await mk('days_7')}`)
    await page.waitForFunction(() => document.body.dataset.state === 'splash')
    expect(await page.isVisible('#splash-once')).toBe(false)
    await page.context().close()
  }, 120000)

  it('no connection when sending — a clear text, not "Failed to fetch"', async () => {
    const ctx = await phoneContext(browser)
    const page = await ctx.newPage()
    await page.goto(s.base + '/')
    await toStudio(page)
    await ctx.setOffline(true)
    await page.click('#btn-send')
    await page.waitForFunction(() => document.getElementById('sent-error')!.textContent!.length > 0, null, { timeout: 15000 })
    expect(await page.textContent('#sent-error')).toBe(ru['reason.network'])
    await ctx.close()
  }, 120000)
})
