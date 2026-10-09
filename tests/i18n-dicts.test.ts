import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { LOCALES } from '../src/shared/locales'

// Словари интерфейса: русский — исходный. Новый ключ без перевода во всех 23 языках этот тест не пропустит.
const DIR = 'src/client/i18n/locales'
const load = (code: string) => JSON.parse(readFileSync(`${DIR}/${code}.json`, 'utf8')) as Record<string, string>
const ru = load('ru')
const ph = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort()

describe('словари интерфейса', () => {
  it('на каждый язык из списка — файл, и лишних файлов нет', () => {
    expect(readdirSync(DIR).map((f) => f.replace('.json', '')).sort()).toEqual(LOCALES.map((l) => l.code).sort())
    expect(LOCALES).toHaveLength(23)
  })
  for (const { code } of LOCALES) {
    it(`${code}: все ключи, без пустых, подстановки как в русском`, () => {
      const d = load(code)
      expect(Object.keys(d).sort()).toEqual(Object.keys(ru).sort())
      for (const [k, v] of Object.entries(d)) {
        expect(v.trim(), `${code}.${k}`).not.toBe('')
        expect(ph(v), `${code}.${k}`).toEqual(ph(ru[k]))
      }
    })
  }
  it('кроме русского, белорусского и украинского — не по-русски (перевод, а не копия)', () => {
    for (const { code } of LOCALES) {
      if (['ru', 'be', 'uk'].includes(code)) continue
      const d = load(code)
      const cyr = Object.entries(d).filter(([, v]) => /[А-Яа-яЁё]/.test(v)).map(([k]) => k)
      expect(cyr, code).toEqual([])
    }
    // белорусский и украинский — перевод, а не копия: совпадать могут только одинаковые слова («Стоп», «Кадр», «Круг»)
    for (const code of ['be', 'uk']) {
      const d = load(code)
      const same = Object.keys(ru).filter((k) => d[k] === ru[k] && /[А-Яа-яЁё]{4,}/.test(ru[k]))
      expect(same.length, `${code}: строк, совпавших с русским: ${same.join(', ')}`).toBeLessThan(Object.keys(ru).length * 0.15)
    }
  })
})
