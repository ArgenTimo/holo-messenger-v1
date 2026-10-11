import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import type { Browser, BrowserContext, Page } from 'playwright-core'
import { startServer, postForm, waitStatus, type RunningServer } from '../helpers/server'
import { PRESETS } from '../../src/shared/effects'
import ru from '../../src/client/i18n/locales/ru.json'
import { launch, phoneContext, sleep } from './browser'

const form = (over: Record<string, string> = {}) => ({
  mode: 'flat', effect_id: 'hologram_classic', effect: JSON.stringify(PRESETS.hologram_classic), lifetime: 'days_7', height_m: '0.42', ...over,
})
const video = (f = 'long.webm') => ({ name: 'video', filename: f, type: 'video/webm', data: readFileSync(`fixtures/${f}`) })

describe('S2 viewer without AR', () => {
  let s: RunningServer
  let browser: Browser
  let token: string
  let named: string
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer()
    const r = await postForm(`${s.base}/api/v1/messages`, form(), video())
    const n = await postForm(`${s.base}/api/v1/messages`, form({ sender_name: 'José Ñ' }), video('short.webm'))
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready', 90000)
    await waitStatus(s.base, n.json.id, (j) => j.status === 'ready', 90000)
    token = r.json.token
    named = n.json.token
    browser = await launch()
  })
  afterAll(async () => { await browser?.close(); await s?.stop() })
  // the viewer plays and renders by itself: pages of finished tests must not keep running (software WebGL is heavy)
  const contexts: BrowserContext[] = []
  afterEach(async () => { await Promise.all(contexts.splice(0).map((c) => c.close())) })

  async function open(path = `/m/${token}`): Promise<{ page: Page; errors: string[] }> {
    const ctx = await phoneContext(browser)
    contexts.push(ctx)
    const page = await ctx.newPage()
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.goto(s.base + path)
    return { page, errors }
  }

  /** Open and watch: playback starts by itself from the "View" tap; the check starts from a known point — paused at 0 */
  async function openAndView() {
    const o = await open()
    await o.page.waitForFunction(() => document.body.dataset.state === 'splash')
    await o.page.click('#btn-view')
    await o.page.waitForFunction(() => (window as any).__holo.frames > 5 && document.body.dataset.state === 'playing')
    await o.page.evaluate(() => { const p = (window as any).__holo.player; p.pause(); p.seek(0) })
    await o.page.waitForFunction(() => document.body.dataset.state === 'paused')
    return o
  }
  /** Keyboard seek (arrows): ±5 s through the same handler a computer keyboard uses */
  const arrow = (page: Page, key: 'ArrowLeft' | 'ArrowRight') => page.evaluate((key) => { document.body.dispatchEvent(new KeyboardEvent('keydown', { code: key, bubbles: true })) }, key)

  const rmsAvg = (page: Page, ms = 600) => page.evaluate(async (ms) => {
    const a = (window as any).__holo.player.audio
    let sum = 0, n = 0
    const t0 = performance.now()
    while (performance.now() - t0 < ms) { sum += a.rms(); n++; await new Promise((r) => setTimeout(r, 30)) }
    return sum / n
  }, ms)

  /** Camera at distance d from the projector, at projector height — so the distance is exactly d. */
  const cameraAt = (page: Page, d: number, angle = 0) => page.evaluate(([d, angle]) => {
    const h = (window as any).__holo
    h.controls.enabled = false
    h.controls.minDistance = 0; h.controls.maxDistance = 100; h.controls.maxPolarAngle = Math.PI
    h.camera.position.set(Math.sin(angle) * d, 0.0, Math.cos(angle) * d)
    h.controls.target.set(0, 0, 0)
    h.camera.lookAt(0, 0, 0)
    h.controls.enabled = true
    h.controls.update()
  }, [d, angle]).then(() => framesPassed(page, 3))

  /** The audio listener moves with the camera per frame; software GL gives ~5 frames per second — wait for frames, not time */
  const framesPassed = (page: Page, n: number) => page.evaluate(async (n) => {
    const h = (window as any).__holo
    const f0 = h.frames
    while (h.frames < f0 + n) await new Promise((r) => setTimeout(r, 20))
    await new Promise((r) => setTimeout(r, 150)) // the panner's setTargetAtTime is 20 ms, with margin
  }, n)

  it('splash: what it is, how long, with sound; loaded — no status line; no AR here — "View the message"', async () => {
    const { page, errors } = await open()
    await page.waitForFunction(() => document.body.dataset.state === 'splash')
    expect(await page.isEnabled('#btn-view')).toBe(true)
    expect(await page.textContent('#btn-view')).toBe(ru['view.view'])
    expect(await page.textContent('#splash-what')).toBe(ru['view.what'])
    expect(await page.isVisible('#splash-chips')).toBe(true)
    expect(await page.isVisible('#splash-status'), 'a loaded message needs no status').toBe(false)
    expect(await page.isVisible('#ar-privacy'), 'no AR — no camera notice').toBe(false)
    await page.waitForFunction(() => !(document.getElementById('hero-img') as HTMLImageElement).hidden, null, { timeout: 15000 })
    expect(await page.isVisible('#screen-splash .eco'), 'the HOLO products menu is not on the recipient splash').toBe(false)
    expect(errors).toEqual([])
  })

  it('V1: "View" → it plays at once, from the beginning, with sound — no second tap', async () => {
    const { page, errors } = await open()
    await page.waitForFunction(() => document.body.dataset.state === 'splash')
    await page.click('#btn-view')
    await page.waitForFunction(() => document.body.dataset.state === 'playing', null, { timeout: 15000 })
    expect(await page.evaluate(() => (window as any).__holo.mode)).toBe('fallback')
    await cameraAt(page, 0.5)
    expect(await rmsAvg(page)).toBeGreaterThan(0.005)
    expect(await page.getAttribute('#btn-play', 'aria-label')).toBe(ru['panel.pause'])
    expect(errors).toEqual([])
  })

  it('V2: one compact panel; the rest behind "⋯"; the projector framed above the panel; mute', async () => {
    const { page } = await openAndView()
    for (const id of ['#btn-play', '#seek', '#btn-mute', '#btn-more', '#btn-reply', '#btn-exit']) expect(await page.isVisible(id), id).toBe(true)
    for (const id of ['#btn-rec', '#btn-camera', '#btn-fit']) expect(await page.isVisible(id), `${id} is behind ⋯`).toBe(false)
    const panelTop = await page.evaluate(() => document.getElementById('panel')!.getBoundingClientRect().top)
    expect(panelTop / 852, 'the panel takes the lower fifth at most').toBeGreaterThan(0.78)
    // the projector (the source of light) is projected above the panel
    const projY = await page.evaluate(() => {
      const h = (window as any).__holo
      const v = h.player.holo.projector.getWorldPosition(new h.camera.position.constructor()).project(h.camera)
      return (1 - v.y) / 2 * innerHeight
    })
    expect(projY, `projector at ${projY}px, panel at ${panelTop}px`).toBeLessThan(panelTop)
    await page.click('#btn-more')
    for (const id of ['#btn-rec', '#btn-camera', '#btn-fit']) expect(await page.isVisible(id), id).toBe(true)
    await page.click('#btn-more')
    expect(await page.isVisible('#btn-rec')).toBe(false)
    // sound off and on: the graph is silent, the video keeps playing
    await cameraAt(page, 0.5)
    await page.click('#btn-play')
    await page.waitForFunction(() => document.body.dataset.state === 'playing')
    await page.click('#btn-mute')
    expect(await page.getAttribute('#btn-mute', 'aria-pressed')).toBe('true')
    await sleep(300)
    expect(await page.evaluate(() => (window as any).__holo.player.audio.master.gain.value)).toBeLessThan(0.01)
    await page.click('#btn-mute')
    await sleep(400)
    expect(await page.evaluate(() => (window as any).__holo.player.audio.master.gain.value)).toBeGreaterThan(0.9)
  })

  it('start: video and sound play; C4: pause stops both picture and sound', async () => {
    const { page } = await openAndView()
    await cameraAt(page, 0.5)
    await page.click('#btn-play')
    await page.waitForFunction(() => document.body.dataset.state === 'playing')
    await sleep(800)
    expect(await page.evaluate(() => (window as any).__holo.player.video.currentTime)).toBeGreaterThan(0.3)
    expect(await rmsAvg(page)).toBeGreaterThan(0.005)
    await page.click('#btn-play')
    await page.waitForFunction(() => document.body.dataset.state === 'paused')
    const t1 = await page.evaluate(() => (window as any).__holo.player.video.currentTime)
    await sleep(600)
    expect(await page.evaluate(() => (window as any).__holo.player.video.currentTime)).toBe(t1)
    expect(await rmsAvg(page, 400)).toBeLessThan(0.001)
  })

  it('seek ±5 s (arrows) and slider; C5: 20 seeks — sound and picture from one element at one position', async () => {
    const { page } = await openAndView()
    await arrow(page, 'ArrowRight')
    await page.waitForFunction(() => Math.abs((window as any).__holo.player.video.currentTime - 5) < 0.06)
    await arrow(page, 'ArrowLeft')
    await page.waitForFunction(() => (window as any).__holo.player.video.currentTime < 0.06)
    await page.evaluate(() => { const el = document.getElementById('seek') as HTMLInputElement; el.value = '0.5'; el.dispatchEvent(new Event('input')) })
    const half = await page.evaluate(() => (window as any).__holo.player.video.currentTime / (window as any).__holo.player.duration)
    expect(Math.abs(half - 0.5)).toBeLessThan(0.02)

    // from the start: alternating +5/−5 keeps the position within 0–6 s and never reaches the end
    await page.evaluate(() => (window as any).__holo.player.seek(0))
    await page.click('#btn-play')
    // clicks happen inside the page through the same button handlers: Playwright clicks in software GL
    // take a second or more, the clip would play to the end — the test would measure headless speed, not sync
    await page.evaluate(async () => {
      for (let i = 0; i < 20; i++) {
        document.body.dispatchEvent(new KeyboardEvent('keydown', { code: i % 2 ? 'ArrowLeft' : 'ArrowRight', bubbles: true }))
        await new Promise((r) => setTimeout(r, 60))
      }
    })
    await sleep(700)
    const r = await page.evaluate(() => {
      const p = (window as any).__holo.player
      return { sameElement: p.audio.source.mediaElement === p.video, playing: !p.video.paused, t: p.video.currentTime }
    })
    expect(r.sameElement).toBe(true)
    expect(r, JSON.stringify(r)).toMatchObject({ playing: true })
    await cameraAt(page, 0.5)
    expect(await rmsAvg(page, 400)).toBeGreaterThan(0.005)
  })

  it('C3: at 3 m noticeably quieter than at 0.5 m', async () => {
    const { page } = await openAndView()
    await page.click('#btn-play')
    await cameraAt(page, 0.5)
    await sleep(300)
    const near = await rmsAvg(page)
    await cameraAt(page, 3)
    await sleep(300)
    const far = await rmsAvg(page)
    // inverse, ref 0.5, rolloff 1.4: 0.5 / (0.5 + 1.4·2.5) = 0.125
    expect(near).toBeGreaterThan(0.005)
    expect(far / near).toBeLessThan(0.3)
  })

  it('C1: the hologram does not turn to follow the viewer walking around', async () => {
    const { page } = await openAndView()
    const quat = () => page.evaluate(() => {
      const h = (window as any).__holo
      const m = h.player.holo.message
      const q = m.getWorldQuaternion(new m.quaternion.constructor())
      return [q.x, q.y, q.z, q.w]
    })
    const before = await quat()
    for (const a of [Math.PI / 2, Math.PI, -Math.PI / 2, Math.PI * 0.8]) {
      await cameraAt(page, 1.2, a)
      await sleep(150)
      const q = await quat()
      for (let i = 0; i < 4; i++) expect(q[i]).toBeCloseTo(before[i], 6)
    }
    expect(before).toEqual([0, 0, 0, 1])
  })

  it('end of message → a sheet with the reply, the panel steps aside; A6: the button leads to recording', async () => {
    const { page } = await openAndView()
    await page.evaluate(() => { const p = (window as any).__holo.player; p.seek(p.duration - 0.6); void p.play() })
    await page.waitForSelector('#end-card:not([hidden])', { timeout: 10000 })
    expect(await page.isVisible('#btn-reply-end')).toBe(true)
    expect(await page.isVisible('#panel'), 'one reply button, not two').toBe(false)
    // a tap on the hologram brings the panel back; "watch again" starts over
    await page.click('#btn-replay')
    await page.waitForFunction(() => document.body.dataset.state === 'playing')
    expect(await page.isVisible('#panel')).toBe(true)
    await page.evaluate(() => { const p = (window as any).__holo.player; p.seek(p.duration - 0.4); void p.play() })
    await page.waitForSelector('#end-card:not([hidden])', { timeout: 10000 })
    await page.click('#btn-reply-end')
    await page.waitForSelector('#btn-record', { state: 'visible', timeout: 10000 })
    expect(new URL(page.url()).pathname).toBe('/')
  })

  it('"⋯" pauses the message (the end sheet does not replace the menu); closing it continues — then the end sheet', async () => {
    const { page } = await openAndView()
    // a headless tap takes 1–3 s (actionability checks while the scene renders): a direct click keeps the timing exact
    const more = () => page.evaluate(() => document.getElementById('btn-more')!.click())
    await page.evaluate(() => { const p = (window as any).__holo.player; p.seek(p.duration - 1.2); void p.play() })
    await page.waitForFunction(() => document.body.dataset.state === 'playing')
    await more()
    expect(await page.isVisible('#btn-camera')).toBe(true)
    expect(await page.evaluate(() => (window as any).__holo.player.video.paused), 'the menu pauses').toBe(true)
    // longer than what was left of the clip: nothing ends, the menu stays, no end sheet over it
    await sleep(2000)
    expect(await page.isVisible('#btn-camera'), 'the menu is still open').toBe(true)
    expect(await page.isVisible('#end-card')).toBe(false)
    // closing the menu continues where it was — and the message ends normally
    await more()
    expect(await page.evaluate(() => (window as any).__holo.player.video.paused), 'playback continues').toBe(false)
    expect(await page.isVisible('#btn-camera')).toBe(false)
    await page.waitForSelector('#end-card:not([hidden])', { timeout: 10000 })
  })

  it('"⋯": icons, not emoji; "Show in your room"; play button named "Play" for a screen reader', async () => {
    const { page } = await openAndView()
    await page.click('#btn-more')
    expect(await page.textContent('#btn-camera-label')).toBe(ru['panel.room'])
    const icons = await page.$$eval('#more-sheet .ico', (els) => els.map((e) => ({ text: e.textContent!.trim(), svg: !!e.querySelector('svg') })))
    for (const i of icons) expect(i, 'an SVG icon, no glyph').toEqual({ text: '', svg: true })
    // paused (the menu) — the play button offers to play, with the dictionary name
    expect(await page.getAttribute('#btn-play', 'aria-label')).toBe(ru['panel.play'])
    // while watching, the reply is secondary: not the accent-filled main button
    expect(await page.evaluate(() => document.getElementById('btn-reply')!.classList.contains('primary'))).toBe(false)
  })

  it('the poster on the splash is a button: tapping its ▶ starts the message', async () => {
    const { page } = await open()
    await page.waitForFunction(() => document.body.dataset.state === 'splash')
    expect(await page.evaluate(() => document.getElementById('hero')!.tagName)).toBe('BUTTON')
    expect(await page.getAttribute('#hero', 'aria-label')).toBe(ru['view.view'])
    await page.click('#hero')
    await page.waitForFunction(() => document.body.dataset.state === 'playing', null, { timeout: 30000 })
    expect(await page.isVisible('#screen-splash')).toBe(false)
  })

  it('A4: version 99 in the manifest — "message from a future version", no crash', async () => {
    const ctx = await phoneContext(browser)
    contexts.push(ctx)
    const page = await ctx.newPage()
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.route('**/manifest.json', async (route) => {
      const res = await route.fetch()
      const m = await res.json()
      m.version = 99
      await route.fulfill({ response: res, json: m })
    })
    await page.goto(`${s.base}/m/${token}`)
    await page.waitForFunction(() => document.body.dataset.state === 'error')
    expect(await page.textContent('#splash-status')).toBe(ru['view.future'])
    expect(await page.isVisible('#splash-reply')).toBe(true)
    expect(errors).toEqual([])
  })

  it('V5: a named sender — the reply knows whom it is for (?to=), the sheet says who will see it', async () => {
    const { page } = await open(`/m/${named}`)
    await page.waitForFunction(() => document.body.dataset.state === 'splash')
    expect(await page.textContent('#splash-title')).toBe(ru['view.from'].replace('{name}', 'José Ñ'))
    for (const id of ['#btn-reply', '#btn-reply-end', '#splash-reply']) expect(await page.getAttribute(id, 'href'), id).toBe('/?reply=1&to=Jos%C3%A9%20%C3%91')
    expect(await page.textContent('#end-who')).toBe(ru['view.replyWho'].replace('{name}', 'José Ñ'))
    expect(await page.textContent('#from-name')).toBe('José Ñ')
  })

  it('V5: exit and "View" again — from the beginning, playing', async () => {
    const { page } = await openAndView()
    await page.evaluate(() => { const p = (window as any).__holo.player; p.seek(3) })
    await page.click('#btn-exit')
    await page.waitForFunction(() => document.body.dataset.state === 'splash')
    await page.click('#btn-view')
    await page.waitForFunction(() => document.body.dataset.state === 'playing')
    expect(await page.evaluate(() => (window as any).__holo.player.video.currentTime)).toBeLessThan(2)
  })

  it('inside the app (?app=1): no splash, straight into watching; no web chrome', async () => {
    const ctx = await phoneContext(browser)
    contexts.push(ctx)
    const page = await ctx.newPage()
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    // the app shell: a page of the same site with the viewer in a frame and the account token in storage (src/client/net.ts).
    // The host is a script-free page of the site (the 404): replacing the studio's body would break the studio's own timers
    await page.goto(`${s.base}/m/doesnotexist1`)
    const acc = await page.evaluate(async () => (await (await fetch('/api/v2/accounts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()).token)
    await page.evaluate(([t, url]) => {
      localStorage.setItem('holo.app.a.token', JSON.stringify(t))
      document.body.innerHTML = `<iframe id="v" src="${url}" style="width:393px;height:852px;border:0" allow="autoplay"></iframe>`
    }, [acc, `/m/${token}?app=1&profile=a`])
    const frame = await (await page.waitForSelector('#v')).contentFrame()
    // the frame starts as about:blank: wait for the viewer's own document, then for playback (or the big ▶)
    await frame!.waitForFunction(() => { const big = document.getElementById('big-play'); return !!big && (document.body.dataset.state === 'playing' || !big.hidden) }, null, { timeout: 20000 })
    expect(await frame!.isVisible('#screen-splash')).toBe(false)
    for (const id of ['#prefs', '#btn-reply', '#btn-exit']) expect(await frame!.isVisible(id), id).toBe(false)
    expect(await frame!.isVisible('#btn-play')).toBe(true)
    expect(errors, JSON.stringify(errors)).toEqual([])
    await ctx.close()
  })

  it('not found: in the language and theme the person chose on the site, with "ask the sender"', async () => {
    const { page } = await open('/')
    await page.evaluate(() => { localStorage.setItem('holo.lang', 'de'); localStorage.setItem('holo.theme', 'light') })
    await page.goto(`${s.base}/m/doesnotexist1`)
    const de = JSON.parse(readFileSync('src/client/i18n/locales/de.json', 'utf8'))
    expect(await page.textContent('#nf-title')).toBe(de['view.notFoundTitle'])
    expect(await page.textContent('#nf-ask')).toBe(de['view.askAgain'])
    // the body says why — it does not repeat the heading
    expect(await page.textContent('#nf-text')).toBe(de['view.notFoundWhy'])
    expect(await page.evaluate(() => [document.documentElement.lang, document.documentElement.dataset.theme])).toEqual(['de', 'light'])
  })

  it('link opened before ready — waiting screen, then the message', async () => {
    const r = await postForm(`${s.base}/api/v1/messages`, form(), video('short.webm'))
    const { page } = await open(`/m/${r.json.token}`)
    await page.waitForFunction(() => document.body.dataset.state === 'waiting', null, { timeout: 15000 }) // the page with 23 dictionaries is heavier; under load 5 s was not enough
    expect(await page.textContent('#splash-status')).toContain(ru['view.preparing'].split('{p}')[0])
    await page.waitForFunction(() => document.body.dataset.state === 'splash', null, { timeout: 60000 })
  })
})
