// Effect voice resynthesis — at view time, in Web Audio (decision 1: the file has a clean voice, the effect is applied by the recipient;
// new voice effects work on all old messages). Built-in nodes only: cheap and available everywhere.
//   hologram — ring modulation ("transmitter"), narrow band, chorus
//   demon    — lower (delay-line pitch shifter), saturation, bass, reverb
//   ghost    — higher and quieter, treble, long reverb, echo, tremolo
//   VHS      — wow and flutter, bit crushing, treble roll-off, tape hiss
// Strength is the effect parameter audio_artifact (0 — the voice as is).
import type { EffectId } from '../../shared/effects'

export interface VoiceFx { input: AudioNode; output: AudioNode; dispose(): void }

type Ctx = BaseAudioContext

// ---------------------------------------------------------------- building blocks

/**
 * Pitch shift without changing tempo: two delay lines whose delay grows (lower) or shrinks (higher) linearly,
 * the taps are half a period apart and mixed with sin²/cos² windows — a tap is silent at the sawtooth seams. A classic Web Audio technique.
 */
function pitchShift(ctx: Ctx, ratio: number, stops: (() => void)[]): { input: AudioNode; output: AudioNode } {
  const window = 0.1 // delay window length, s
  const input = ctx.createGain()
  const output = ctx.createGain()
  const slope = Math.abs(1 - ratio) // rate of delay change = |1 − ratio|
  const period = window / Math.max(slope, 1e-4)
  const n = Math.round(ctx.sampleRate * window)
  const ramp = ctx.createBuffer(1, n, ctx.sampleRate)
  const fade = ctx.createBuffer(1, n, ctx.sampleRate)
  const r = ramp.getChannelData(0), f = fade.getChannelData(0)
  for (let i = 0; i < n; i++) {
    const x = i / n
    r[i] = ratio < 1 ? x : 1 - x // lower — the delay grows, higher — it shrinks
    f[i] = Math.sin(Math.PI * x) ** 2
  }
  const rate = window / period
  for (const offset of [0, window / 2]) {
    const delay = ctx.createDelay(window + 0.02)
    delay.delayTime.value = 0
    const depth = ctx.createGain()
    depth.gain.value = window
    const mod = ctx.createBufferSource()
    mod.buffer = ramp; mod.loop = true; mod.playbackRate.value = rate
    mod.connect(depth).connect(delay.delayTime)
    const vca = ctx.createGain()
    vca.gain.value = 0
    const env = ctx.createBufferSource()
    env.buffer = fade; env.loop = true; env.playbackRate.value = rate
    env.connect(vca.gain)
    input.connect(delay).connect(vca).connect(output)
    mod.start(0, offset); env.start(0, offset)
    stops.push(() => { try { mod.stop(); env.stop() } catch { /* already stopped */ } })
  }
  return { input, output }
}

function ringMod(ctx: Ctx, hz: number, stops: (() => void)[]) {
  const vca = ctx.createGain()
  vca.gain.value = 0
  const osc = ctx.createOscillator()
  osc.frequency.value = hz
  osc.connect(vca.gain)
  osc.start()
  stops.push(() => { try { osc.stop() } catch { /* already stopped */ } })
  return vca
}

function shaper(ctx: Ctx, f: (x: number) => number) {
  const ws = ctx.createWaveShaper()
  const curve = new Float32Array(2048)
  for (let i = 0; i < curve.length; i++) curve[i] = f((i / (curve.length - 1)) * 2 - 1)
  ws.curve = curve
  ws.oversample = '2x'
  return ws
}

function reverb(ctx: Ctx, seconds: number, decay: number) {
  const conv = ctx.createConvolver()
  const n = Math.round(ctx.sampleRate * seconds)
  const ir = ctx.createBuffer(1, n, ctx.sampleRate)
  const d = ir.getChannelData(0)
  let seed = 1
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1 // deterministic
  for (let i = 0; i < n; i++) d[i] = rnd() * (1 - i / n) ** decay
  conv.buffer = ir
  return conv
}

function echo(ctx: Ctx, time: number, feedback: number) {
  const input = ctx.createGain()
  const delay = ctx.createDelay(2)
  delay.delayTime.value = time
  const fb = ctx.createGain()
  fb.gain.value = feedback
  const tone = filter(ctx, 'lowpass', 2500)
  input.connect(delay).connect(tone).connect(fb).connect(delay)
  return { input, output: tone }
}

