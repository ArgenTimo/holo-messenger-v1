import { describe, it, expect } from 'vitest'
import { EFFECT_IDS, EFFECT_KNOBS, PRESETS, NEUTRAL_KNOBS, applyKnobs, validateEffectParams, type EffectId } from '../src/shared/effects'
import ru from '../src/client/i18n/locales/ru.json'

// подписи ползунков — в словаре интерфейса (русский — исходный)
const label = (id: EffectId, key: string) => (ru as Record<string, string>)[`knob.${id}.${key}`]

// Просьба 2026-10-09: «уникальные настройки для каждого эффекта, а не базовые интенсивность и помехи»
describe('свои ползунки у каждого эффекта', () => {
  it('у каждого эффекта 3 своих ползунка с разными подписями; «Интенсивности» и «Помех» нет', () => {
    for (const id of EFFECT_IDS) {
      const k = EFFECT_KNOBS[id]
      expect(k, id).toHaveLength(3)
      expect(new Set(k.map((x) => label(id, x.key))).size, id).toBe(3)
      expect(new Set(k.map((x) => x.key)).size, id).toBe(3)
      for (const x of k) { expect(label(id, x.key), `${id}.${x.key}`).toBeTruthy(); expect(label(id, x.key), id).not.toMatch(/^(Интенсивность|Помехи)$/) }
    }
    // не одинаковые наборы: огонь и лёд настраиваются по-разному
    expect(EFFECT_KNOBS.burn.map((x) => label('burn', x.key))).not.toEqual(EFFECT_KNOBS.ice.map((x) => label('ice', x.key)))
  })

  it('середина — ровно пресет; каждый ползунок что-то меняет; крайние значения проходят проверку', () => {
    for (const id of EFFECT_IDS) {
      expect(applyKnobs(id, NEUTRAL_KNOBS), id).toEqual(PRESETS[id])
      for (const k of EFFECT_KNOBS[id]) {
        const lo = applyKnobs(id, { ...NEUTRAL_KNOBS, fx: { [k.key]: 0 } })
        const hi = applyKnobs(id, { ...NEUTRAL_KNOBS, fx: { [k.key]: 1 } })
        expect(validateEffectParams(lo), `${id}.${k.key}=0`).toEqual([])
        expect(validateEffectParams(hi), `${id}.${k.key}=1`).toEqual([])
        expect(hi, `${id}.${k.key} меняет параметры`).not.toEqual(lo)
      }
    }
  })
})
