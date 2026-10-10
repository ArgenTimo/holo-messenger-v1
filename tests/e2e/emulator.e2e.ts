import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import type { Browser, Frame, Page } from 'playwright-core'
import { startServer, getJson, type RunningServer } from '../helpers/server'
import { upload } from '../helpers/api'
import { PRESETS } from '../../src/shared/effects'
import { launch, phoneContext } from './browser'

// Эмулятор мобильного приложения (docs/mobile/08): два «телефона» /emu.html → /app.html?profile=a|b, у каждого свой
// аккаунт; всё на настоящем API — ник, права и магазин, друзья, беседа, текст, видеокружок, голо с once.
describe('эмулятор приложения', () => {
  let browser: Browser
  let s: RunningServer
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    browser = await launch()
    s = await startServer({ HOLO_MONETIZATION: 'on', HOLO_STORE_VERIFIER: 'fake' })
  }, 120000)
  afterAll(async () => { await s?.stop(); await browser?.close() })

  const frameOf = async (page: Page, part: string): Promise<Frame> => {
    for (let i = 0; i < 150; i++) {
      const f = page.frames().find((x) => x.url().includes(part))
      if (f && await f.evaluate(() => document.readyState === 'complete').catch(() => false)) return f
      await page.waitForTimeout(100)
    }
    throw new Error(`нет кадра ${part}`)
  }
  const styleHas = (f: Frame, sel: string) => f.evaluate((x) => [...document.querySelectorAll('style')].some((st) => st.textContent!.includes(x)), sel)

  it('два телефона: ник, магазин и замки, друзья, беседа с текстом, кружком и одноразовой голограммой', async () => {
    const ctx = await phoneContext(browser, { viewport: { width: 1400, height: 950 }, isMobile: false, hasTouch: false, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    try {
      await page.goto(`${s.base}/emu.html?phones=2`)
      await page.waitForSelector('#status .on') // права закрыты, тестовые чеки
      const A = await frameOf(page, 'profile=a'), B = await frameOf(page, 'profile=b')
      const stamp = Date.now().toString(36).slice(-5)
      const [na, nb] = [`ann_${stamp}`, `bob_${stamp}`]
      for (const [f, n] of [[A, na], [B, nb]] as const) {
        await f.waitForSelector('text=Ваш ник')
        await f.fill('input', n)
        await f.click('text=Готово')
        await f.waitForSelector('.tabs')
      }
      const tokenA = await A.evaluate(() => JSON.parse(localStorage.getItem('holo.app.a.token')!))
      const tokenB = await B.evaluate(() => JSON.parse(localStorage.getItem('holo.app.b.token')!))
      expect(tokenA).not.toBe(tokenB)

      // студия в приложении A: платное под замком; тестовая покупка «Огня» снимает замок только с него
      await A.click('.fab')
      let st = await frameOf(page, '/?app=1&profile=a')
      await st.waitForFunction(() => [...document.querySelectorAll('style')].some((x) => x.textContent!.includes('[data-effect="demon"]::after')))
      await A.click('#sheet-close')
      await A.click('.tabs >> text=Профиль')
      await A.click('button:has-text("Магазин")')
      const fire = A.locator('.card', { hasText: 'Пакет «Огонь»' })
      await fire.locator('button:has-text("Купить")').click()
      await fire.locator('text=есть').waitFor()
      await A.click('button[aria-label="Назад"]')
      await A.click('.tabs >> text=Чаты')
      await A.click('.fab')
      st = await frameOf(page, '/?app=1&profile=a')
      await st.waitForFunction(() => [...document.querySelectorAll('style')].some((x) => x.textContent!.includes('[data-effect="ice"]::after')))
      expect(await styleHas(st, '[data-effect="demon"]::after')).toBe(false)
      await A.click('#sheet-close')

      // друзья: A → заявка; у B — событие и входящая; B принимает
      await A.click('.tabs >> text=Друзья')
      await A.fill('input[placeholder="ник друга"]', 'nobody_here')
      await A.click('button:has-text("Добавить")')
      await A.waitForSelector('text=Такого ника нет')
      await A.fill('input[placeholder="ник друга"]', nb)
      await A.click('button:has-text("Добавить")')
      await A.waitForSelector('text=Ждут ответа')
      await B.waitForSelector(`#toast >> text=@${na} хочет дружить`)
      await B.click('.tabs >> text=Друзья')
      await B.click('button:has-text("Принять")')
      await B.waitForSelector(`.item:has-text("@${na}") >> text=написать`)

      // беседа: A пишет — у B приходит событием, без перезагрузки
      await A.click('.tabs >> text=Друзья')
      await A.click(`.item:has-text("@${nb}")`)
      await A.fill('.compose input', 'привет')
      await A.press('.compose input', 'Enter')
      await A.waitForSelector('.msg.me >> text=привет')
      await B.waitForSelector(`#toast >> text=${na}: привет`)
      await B.click('#toast button:has-text("Открыть")')
      await B.waitForSelector('.msg >> text=привет')
      await B.fill('.compose input', 'и тебе')
      await B.press('.compose input', 'Enter')
      await A.waitForSelector('.msg:not(.me) >> text=и тебе')

      // видеокружок: запись настоящая (фейковая камера), загрузка на сервер, у B — видео из медиа беседы
      await A.click('button[aria-label="Видеосообщение"]')
      await page.waitForTimeout(1500)
      await A.click('button[aria-label="Видеосообщение"]')
      await A.waitForSelector('.msg.me video.note')
      await B.waitForFunction(() => [...document.querySelectorAll<HTMLVideoElement>('.msg video.note')].some((v) => v.src.startsWith('blob:')), null, { timeout: 30000 })

      // голо из студии A в беседу: сообщение настоящее (от аккаунта A), событие «отправлено» — как его шлёт студия
      const h = await upload(`${s.base}/api/v1/messages`, { mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'once' },
        { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') }, tokenA)
      expect(h.status).toBe(202)
      await A.click('.holo-btn')
      st = await frameOf(page, '/?app=1&profile=a')
      await st.evaluate((b) => window.parent.postMessage({ type: 'holo:sent', id: b.id, token: b.token, url: b.url, delete_key: b.delete_key, lifetime: 'once', mode: 'flat', effect: 'clean' }, location.origin), h.json)
      await A.waitForSelector('.msg.holo >> text=одноразовое')
      await B.waitForSelector('.msg.holo >> text=смотрите один раз')
      await B.waitForSelector('.msg.holo >> text=◉ Голограмма', { timeout: 60000 })
      // B смотрит со своим аккаунтом; по ссылке без аккаунта одноразовое беседы не открыть
      await B.click('.msg.holo')
      await frameOf(page, `/m/${h.json.token}?app=1&profile=b`)
      expect((await getJson(`${s.base}/api/v1/bundles/${h.json.token}/manifest.json`)).json.code).toBe('members_only')
    } finally { await ctx.close() }
  }, 240000)

  it('перенос на новый телефон по коду и удаление аккаунта', async () => {
    const ctx = await phoneContext(browser, { viewport: { width: 1400, height: 950 }, isMobile: false, hasTouch: false, deviceScaleFactor: 1 })
    const page = await ctx.newPage()
    try {
      await page.goto(`${s.base}/emu.html?phones=2`)
      const A = await frameOf(page, 'profile=a'), B = await frameOf(page, 'profile=b')
      const n = `mov_${Date.now().toString(36).slice(-5)}`
      await A.waitForSelector('text=Ваш ник')
      await A.fill('input', n)
      await A.click('text=Готово')
      await A.click('.tabs >> text=Профиль')
      await A.click('button:has-text("Перенести на другой телефон")')
      const code = (await A.textContent('.transfer-code'))!.trim()
      expect(code).toMatch(/^[a-z0-9]{10}$/)
      // B — «новый телефон»: на первом экране вводит код и оказывается в том же аккаунте
      await B.waitForSelector('text=Уже есть аккаунт?')
      await B.fill('input[placeholder="код со старого телефона"]', code)
      await B.click('button:has-text("Войти")')
      await B.click('.tabs >> text=Профиль')
      await B.waitForSelector(`h3:has-text("@${n}")`)
      // B удаляет аккаунт: второе нажатие подтверждает; потом ник свободен
      const del = B.locator('button:has-text("Удалить аккаунт")')
      await del.click()
      await del.click()
      await B.waitForSelector('text=Ваш ник')
      expect((await getJson(`${s.base}/api/v2/users/${n}`)).status).toBe(404)
    } finally { await ctx.close() }
  }, 120000)

  it('каталог сообщает приложению, закрыты ли права и есть ли тестовые покупки', async () => {
    const c = await getJson(`${s.base}/api/v2/catalog`)
    expect(c.json.enforced).toBe(true)
    expect(c.json.test_purchases).toBe(true)
  })
})
