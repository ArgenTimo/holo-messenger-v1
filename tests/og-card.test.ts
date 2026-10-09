import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { startServer, postForm, get, waitStatus, type RunningServer } from './helpers/server'
import { PRESETS } from '../src/shared/effects'

// Вирусность (2026-10-09): ссылка в Telegram/WhatsApp/iMessage — не голый адрес, а карточка:
// силуэт человека в цвете эффекта + «Вы получили голограмму» на языке отправителя.
// Предпросмотр мессенджера не тратит once и не показывает лица; once — общая карточка без силуэта.
const be = JSON.parse(readFileSync('src/client/i18n/locales/be.json', 'utf8'))

describe('карточка ссылки (Open Graph)', () => {
  let s: RunningServer
  afterEach(async () => { await s?.stop() })
  const send = async (lifetime: string, extra: Record<string, string> = {}) => {
    const r = await postForm(`${s.base}/api/v1/messages`, { mode: 'flat', effect_id: 'demon', effect: JSON.stringify(PRESETS.demon), lifetime, ...extra },
      { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready')
    return r.json as { id: string; token: string }
  }
  const meta = (html: string, prop: string) => html.match(new RegExp(`<meta (?:property|name)="${prop}" content="([^"]*)"`))?.[1]
  const views = (id: string) => JSON.parse(readFileSync(join(s.storage, 'messages', `${id}.json`), 'utf8')).views

  it('страница: og:title/description на языке отправителя, картинка — абсолютной ссылкой, large card', async () => {
    s = await startServer({ HOLO_PUBLIC_BASE_URL: 'https://holo.example' })
    const m = await send('days_7', { lang: 'be' })
    const html = (await get(`${s.base}/m/${m.token}`)).body.toString()
    expect(meta(html, 'og:title')).toBe(be['meta.viewerTitle'])
    expect(meta(html, 'og:description')).toBe(be['og.description'])
    expect(meta(html, 'og:image')).toBe(`https://holo.example/api/v1/bundles/${m.token}/card.png`)
    expect(meta(html, 'og:image:width')).toBe('1200')
    expect(meta(html, 'twitter:card')).toBe('summary_large_image')
    expect(html).toContain(`>${be['meta.viewerTitle']}</title>`)
    expect(html, 'страница сама переведёт заголовок на язык получателя').toContain('data-i18n-title="meta.viewerTitle"')
    expect(html).toMatch(/<html lang="be"/)
  })

  it('картинка: PNG 1200×630, силуэт в цвете эффекта; просмотр не засчитывается', async () => {
    s = await startServer()
    const m = await send('days_7')
    const img = await get(`${s.base}/api/v1/bundles/${m.token}/card.png`)
    expect(img.status).toBe(200)
    expect(img.headers['content-type']).toBe('image/png')
    const png = PNG.sync.read(img.body)
    expect([png.width, png.height]).toEqual([1200, 630])
    // в середине — силуэт (у заглушки сегментации — круг) в цвете «Демона»: красного больше, чем синего
    const px = (x: number, y: number) => { const i = (y * png.width + x) * 4; return [png.data[i], png.data[i + 1], png.data[i + 2]] }
    const [r, , b] = px(600, 300)
    expect(r).toBeGreaterThan(120)
    expect(r).toBeGreaterThan(b * 2)
    const [r0, g0, b0] = px(40, 40)
    expect(r0 + g0 + b0, 'фон тёмный').toBeLessThan(60)
    expect(views(m.id)).toBe(0)
  })

  it('once: карточка общая — без силуэта; ни страница, ни картинка не тратят просмотр', async () => {
    s = await startServer()
    const m = await send('once')
    const html = (await get(`${s.base}/m/${m.token}`)).body.toString()
    expect(meta(html, 'og:image')).toMatch(/\/card\.png$/)
    const png = PNG.sync.read((await get(`${s.base}/api/v1/bundles/${m.token}/card.png`)).body)
    const [r, g, b] = (() => { const i = (300 * png.width + 600) * 4; return [png.data[i], png.data[i + 1], png.data[i + 2]] })()
    expect(r, 'не красный силуэт «Демона»').toBeLessThan(b + 40)
    expect(r + g + b).toBeGreaterThan(0)
    expect(views(m.id)).toBe(0)
  })

  it('истёкшее — 404 и у картинки', async () => {
    s = await startServer()
    const m = await send('days_7')
    const f = join(s.storage, 'messages', `${m.id}.json`)
    const r = JSON.parse(readFileSync(f, 'utf8')); r.created_at = new Date(Date.now() - 8 * 86400_000).toISOString(); writeFileSync(f, JSON.stringify(r))
    expect((await get(`${s.base}/api/v1/bundles/${m.token}/card.png`)).status).toBe(404)
  })

  it('язык отправителя проверяется: мусор — не принимается', async () => {
    s = await startServer()
    const r = await postForm(`${s.base}/api/v1/messages`, { mode: 'flat', effect_id: 'demon', effect: JSON.stringify(PRESETS.demon), lifetime: 'days_7', lang: '__proto__' },
      { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
    expect(r.status).toBe(422)
  })

  // Персонализация: «Голограмма от Анны» открывают охотнее, чем безличное «Вы получили голограмму»
  it('имя отправителя — в карточке; чистится и экранируется; без имени — как раньше', async () => {
    s = await startServer()
    const named = await send('days_7', { lang: 'pl', sender_name: '  <b>Ania</b>\u0007 "x"  ' })
    const pl = JSON.parse(readFileSync('src/client/i18n/locales/pl.json', 'utf8'))
    const html = (await get(`${s.base}/m/${named.token}`)).body.toString()
    const title = meta(html, 'og:title')!
    expect(title).toBe(pl['view.from'].replace('{name}', '&#60;b&#62;Ania&#60;/b&#62; &#34;x&#34;'))
    expect(html).not.toContain('<b>Ania')
    const rec = JSON.parse(readFileSync(join(s.storage, 'messages', `${named.id}.json`), 'utf8'))
    expect(rec.sender_name).toBe('<b>Ania</b> "x"') // управляющие символы и пробелы по краям — прочь
    const long = await postForm(`${s.base}/api/v1/messages`, { mode: 'flat', effect_id: 'demon', effect: JSON.stringify(PRESETS.demon), lifetime: 'days_7', sender_name: 'x'.repeat(41) },
      { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
    expect(long.status).toBe(422)
    const plain = await send('days_7', { lang: 'pl' })
    expect(meta((await get(`${s.base}/m/${plain.token}`)).body.toString(), 'og:title')).toBe(pl['meta.viewerTitle'])
  })

  // String.replace со строкой-заменой толкует $' $` $& — имя «$'» вставляло в атрибут остаток страницы с кавычками
  it('имя с $-шаблонами замены не ломает страницу', async () => {
    s = await startServer()
    for (const name of ["$'", '$`', '$&x', '$$']) {
      const m = await send('days_7', { lang: 'en', sender_name: name })
      const html = (await get(`${s.base}/m/${m.token}`)).body.toString()
      const en = JSON.parse(readFileSync('src/client/i18n/locales/en.json', 'utf8'))
      const decoded = meta(html, 'og:title')!.replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c)))
      expect(decoded, name).toBe(en['view.from'].replace('{name}', () => name))
      expect((html.match(/<script type="module">/g) ?? []).length, `${name}: основной скрипт один`).toBe(1)
      expect((html.match(/<\/html>/g) ?? []).length, `${name}: документ один`).toBe(1)
    }
  }, 120000)
})
