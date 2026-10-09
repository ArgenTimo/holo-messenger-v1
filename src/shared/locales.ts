// Языки интерфейса (2026-10-09): 20 самых распространённых в мире + украинский, белорусский, польский.
// Без флагов: язык — не страна (английский, испанский, арабский — десятки стран); название — на самом языке.
export const LOCALES = [
  { code: 'en', name: 'English' },
  { code: 'zh', name: '中文' },
  { code: 'hi', name: 'हिन्दी' },
  { code: 'es', name: 'Español' },
  { code: 'fr', name: 'Français' },
  { code: 'ar', name: 'العربية', rtl: true },
  { code: 'bn', name: 'বাংলা' },
  { code: 'pt', name: 'Português' },
  { code: 'ru', name: 'Русский' },
  { code: 'ur', name: 'اردو', rtl: true },
  { code: 'id', name: 'Bahasa Indonesia' },
  { code: 'de', name: 'Deutsch' },
  { code: 'ja', name: '日本語' },
  { code: 'mr', name: 'मराठी' },
  { code: 'te', name: 'తెలుగు' },
  { code: 'tr', name: 'Türkçe' },
  { code: 'ta', name: 'தமிழ்' },
  { code: 'vi', name: 'Tiếng Việt' },
  { code: 'ko', name: '한국어' },
  { code: 'it', name: 'Italiano' },
  { code: 'uk', name: 'Українська' },
  { code: 'be', name: 'Беларуская' },
  { code: 'pl', name: 'Polski' },
] as const satisfies readonly { code: string; name: string; rtl?: boolean }[]

export type Lang = (typeof LOCALES)[number]['code']
export const LANGS = LOCALES.map((l) => l.code) as Lang[]
export const DEFAULT_LANG: Lang = 'en'
/** Строго по списку: `in` пропустил бы унаследованное (toString, __proto__) */
export const isLang = (v: unknown): v is Lang => typeof v === 'string' && (LANGS as string[]).includes(v)
export const isRtl = (lang: Lang) => LOCALES.some((l) => l.code === lang && 'rtl' in l && l.rtl)

/** Первый поддерживаемый из списка предпочтений (navigator.languages, Accept-Language): по основному подтегу. */
export function pickLang(prefs: readonly string[]): Lang {
  for (const p of prefs) {
    const base = p.trim().toLowerCase().split(/[-_;]/)[0]
    if ((LANGS as string[]).includes(base)) return base as Lang
  }
  return DEFAULT_LANG
}

/** Accept-Language → предпочтения по убыванию q */
export function parseAcceptLanguage(h: string | undefined): string[] {
  if (!h) return []
  return h.split(',').map((part) => {
    const [tag, ...params] = part.trim().split(';')
    const q = Number(params.find((p) => p.trim().startsWith('q='))?.trim().slice(2) ?? 1)
    return { tag: tag.trim(), q: Number.isFinite(q) ? q : 0 }
  }).filter((x) => x.tag && x.q > 0).sort((a, b) => b.q - a.q).map((x) => x.tag)
}
