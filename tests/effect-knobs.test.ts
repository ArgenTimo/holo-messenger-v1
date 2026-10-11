import { describe, it, expect } from 'vitest'
import { EFFECT_IDS, EFFECT_KNOBS, PRESETS, NEUTRAL_KNOBS, applyKnobs, validateEffectParams, type EffectId } from '../src/shared/effects'
import en from '../src/client/i18n/locales/en.json'

// slider labels live in the interface dictionary (checked on the English one)
const label = (id: EffectId, key: string) => (en as Record<string, string>)[`knob.${id}.${key}`]

// Request 2026-10-09: "unique settings for every effect, not the generic intensity and noise"
describe('each effect has its own sliders', () => {
  it('each effect has 3 own sliders with different labels; no "Intensity" or "Noise"', () => {
    for (const id of EFFECT_IDS) {
      const k = EFFECT_KNOBS[id]
      expect(k, id).toHaveLength(3)
      expect(new Set(k.map((x) => label(id, x.key))).size, id).toBe(3)
      expect(new Set(k.map((x) => x.key)).size, id).toBe(3)
      for (const x of k) { expect(label(id, x.key), `${id}.${x.key}`).toBeTruthy(); expect(label(id, x.key), id).not.toMatch(/^(Intensity|Noise|Interference)$/i) }
    }
    // not identical sets: fire and ice are tuned differently
    expect(EFFECT_KNOBS.burn.map((x) => label('burn', x.key))).not.toEqual(EFFECT_KNOBS.ice.map((x) => label('ice', x.key)))
  })

  it('the middle is exactly the preset; every slider changes something; extremes pass validation', () => {
    for (const id of EFFECT_IDS) {
      expect(applyKnobs(id, NEUTRAL_KNOBS), id).toEqual(PRESETS[id])
      for (const k of EFFECT_KNOBS[id]) {
        const lo = applyKnobs(id, { ...NEUTRAL_KNOBS, fx: { [k.key]: 0 } })
        const hi = applyKnobs(id, { ...NEUTRAL_KNOBS, fx: { [k.key]: 1 } })
        expect(validateEffectParams(lo), `${id}.${k.key}=0`).toEqual([])
        expect(validateEffectParams(hi), `${id}.${k.key}=1`).toEqual([])
        expect(hi, `${id}.${k.key} changes the parameters`).not.toEqual(lo)
      }
    }
  })
})
