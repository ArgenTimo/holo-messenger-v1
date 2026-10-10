import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import type { Browser, Frame } from 'playwright-core'
import { startServer, postForm, getJson, type RunningServer } from '../helpers/server'
import { PRESETS } from '../../src/shared/effects'
import { launch, phoneContext } from './browser'

// Эмулятор мобильного приложения (docs/mobile/08): рамка телефона /emu.html → прототип /app.html поверх настоящего API.
// Проверяем настоящие части: аккаунт и ник, магазин с тестовым чеком, замки в студии по правам, голо в чате.
describe('эмулятор приложения', () => {
  let browser: Browser
  let s: RunningServer
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    browser = await launch()
    s = await startServer({ HOLO_MONETIZATION: 'on', HOLO_STORE_VERIFIER: 'fake' })
  }, 120000)
  afterAll(async () => { await s?.stop(); await browser?.close() })

  const appFrame = async (page: import('playwright-core').Page): Promise<Frame> => {
    for (let i = 0; i < 100; i++) {
      const f = page.frames().find((x) => x.url().includes('/app.html'))
      if (f) return f
      await page.waitForTimeout(100)
    }
    throw new Error('нет кадра app.html')
  }

  it('аккаунт без вопросов → ник → покупка открывает право → замки в студии и голо в чате', async () => {
    const ctx = await phoneContext(browser, { viewport: { width: 1280, height: 900 }, isMobile: false, hasTouch: false, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    try {
      await page.goto(`${s.base}/emu.html`)
      await page.waitForSelector('#status .on') // сервер в режиме эмулятора: права закрыты, тестовые чеки
      const app = await appFrame(page)

      // первый запуск: аккаунт создан сам, спрашивают только ник
      await app.waitForSelector('text=Ваш ник')
      const token = await app.evaluate(() => JSON.parse(localStorage.getItem('holo.app.token')!))
      expect(token).toMatch(/\S{20,}/)
      const nick = `emu_${Date.now().toString(36)}`
      await app.fill('input', nick)
      await app.click('text=Готово')
      await app.waitForSelector('text=Чаты')

      // студия внутри приложения: платные эффекты под замком (подсказка; закрывает сервер)
      await app.click('.fab')
      const studio = async () => {
        for (let i = 0; i < 100; i++) {
          const f = page.frames().find((x) => x.url().includes('/?app=1'))
          if (f && await f.evaluate(() => document.body.dataset.state).catch(() => '')) return f
          await page.waitForTimeout(100)
        }
        throw new Error('нет студии')
      }
      let st = await studio()
      await st.waitForFunction(() => [...document.querySelectorAll('style')].some((x) => x.textContent!.includes('[data-effect="demon"]::after')))
      await app.click('#sheet-close')

      // магазин: тестовая покупка пакета «Огонь» → право есть на сервере
      await app.click('.tabs >> text=Профиль')
      await app.click('button:has-text("Магазин")')
      const fire = app.locator('.card', { hasText: 'Пакет «Огонь»' })
      await fire.locator('button:has-text("Купить")').click()
      await fire.locator('text=есть').waitFor()
      const mine = await page.evaluate(async ({ base, token }) => (await fetch(`${base}/api/v2/me/entitlements`, { headers: { authorization: `Bearer ${token}` } })).json(), { base: s.base, token })
      expect(mine.features).toContain('effect:demon')

      // замок с купленного снят, с некупленного — нет
      await app.click('button[aria-label="Назад"]') // магазин → профиль
      await app.click('.tabs >> text=Чаты')
      await app.click('.fab')
      st = await studio()
      await st.waitForFunction(() => [...document.querySelectorAll('style')].some((x) => x.textContent!.includes('[data-effect="ice"]::after')))
      expect(await st.evaluate(() => [...document.querySelectorAll('style')].some((x) => x.textContent!.includes('[data-effect="demon"]::after')))).toBe(false)

      // голо из студии → в чат: сообщение настоящее (сервер), событие «отправлено» — как его шлёт студия
      const r = await postForm(`${s.base}/api/v1/messages`, { mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'once' },
        { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
      expect(r.status).toBe(202)
      await st.evaluate((b) => window.parent.postMessage({ type: 'holo:sent', id: b.id, token: b.token, url: b.url, delete_key: b.delete_key, lifetime: 'once', mode: 'flat', effect: 'clean' }, location.origin), r.json)
      await app.waitForSelector('text=Кому отправить?') // из списка чатов: сначала записал, потом «кому»
      await app.click('text=Позже')

      // друг по нику — ник проверяет сервер (второй аккаунт — как другой телефон)
      const friend = `fr_${Date.now().toString(36)}`
      await page.evaluate(async ({ base, friend }) => {
        const a = await (await fetch(`${base}/api/v2/accounts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()
        await fetch(`${base}/api/v2/me`, { method: 'PATCH', headers: { 'content-type': 'application/json', authorization: `Bearer ${a.token}` }, body: JSON.stringify({ nick: friend }) })
      }, { base: s.base, friend })
      await app.click('.tabs >> text=Друзья')
      await app.fill('input[placeholder="ник друга"]', 'nobody_here')
      await app.click('button:has-text("Добавить")')
      await app.waitForSelector('text=Такого ника нет')
      await app.fill('input[placeholder="ник друга"]', nick)
      await app.click('button:has-text("Добавить")')
      await app.waitForSelector('text=Это вы')
      await app.fill('input[placeholder="ник друга"]', friend)
      await app.click('button:has-text("Добавить")')
      await app.click(`text=@${friend}`)

      // в чате: текст (макет) и голо из студии — в ленте сразу «готовится…», потом готово с карточкой
      await app.fill('.compose input', 'привет')
      await app.press('.compose input', 'Enter')
      await app.waitForSelector('.msg.me >> text=привет')
      await app.click('.holo-btn')
      st = await studio()
      await st.evaluate((b) => window.parent.postMessage({ type: 'holo:sent', id: b.id, token: b.token, url: b.url, delete_key: b.delete_key, lifetime: 'once', mode: 'flat', effect: 'clean' }, location.origin), r.json)
      await app.waitForSelector('.msg.holo >> text=одноразовое')
      await app.waitForSelector('.msg.holo >> text=◉ Голограмма', { timeout: 60000 })
    } finally { await ctx.close() }
  }, 180000)

  it('каталог сообщает приложению, закрыты ли права и есть ли тестовые покупки', async () => {
    const c = await getJson(`${s.base}/api/v2/catalog`)
    expect(c.json.enforced).toBe(true)
    expect(c.json.test_purchases).toBe(true)
  })
})
