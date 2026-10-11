// Language and theme switches in the screen corner. Default: system/browser settings; the choice is remembered on this device.
import { LOCALES, lang, setLang, t, onLang } from '../i18n'
import type { Lang } from '../../shared/locales'
import { HOLO_PRODUCTS, type HoloProduct } from '../../shared/ecosystem'

const THEME = 'holo.theme'
type Theme = 'light' | 'dark'
const media = window.matchMedia?.('(prefers-color-scheme: light)')
const stored = (): Theme | null => { try { const v = localStorage.getItem(THEME); return v === 'light' || v === 'dark' ? v : null } catch { return null } }
const system = (): Theme => (media?.matches ? 'light' : 'dark')
export const theme = (): Theme => (document.documentElement.dataset.theme === 'light' ? 'light' : 'dark')

function applyTheme(th: Theme) {
  document.documentElement.dataset.theme = th
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', th === 'light' ? '#f3f5f8' : '#07090d')
}

/** Theme: the previously chosen one, otherwise the system one; without an explicit choice it follows the system */
export function initTheme() {
  applyTheme(stored() ?? system())
  media?.addEventListener?.('change', () => { if (!stored()) applyTheme(system()) })
}

export function mountPrefs(container: HTMLElement) {
  const select = document.createElement('select')
  select.id = 'lang-select'
  for (const l of LOCALES) {
    const o = document.createElement('option')
    o.value = l.code
    o.textContent = l.name
    o.lang = l.code
    select.append(o)
  }
  select.value = lang()
  select.onchange = () => setLang(select.value as Lang)
  // a compact pill "🌐 RU": a 24-name list does not compete with the page title; the native list opens on tap
  // (the select lies transparent over the pill — the system picker, keyboard and screen readers work as usual)
  const pill = document.createElement('label')
  pill.className = 'lang-pill'
  const shown = document.createElement('span')
  shown.setAttribute('aria-hidden', 'true')
  const showLang = () => { shown.textContent = `🌐 ${lang().toUpperCase()}` }
  showLang()
  pill.append(shown, select)

  const btn = document.createElement('button')
  btn.type = 'button'
  btn.id = 'theme-toggle'
  btn.onclick = () => {
    const next: Theme = theme() === 'light' ? 'dark' : 'light'
    try { localStorage.setItem(THEME, next) } catch { /* not remembered — no harm */ }
    applyTheme(next)
    sync()
  }
  const sync = () => {
    const light = theme() === 'light'
    btn.textContent = light ? '☾' : '☀'
    btn.setAttribute('aria-label', t(light ? 'prefs.toDark' : 'prefs.toLight'))
    btn.title = btn.getAttribute('aria-label')!
    select.setAttribute('aria-label', t('prefs.language'))
    select.value = lang()
    showLang()
  }
  onLang(sync)
  container.append(ecosystem(), pill, btn)
  tuckOnScroll(container)
}

/** Scrolling down past the top — the capsule steps aside so it never sits on top of text; scrolling up brings it back */
function tuckOnScroll(el: HTMLElement) {
  let last = scrollY
  addEventListener('scroll', () => {
    const y = scrollY
    if (Math.abs(y - last) < 6) return
    const tuck = y > last && y > 48 && !el.querySelector('.eco-menu:not([hidden])')
    el.classList.toggle('tucked', tuck)
    last = y
  }, { passive: true })
}

/** "HOLO" button: the other products of the HOLO platform (shared/ecosystem.ts); addresses — from the server */
function ecosystem(): HTMLElement {
  const wrap = document.createElement('div')
  wrap.className = 'eco'
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.id = 'eco-toggle'
  btn.textContent = 'HOLO'
  btn.setAttribute('aria-expanded', 'false')
  const menu = document.createElement('div')
  menu.className = 'eco-menu'
  menu.id = 'eco-menu'
  menu.hidden = true
  let products: HoloProduct[] = HOLO_PRODUCTS
  let loaded = false
  const render = () => {
    const title = document.createElement('p')
    title.className = 'eco-title'
    title.textContent = t('eco.title')
    menu.replaceChildren(title, ...products.map((p) => {
      const el = document.createElement(p.url && !p.current ? 'a' : 'span')
      el.className = `eco-item${p.current ? ' current' : ''}${!p.url && !p.current ? ' soon' : ''}`
      el.dataset.product = p.id
      if (el instanceof HTMLAnchorElement) { el.href = p.url!; el.target = '_blank'; el.rel = 'noopener' }
      const name = document.createElement('span')
      name.textContent = p.name
      const note = document.createElement('small')
      note.textContent = p.current ? t('eco.here') : p.url ? '↗' : t('eco.soon')
      el.append(name, note)
      return el
    }))
  }
  const open = (on: boolean) => {
    menu.hidden = !on
    btn.setAttribute('aria-expanded', String(on))
    if (on && !loaded) {
      loaded = true
      void fetch('/api/v1/ecosystem').then((r) => r.json()).then((j: { products?: HoloProduct[] }) => { if (j.products?.length) { products = j.products; render() } }).catch(() => {})
    }
  }
  btn.onclick = (e) => { e.stopPropagation(); open(menu.hidden === true) }
  document.addEventListener('click', (e) => { if (!wrap.contains(e.target as Node)) open(false) })
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') open(false) })
  const sync = () => { btn.setAttribute('aria-label', t('eco.title')); btn.title = t('eco.title'); render() }
  onLang(sync)
  sync()
  wrap.append(btn, menu)
  return wrap
}
