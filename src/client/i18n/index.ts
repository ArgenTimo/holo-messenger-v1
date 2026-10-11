// UI localization. Language: from ?lang=, else the previous choice (localStorage), else the browser settings.
// All dictionaries are inside the page: it is a single file (vite.config.ts) and must not load anything else via ngrok.
// Markup: data-i18n="key" — text; data-i18n-aria / data-i18n-alt / data-i18n-title — attributes.
// Text the code sets itself goes through t(); on a language change the code refreshes it in onLang().
import { LOCALES, LANGS, DEFAULT_LANG, isRtl, pickLang, type Lang } from '../../shared/locales'
import ru from './locales/ru.json'
import en from './locales/en.json'
import zh from './locales/zh.json'
import hi from './locales/hi.json'
import es from './locales/es.json'
import fr from './locales/fr.json'
import ar from './locales/ar.json'
import bn from './locales/bn.json'
import pt from './locales/pt.json'
import ur from './locales/ur.json'
import id from './locales/id.json'
import de from './locales/de.json'
import ja from './locales/ja.json'
import mr from './locales/mr.json'
import te from './locales/te.json'
import tr from './locales/tr.json'
import ta from './locales/ta.json'
import vi from './locales/vi.json'
import ko from './locales/ko.json'
import it from './locales/it.json'
import uk from './locales/uk.json'
import be from './locales/be.json'
import pl from './locales/pl.json'

export type I18nKey = keyof typeof ru
type Dict = Partial<Record<I18nKey, string>>
const DICTS: Record<Lang, Dict> = { ru, en, zh, hi, es, fr, ar, bn, pt, ur, id, de, ja, mr, te, tr, ta, vi, ko, it, uk, be, pl }

const STORE = 'holo.lang'
const read = () => { try { return localStorage.getItem(STORE) } catch { return null } }
const write = (v: string) => { try { localStorage.setItem(STORE, v) } catch { /* private mode — just not remembered */ } }

/** Strictly from the list: `in` would let inherited keys through (?lang=toString, __proto__) */
const isLang = (v: unknown): v is Lang => typeof v === 'string' && (LANGS as string[]).includes(v)

function detect(): Lang {
  const fromUrl = new URLSearchParams(location.search).get('lang')
  const chosen = fromUrl ?? read()
  if (isLang(chosen)) return chosen
  return pickLang(navigator.languages?.length ? navigator.languages : [navigator.language ?? DEFAULT_LANG])
}

let current: Lang = detect()
const listeners: (() => void)[] = []

export const lang = () => current

/** Text by key; {name} — substitutions. No translation — English, then Russian. */
export function t(key: I18nKey, vars?: Record<string, string | number>): string {
  const s = DICTS[current][key] ?? en[key] ?? ru[key] ?? key
  return vars ? s.replace(/\{(\w+)\}/g, (m, k: string) => (vars[k] !== undefined ? String(vars[k]) : m)) : s
}

/** A number by the language's rules: 0,42 / 0.42, native digits where customary */
export function num(v: number, digits = 0): string {
  return new Intl.NumberFormat(current, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(v)
}

export function applyDom(root: ParentNode = document) {
  const html = document.documentElement
  html.lang = current
  html.dir = isRtl(current) ? 'rtl' : 'ltr'
  for (const el of root.querySelectorAll<HTMLElement>('[data-i18n]')) el.textContent = t(el.dataset.i18n as I18nKey, vars(el.dataset.i18nVars))
  for (const el of root.querySelectorAll<HTMLElement>('[data-i18n-aria]')) el.setAttribute('aria-label', t(el.dataset.i18nAria as I18nKey, vars(el.dataset.i18nAriaVars)))
  for (const el of root.querySelectorAll<HTMLElement>('[data-i18n-alt]')) el.setAttribute('alt', t(el.dataset.i18nAlt as I18nKey))
  const title = document.querySelector<HTMLElement>('[data-i18n-title]')
  if (title) document.title = t(title.dataset.i18nTitle as I18nKey)
}

const vars = (json?: string) => { try { return json ? JSON.parse(json) as Record<string, string | number> : undefined } catch { return undefined } }

/** Element text by key — it refreshes itself on a language change (key and substitutions are kept in data-) */
export function setText(el: HTMLElement, key: I18nKey, v?: Record<string, string | number>) {
  el.dataset.i18n = key
  if (v) el.dataset.i18nVars = JSON.stringify(v); else delete el.dataset.i18nVars
  el.textContent = t(key, v)
}

/** The same for aria-label */
export function setAria(el: HTMLElement, key: I18nKey, v?: Record<string, string | number>) {
  el.dataset.i18nAria = key
  if (v) el.dataset.i18nAriaVars = JSON.stringify(v); else delete el.dataset.i18nAriaVars
  el.setAttribute('aria-label', t(key, v))
}

/** Arbitrary text (an error message, etc.) — no key: stays as is on a language change */
export function setRaw(el: HTMLElement, text: string) {
  delete el.dataset.i18n
  delete el.dataset.i18nVars
  el.textContent = text
}

export function setLang(next: Lang) {
  if (!isLang(next)) return
  current = next
  write(next)
  applyDom()
  for (const cb of listeners) cb()
}

/** Refresh text the code sets itself — now and on every language change */
export function onLang(cb: () => void) {
  listeners.push(cb)
  cb()
}

export { LOCALES }
