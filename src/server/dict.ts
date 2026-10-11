// UI dictionaries on the server (the same files the pages use): link cards, pushes. No file — empty, English is used.
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Lang } from '../shared/locales'

const LOCALE_DIR = resolve('src/client/i18n/locales')
const cache = new Map<string, Record<string, string>>()

export function dict(lang: Lang): Record<string, string> {
  if (!cache.has(lang)) {
    try { cache.set(lang, JSON.parse(readFileSync(join(LOCALE_DIR, `${lang}.json`), 'utf8'))) } catch { cache.set(lang, {}) }
  }
  return cache.get(lang)!
}

/** Text by key in a language, falling back to English; {name} placeholders are filled (by function — no $-patterns) */
export function tr(lang: Lang, key: string, vars: Record<string, string | number> = {}): string {
  const s = dict(lang)[key] ?? dict('en')[key] ?? key
  return s.replace(/\{(\w+)\}/g, (m, k: string) => (vars[k] === undefined ? m : String(vars[k])))
}
