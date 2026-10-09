// Локализация интерфейса. Язык — из ?lang=, иначе выбранный раньше (localStorage), иначе из настроек браузера.
// Все словари внутри страницы: она одним файлом (vite.config.ts) и не должна ничего догружать через ngrok.
// Разметка: data-i18n="ключ" — текст; data-i18n-aria / data-i18n-alt / data-i18n-title — атрибуты.
// Текст, который код ставит сам, — через t(); при смене языка код обновляет его в onLang().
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
const write = (v: string) => { try { localStorage.setItem(STORE, v) } catch { /* приватный режим — просто не запомним */ } }

/** Строго по списку: `in` пропустил бы унаследованное (?lang=toString, __proto__) */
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

/** Текст по ключу; {имя} — подстановки. Нет перевода — английский, потом русский. */
export function t(key: I18nKey, vars?: Record<string, string | number>): string {
  const s = DICTS[current][key] ?? en[key] ?? ru[key] ?? key
  return vars ? s.replace(/\{(\w+)\}/g, (m, k: string) => (vars[k] !== undefined ? String(vars[k]) : m)) : s
}

/** Число по правилам языка: 0,42 / 0.42, свои цифры там, где так принято */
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

/** Текст элемента по ключу — и он сам обновится при смене языка (ключ и подстановки хранятся в data-) */
export function setText(el: HTMLElement, key: I18nKey, v?: Record<string, string | number>) {
  el.dataset.i18n = key
  if (v) el.dataset.i18nVars = JSON.stringify(v); else delete el.dataset.i18nVars
  el.textContent = t(key, v)
}

/** То же для aria-label */
export function setAria(el: HTMLElement, key: I18nKey, v?: Record<string, string | number>) {
  el.dataset.i18nAria = key
  if (v) el.dataset.i18nAriaVars = JSON.stringify(v); else delete el.dataset.i18nAriaVars
  el.setAttribute('aria-label', t(key, v))
}

/** Произвольный текст (сообщение ошибки и т. п.) — без ключа: при смене языка останется как есть */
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

/** Обновить текст, который код ставит сам, — сейчас и при каждой смене языка */
export function onLang(cb: () => void) {
  listeners.push(cb)
  cb()
}

export { LOCALES }
