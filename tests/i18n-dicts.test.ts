import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { LOCALES } from '../src/shared/locales'

// Interface dictionaries: Russian is the source. This test does not let a new key through without translation in all 23 languages.
const DIR = 'src/client/i18n/locales'
const load = (code: string) => JSON.parse(readFileSync(`${DIR}/${code}.json`, 'utf8')) as Record<string, string>
const ru = load('ru')
const ph = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort()

describe('interface dictionaries', () => {
  it('a file for every language in the list, and no extra files', () => {
    expect(readdirSync(DIR).map((f) => f.replace('.json', '')).sort()).toEqual(LOCALES.map((l) => l.code).sort())
    expect(LOCALES).toHaveLength(23)
  })
  for (const { code } of LOCALES) {
    it(`${code}: all keys, none empty, placeholders as in Russian`, () => {
      const d = load(code)
      expect(Object.keys(d).sort()).toEqual(Object.keys(ru).sort())
      for (const [k, v] of Object.entries(d)) {
        expect(v.trim(), `${code}.${k}`).not.toBe('')
        expect(ph(v), `${code}.${k}`).toEqual(ph(ru[k]))
      }
    })
  }
  it('except Russian, Belarusian and Ukrainian — not in Russian (a translation, not a copy)', () => {
    for (const { code } of LOCALES) {
      if (['ru', 'be', 'uk'].includes(code)) continue
      const d = load(code)
      const cyr = Object.entries(d).filter(([, v]) => /[\u0410-\u044f\u0401\u0451]/.test(v)).map(([k]) => k)
      expect(cyr, code).toEqual([])
    }
    // Belarusian and Ukrainian — a translation, not a copy: only words that are the same in both may match (e.g. "Stop", "Frame", "Circle")
    for (const code of ['be', 'uk']) {
      const d = load(code)
      const same = Object.keys(ru).filter((k) => d[k] === ru[k] && /[\u0410-\u044f\u0401\u0451]{4,}/.test(ru[k]))
      expect(same.length, `${code}: strings identical to Russian: ${same.join(', ')}`).toBeLessThan(Object.keys(ru).length * 0.15)
    }
  })
})
