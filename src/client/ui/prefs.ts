// Язык и тема — в углу экрана. По умолчанию — как в системе/браузере; выбор запоминается на этом устройстве.
import { LOCALES, lang, setLang, t, onLang } from '../i18n'
import type { Lang } from '../../shared/locales'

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

/** Тема: выбранная раньше, иначе системная; без явного выбора — следует за системой */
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

  const btn = document.createElement('button')
  btn.type = 'button'
  btn.id = 'theme-toggle'
  btn.onclick = () => {
    const next: Theme = theme() === 'light' ? 'dark' : 'light'
    try { localStorage.setItem(THEME, next) } catch { /* не запомним — не беда */ }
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
  }
  onLang(sync)
  container.append(select, btn)
}