/** Delay modulated by an oscillator: chorus and tape "wow" */
function wobble(ctx: Ctx, base: number, lfos: [number, number][], stops: (() => void)[]) {
  const delay = ctx.createDelay(0.1)
  delay.delayTime.value = base
  for (const [hz, depth] of lfos) {
    const osc = ctx.createOscillator()
    osc.frequency.value = hz
    const g = ctx.createGain()
    g.gain.value = depth
    osc.connect(g).connect(delay.delayTime)
    osc.start()
    stops.push(() => { try { osc.stop() } catch { /* already stopped */ } })
  }
  return delay
}

function filter(ctx: Ctx, type: BiquadFilterType, hz: number, q = 0.7, gain = 0) {
  const f = ctx.createBiquadFilter()
  f.type = type; f.frequency.value = hz; f.Q.value = q; f.gain.value = gain
  return f
}

function hiss(ctx: Ctx, level: number, stops: (() => void)[]) {
  const n = ctx.sampleRate
  const b = ctx.createBuffer(1, n, ctx.sampleRate)
  const d = b.getChannelData(0)
  let seed = 7
  for (let i = 0; i < n; i++) d[i] = ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1
  const src = ctx.createBufferSource()
  src.buffer = b; src.loop = true
  const g = ctx.createGain()
  g.gain.value = level
  src.connect(filter(ctx, 'highpass', 3000)).connect(g)
  src.start()
  stops.push(() => { try { src.stop() } catch { /* already stopped */ } })
  return g
}

// ---------------------------------------------------------------- effects

type Build = (ctx: Ctx, input: AudioNode, wet: AudioNode, stops: (() => void)[]) => void

const CHAINS: Partial<Record<EffectId, Build>> = {
  hologram_classic: (ctx, input, wet, stops) => {
    const rm = ringMod(ctx, 50, stops)
    const band = filter(ctx, 'bandpass', 1700, 0.9)
    const chorus = wobble(ctx, 0.018, [[0.3, 0.004]], stops)
    input.connect(rm).connect(band)
    band.connect(wet)
    band.connect(chorus).connect(wet)
  },
  hologram_warm: (ctx, input, wet, stops) => {
    const chorus = wobble(ctx, 0.022, [[0.2, 0.005]], stops)
    const warm = filter(ctx, 'lowpass', 3200)
    const rv = reverb(ctx, 1.2, 3)
    const rvg = ctx.createGain(); rvg.gain.value = 0.25
    input.connect(chorus).connect(warm).connect(wet)
    input.connect(warm)
    warm.connect(rv).connect(rvg).connect(wet)
  },
  demon: (ctx, input, wet, stops) => {
    const low = pitchShift(ctx, 0.68, stops) // ≈ 6–7 semitones lower
    const grit = shaper(ctx, (x) => Math.tanh(3 * x))
    const body = filter(ctx, 'lowshelf', 200, 0.7, 8)
    const rv = reverb(ctx, 1.8, 2.5)
    const rvg = ctx.createGain(); rvg.gain.value = 0.35
    input.connect(low.input)
    low.output.connect(grit).connect(body).connect(wet)
    body.connect(rv).connect(rvg).connect(wet)
  },
  ghost: (ctx, input, wet, stops) => {
    const high = pitchShift(ctx, 1.12, stops)
    const air = filter(ctx, 'highpass', 350)
    const rv = reverb(ctx, 3.2, 2)
    const e = echo(ctx, 0.33, 0.4)
    const trem = ringMod(ctx, 5, stops) // slow volume "breathing"
    const tremMix = ctx.createGain(); tremMix.gain.value = 0.6
    input.connect(high.input)
    high.output.connect(air)
    air.connect(tremMix).connect(wet)
    air.connect(trem).connect(wet)
    air.connect(rv).connect(wet)
    air.connect(e.input); e.output.connect(wet)
  },
  vhs: (ctx, input, wet, stops) => {
    const wow = wobble(ctx, 0.012, [[0.55, 0.0028], [7, 0.0004]], stops)
    const lofi = shaper(ctx, (x) => Math.round(x * 12) / 12) // coarser levels
    const dull = filter(ctx, 'lowpass', 3800)
    input.connect(wow).connect(lofi).connect(dull).connect(wet)
    hiss(ctx, 0.012, stops).connect(wet)
  },
  smolder: (ctx, input, wet, stops) => { // lower, husky
    const low = pitchShift(ctx, 0.86, stops)
    const grit = shaper(ctx, (x) => Math.tanh(1.8 * x))
    const rv = reverb(ctx, 1.4, 3)
    const rvg = ctx.createGain(); rvg.gain.value = 0.2
    input.connect(low.input)
    low.output.connect(grit).connect(filter(ctx, 'lowshelf', 220, 0.7, 4)).connect(wet)
    grit.connect(rv).connect(rvg).connect(wet)
  },
  ice: (ctx, input, wet, stops) => { // ringing: light high-frequency ring modulation + "glassy" reverb
    const rm = ringMod(ctx, 420, stops)
    const rmg = ctx.createGain(); rmg.gain.value = 0.35
    const rv = reverb(ctx, 2.6, 1.6)
    const rvg = ctx.createGain(); rvg.gain.value = 0.35
    const bright = filter(ctx, 'highshelf', 3000, 0.7, 5)
    input.connect(bright).connect(wet)
    bright.connect(rm).connect(rmg).connect(wet)
    bright.connect(rv).connect(rvg).connect(wet)
  },
  electric: (ctx, input, wet, stops) => { // "wire": ring modulation, bit crushing, crackle
    const rm = ringMod(ctx, 90, stops)
    const crush = shaper(ctx, (x) => Math.round(x * 8) / 8)
    const band = filter(ctx, 'bandpass', 2200, 1.1)
    input.connect(rm).connect(crush).connect(band).connect(wet)
    input.connect(band)
    hiss(ctx, 0.008, stops).connect(wet)
  },
  digital: (ctx, input, wet, stops) => { // digital robot: low ring modulation + bit crushing
    const rm = ringMod(ctx, 32, stops)
    const crush = shaper(ctx, (x) => Math.round(x * 10) / 10)
    input.connect(rm).connect(crush).connect(filter(ctx, 'lowpass', 4200)).connect(wet)
  },
}

