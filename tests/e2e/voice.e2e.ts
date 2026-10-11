import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execSync } from 'node:child_process'
import type { Browser, Page } from 'playwright-core'
import { startServer, type RunningServer } from '../helpers/server'
import { launch, phoneContext } from './browser'

// Voice through the effect chain in an OfflineAudioContext: a test tone shows what the effect did.
async function analyse(page: Page, effect: string, amount = 0.8, hz = 220, opts: { pitch?: number; space?: number } = {}) {
  return page.evaluate(async ([effect, amount, hz, opts]) => {
    const fx = (window as any).__holo.voiceFx
    const sr = 48000, secs = 1.5
    const ctx = new OfflineAudioContext(1, sr * secs, sr)
    const osc = ctx.createOscillator(); osc.frequency.value = hz as number
    const chain = fx.createVoiceFx(ctx, effect, amount, opts)
    osc.connect(chain.input); chain.output.connect(ctx.destination); osc.start(); osc.stop(1.0)
    const all = (await ctx.startRendering()).getChannelData(0)
    const buf = all.slice(sr * 0.5, sr * 1.0) // skip the chain warm-up, while the tone plays
    let tail = 0; for (let i = Math.floor(sr * 1.15); i < all.length; i++) tail += all[i] * all[i] // the "tail" after the tone
    const power = (f: number) => { let re = 0, im = 0; for (let i = 0; i < buf.length; i++) { const a = 2 * Math.PI * f * i / sr; re += buf[i] * Math.cos(a); im += buf[i] * Math.sin(a) } return (re * re + im * im) / buf.length }
    let best = 0, bestF = 0
    for (let f = 60; f <= 600; f += 2) { const p = power(f); if (p > best) { best = p; bestF = f } }
    let rms = 0; for (const v of buf) rms += v * v
    return { peak: bestF, at: power(hz as number), side: power((hz as number) + 50) + power(Math.abs((hz as number) - 50)), rms: Math.sqrt(rms / buf.length), tail }
  }, [effect, amount, hz, opts] as const)
}

describe('voice resynthesis', () => {
  let s: RunningServer
  let browser: Browser
  let page: Page
  beforeAll(async () => {
    if (!process.env.SKIP_BUILD) execSync('npm run build', { stdio: 'ignore' })
    s = await startServer()
    browser = await launch()
    page = await (await phoneContext(browser)).newPage()
    await page.goto(s.base + '/')
    await page.waitForFunction(() => (window as any).__holo?.voiceFx)
  })
  afterAll(async () => { await browser?.close(); await s?.stop() })

  it('"Clean" — voice unchanged', async () => {
    const r = await analyse(page, 'clean')
    expect(r.peak).toBeGreaterThan(214); expect(r.peak).toBeLessThan(226)
  })

  it('"Demon" — lower voice: the fundamental drops noticeably', async () => {
    const r = await analyse(page, 'demon')
    console.log('demon: peak', r.peak, 'Hz of 220')
    expect(r.peak).toBeLessThan(190)
    expect(r.peak).toBeGreaterThan(90)
  })

  it('"Hologram" — ring modulation: sidebands ±50 Hz', async () => {
    const clean = await analyse(page, 'clean')
    const holo = await analyse(page, 'hologram_classic')
    console.log('hologram: sideband share', (holo.side / holo.at).toFixed(2), 'clean', (clean.side / clean.at).toFixed(3))
    expect(holo.side / holo.at).toBeGreaterThan(20 * (clean.side / clean.at + 0.001))
  })

  it('pitch control: +5 semitones raises the tone with any effect, even "Clean"', async () => {
    const r = await analyse(page, 'clean', 0, 220, { pitch: 5 })
    console.log('pitch +5: peak', r.peak)
    expect(r.peak).toBeGreaterThan(270); expect(r.peak).toBeLessThan(320) // 220 · 2^(5/12) ≈ 294
  })

  it('space control: a reverb tail remains after the tone', async () => {
    const dry = await analyse(page, 'clean', 0, 220, { space: 0 })
    const wet = await analyse(page, 'clean', 0, 220, { space: 1 })
    console.log('tail: dry', dry.tail.toExponential(1), 'space', wet.tail.toExponential(1))
    expect(wet.tail).toBeGreaterThan(dry.tail * 100 + 1e-3)
  })

  it('effect strength: at 0 the voice barely changes', async () => {
    const r = await analyse(page, 'demon', 0)
    expect(r.peak).toBeGreaterThan(214); expect(r.peak).toBeLessThan(226)
  })

  it('studio: the voice goes through the effect and changes with it; the recipient hears the message effect', async () => {
    const p = await (await phoneContext(browser)).newPage()
    await p.goto(s.base + '/')
    await p.click('#btn-record')
    await new Promise((r) => setTimeout(r, 6200))
    await p.click('#btn-record')
    await p.waitForFunction(() => document.body.dataset.state === 'recorded')
    await p.click('#btn-next')
    await p.waitForFunction(() => (window as any).__holo?.studioVoice)
    expect(await p.evaluate(() => (window as any).__holo.studioVoice.effect)).toBe('hologram_classic')
    await p.click('[data-effect="demon"]')
    expect(await p.evaluate(() => (window as any).__holo.studioVoice)).toMatchObject({ effect: 'demon' })
    expect(await p.evaluate(() => (window as any).__holo.studioVoice.amount)).toBeGreaterThan(0)
    // voice controls: their own block of three, they change the chain
    expect(await p.$$eval('#voice-knobs input[type=range]', (x) => x.length)).toBe(3)
    for (const [id, v] of [['knob-voice-strength', '0.9'], ['knob-voice-pitch', '3'], ['knob-voice-space', '0.5']]) {
      await p.evaluate(([id, v]) => { const el = document.getElementById(id) as HTMLInputElement; el.value = v; el.dispatchEvent(new Event('input')) }, [id, v])
    }
    expect(await p.evaluate(() => (window as any).__holo.studioVoice)).toMatchObject({ effect: 'demon', amount: 0.9, pitch: 3, space: 0.5 })
    // effect changed — manually set voice controls stay
    await p.click('[data-effect="ghost"]')
    expect(await p.evaluate(() => (window as any).__holo.studioVoice)).toMatchObject({ effect: 'ghost', amount: 0.9, pitch: 3, space: 0.5 })
    await p.click('[data-effect="demon"]')
    await p.click('#btn-send')
    await p.waitForFunction(() => document.body.dataset.state === 'ready-sent', null, { timeout: 60000 })
    const v = await (await phoneContext(browser)).newPage()
    await v.goto(await p.inputValue('#link'))
    await v.waitForFunction(() => document.body.dataset.state === 'splash')
    await v.click('#btn-view')
    await v.waitForFunction(() => (window as any).__holo.frames > 3)
    expect(await v.evaluate(() => (window as any).__holo.player.audio.voiceEffect)).toBe('demon')
    expect(await v.evaluate(() => (window as any).__holo.player.audio.voiceOptions)).toEqual({ pitch: 3, space: 0.5, strength: 0.9 })
  }, 120000)

  it('every effect produces sound (does not mute the voice)', async () => {
    for (const fx of (await import('../../src/shared/effects')).EFFECT_IDS) {
      const r = await analyse(page, fx)
      expect(r.rms, fx).toBeGreaterThan(0.05)
    }
  })
})
