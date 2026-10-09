import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import type { Browser } from 'playwright-core'
import { startServer, postForm, waitStatus, type RunningServer } from '../helpers/server'
import { PRESETS } from '../../src/shared/effects'
import { launch, phoneContext, sleep } from './browser'

// Ноутбук 2026-10-09: браузер отключил WebGL (сбой GPU-процесса) — звук шёл, голограммы не было, ни слова почему.
describe('нет WebGL', () => {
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
    browser = await launch(['--disable-webgl', '--disable-webgl2', '--disable-3d-apis'])
  })
  afterAll(async () => { await browser?.close(); await s?.stop() })

  it('понятное сообщение вместо чёрного экрана со звуком', async () => {
    const page = await (await phoneContext(browser)).newPage()
    await page.goto(`${s.base}/m/${token}`)
    await page.waitForFunction(() => document.body.dataset.state === 'splash')
    await page.click('#btn-view')
    await page.waitForFunction(() => document.body.dataset.state === 'error', null, { timeout: 15000 })
    expect(await page.isVisible('#splash-status')).toBe(true)
    expect(await page.textContent('#splash-status')).toMatch(/3D-графика/)
    expect(await page.isVisible('#btn-view')).toBe(false) // повторное нажатие не поможет — кнопки нет
    await sleep(500)
    expect(await page.evaluate(() => (window as any).__holo.player.video.paused)).toBe(true) // без звука в пустоту
  })
})
