import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { startServer, postForm, get, waitStatus, type RunningServer } from './helpers/server'
import { PRESETS } from '../src/shared/effects'

// Virality (2026-10-09): a link in Telegram/WhatsApp/iMessage is not a bare address but a card:
// the person's silhouette in the effect colour + "You received a hologram" in the sender's language.
// The messenger preview does not use up once and shows no faces; once gets a generic card without a silhouette.
const be = JSON.parse(readFileSync('src/client/i18n/locales/be.json', 'utf8'))

describe('link card (Open Graph)', () => {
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

  it('page: og:title/description in the sender language, the image as an absolute URL, large card', async () => {
    s = await startServer({ HOLO_PUBLIC_BASE_URL: 'https://holo.example' })
    const m = await send('days_7', { lang: 'be' })
    const html = (await get(`${s.base}/m/${m.token}`)).body.toString()
    expect(meta(html, 'og:title')).toBe(be['meta.viewerTitle'])
    expect(meta(html, 'og:description')).toBe(be['og.description'])
    expect(meta(html, 'og:image')).toBe(`https://holo.example/api/v1/bundles/${m.token}/card.png`)
    expect(meta(html, 'og:image:width')).toBe('1200')
    expect(meta(html, 'twitter:card')).toBe('summary_large_image')
    expect(html).toContain(`>${be['meta.viewerTitle']}</title>`)
    expect(html, 'the page translates the title into the recipient language itself').toContain('data-i18n-title="meta.viewerTitle"')
    expect(html).toMatch(/<html lang="be"/)
  })

  it('image: PNG 1200×630, silhouette in the effect colour; no view is counted', async () => {
    s = await startServer()
    const m = await send('days_7')
    const img = await get(`${s.base}/api/v1/bundles/${m.token}/card.png`)
    expect(img.status).toBe(200)
    expect(img.headers['content-type']).toBe('image/png')
    const png = PNG.sync.read(img.body)
    expect([png.width, png.height]).toEqual([1200, 630])
    // in the middle is the silhouette (a circle with the segmentation stub) in "Demon" colours: more red than blue
    const px = (x: number, y: number) => { const i = (y * png.width + x) * 4; return [png.data[i], png.data[i + 1], png.data[i + 2]] }
    const [r, , b] = px(600, 300)
    expect(r).toBeGreaterThan(120)
    expect(r).toBeGreaterThan(b * 2)
    const [r0, g0, b0] = px(40, 40)
    expect(r0 + g0 + b0, 'dark background').toBeLessThan(60)
    expect(views(m.id)).toBe(0)
  })

  it('card: a round ▶ to the right of the figure, the duration and the sender name under it (it reads as a video)', async () => {
    s = await startServer()
    const plain = await send('days_7')
    const named = await send('days_7', { sender_name: 'Anna' })
    const read = async (t: string) => PNG.sync.read((await get(`${s.base}/api/v1/bundles/${t}/card.png`)).body)
    const lum = (png: PNG, x0: number, y0: number, w: number, h: number) => {
      let sum = 0
      for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) { const i = (y * png.width + x) * 4; sum += (png.data[i] + png.data[i + 1] + png.data[i + 2]) / 3 }
      return sum / (w * h)
    }
    const a = await read(plain.token), b = await read(named.token)
    // the ▶ triangle (white) inside the badge at (860, 262)
    expect(lum(a, 850, 252, 16, 20), 'play triangle').toBeGreaterThan(150)
    // the duration under the badge: white text on the dark background
    expect(lum(a, 820, 345, 80, 40), 'duration').toBeGreaterThan(25)
    // the name below it — only on the named card
    expect(lum(b, 820, 400, 80, 36), 'name').toBeGreaterThan(lum(a, 820, 400, 80, 36) + 15)
  })

  it('once: a generic card without a silhouette; neither the page nor the image uses up the view', async () => {
    s = await startServer()
    const m = await send('once')
    const html = (await get(`${s.base}/m/${m.token}`)).body.toString()
    expect(meta(html, 'og:image')).toMatch(/\/card\.png$/)
    const png = PNG.sync.read((await get(`${s.base}/api/v1/bundles/${m.token}/card.png`)).body)
    const [r, g, b] = (() => { const i = (300 * png.width + 600) * 4; return [png.data[i], png.data[i + 1], png.data[i + 2]] })()
    expect(r, 'not the red "Demon" silhouette').toBeLessThan(b + 40)
    expect(r + g + b).toBeGreaterThan(0)
    expect(views(m.id)).toBe(0)
  })

  it('expired — 404 for the image too', async () => {
    s = await startServer()
    const m = await send('days_7')
    const f = join(s.storage, 'messages', `${m.id}.json`)
    const r = JSON.parse(readFileSync(f, 'utf8')); r.created_at = new Date(Date.now() - 8 * 86400_000).toISOString(); writeFileSync(f, JSON.stringify(r))
    expect((await get(`${s.base}/api/v1/bundles/${m.token}/card.png`)).status).toBe(404)
  })

  it('the sender language is validated: garbage is rejected', async () => {
    s = await startServer()
    const r = await postForm(`${s.base}/api/v1/messages`, { mode: 'flat', effect_id: 'demon', effect: JSON.stringify(PRESETS.demon), lifetime: 'days_7', lang: '__proto__' },
      { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
    expect(r.status).toBe(422)
  })

  // Personalisation: "a hologram from Anna" gets opened more than an impersonal "You received a hologram"
  it('the sender name is on the card; cleaned and escaped; without a name — as before', async () => {
    s = await startServer()
    const named = await send('days_7', { lang: 'pl', sender_name: '  <b>Ania</b>\u0007 "x"  ' })
    const pl = JSON.parse(readFileSync('src/client/i18n/locales/pl.json', 'utf8'))
    const html = (await get(`${s.base}/m/${named.token}`)).body.toString()
    const title = meta(html, 'og:title')!
    expect(title).toBe(pl['view.from'].replace('{name}', '&#60;b&#62;Ania&#60;/b&#62; &#34;x&#34;'))
    expect(html).not.toContain('<b>Ania')
    const rec = JSON.parse(readFileSync(join(s.storage, 'messages', `${named.id}.json`), 'utf8'))
    expect(rec.sender_name).toBe('<b>Ania</b> "x"') // control characters and surrounding spaces removed
    const long = await postForm(`${s.base}/api/v1/messages`, { mode: 'flat', effect_id: 'demon', effect: JSON.stringify(PRESETS.demon), lifetime: 'days_7', sender_name: 'x'.repeat(41) },
      { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
    expect(long.status).toBe(422)
    const plain = await send('days_7', { lang: 'pl' })
    expect(meta((await get(`${s.base}/m/${plain.token}`)).body.toString(), 'og:title')).toBe(pl['meta.viewerTitle'])
  })

  // String.replace with a replacement string interprets $' $` $& — the name "$'" inserted the rest of the page with quotes into the attribute
  it('a name with $ replacement patterns does not break the page', async () => {
    s = await startServer()
    for (const name of ["$'", '$`', '$&x', '$$']) {
      const m = await send('days_7', { lang: 'en', sender_name: name })
      const html = (await get(`${s.base}/m/${m.token}`)).body.toString()
      const en = JSON.parse(readFileSync('src/client/i18n/locales/en.json', 'utf8'))
      const decoded = meta(html, 'og:title')!.replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c)))
      expect(decoded, name).toBe(en['view.from'].replace('{name}', () => name))
      expect((html.match(/<script type="module">/g) ?? []).length, `${name}: exactly one main script`).toBe(1)
      expect((html.match(/<\/html>/g) ?? []).length, `${name}: exactly one document`).toBe(1)
    }
  }, 120000)
})