// Similar in character — share one chain
CHAINS.burn = CHAINS.demon
CHAINS.ash = CHAINS.ghost
CHAINS.gold = CHAINS.hologram_warm
CHAINS.holo_rain = CHAINS.hologram_classic

/** Voice controls on top of the effect: pitch (semitones) and space (reverb 0..1) */
export interface VoiceOptions { pitch?: number; space?: number }

/** Voice chain for an effect. amount 0..1 — share of the processed signal (from audio_artifact). */
export function createVoiceFx(ctx: Ctx, effect: EffectId, amount: number, opts: VoiceOptions = {}): VoiceFx {
  const input = ctx.createGain()
  const fxOut = ctx.createGain() // effect + dry
  const output = ctx.createGain()
  const dry = ctx.createGain()
  const wet = ctx.createGain()
  const stops: (() => void)[] = []
  const build = CHAINS[effect]
  // even a small effect strength must be audible: 0 — as is, then quickly up to full
  const mix = !build || amount <= 0 ? 0 : Math.min(1, 0.3 + 1.2 * amount)
  dry.gain.value = 1 - mix
  wet.gain.value = mix
  input.connect(dry).connect(fxOut)
  if (build && mix > 0) {
    build(ctx, input, wet, stops)
    wet.connect(fxOut)
  }
  // pitch — on top of any effect, "Clean" included
  const semis = Math.max(-12, Math.min(12, opts.pitch ?? 0))
  let tail: AudioNode = fxOut
  if (Math.abs(semis) > 0.05) {
    const ps = pitchShift(ctx, 2 ** (semis / 12), stops)
    fxOut.connect(ps.input)
    tail = ps.output
  }
  tail.connect(output)
  // space — reverb on a separate send
  const space = Math.max(0, Math.min(1, opts.space ?? 0))
  if (space > 0) {
    const rv = reverb(ctx, 1.2 + 2.4 * space, 2.2)
    const send = ctx.createGain()
    send.gain.value = 0.9 * space
    tail.connect(rv).connect(send).connect(output)
  }
  return {
    input,
    output,
    dispose() {
      for (const s of stops) s()
      input.disconnect(); fxOut.disconnect(); output.disconnect(); dry.disconnect(); wet.disconnect()
    },
  }
}
