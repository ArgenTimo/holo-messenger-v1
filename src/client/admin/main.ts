import '../net' // first: the ngrok header on every request
// Moderation page (docs/mobile/09 No. 4): reports → dismiss / remove the message for everyone / ban the account;
// grants for a time and promo codes (docs/mobile/06). Uses only the admin API; the server checks the token.
import { initTheme } from '../ui/prefs'

initTheme()
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const KEY = 'holo.admin.token'
let token = (() => { try { return sessionStorage.getItem(KEY) ?? '' } catch { return '' } })()

async function call<T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(path, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
  return { status: res.status, body: await res.json().catch(() => ({})) as T }
}
const showError = (text: string) => { $('error').textContent = text }

interface Report {
  id: string; reason: string; comment?: string; created_at: string; status: string; resolved_at?: string
  reporter_nick: string | null; target_nick: string | null; conversation_id?: string
  message?: { id: string; kind: string; body?: string; media_id?: string; holo_id?: string; created_at: string }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text !== undefined) e.textContent = text // only as text: reports carry what users typed
  return e
}

async function loadReports() {
  const r = await call<{ reports: Report[] }>('GET', `/api/v2/admin/reports?status=${encodeURIComponent($<HTMLSelectElement>('status').value)}`)
  if (r.status === 401) return signOut('Token not accepted')
  const list = r.body.reports ?? []
  const box = $('reports')
  box.replaceChildren()
  if (!list.length) { box.append(el('p', 'empty', 'Nothing here')); return }
  for (const rep of list.slice().reverse()) {
    const card = el('div', 'card')
    card.dataset.report = rep.id
    card.append(
      el('div', 'status', `${rep.status}${rep.resolved_at ? ` · ${new Date(rep.resolved_at).toLocaleString()}` : ''}`),
      el('h3', '', `${rep.reason}: @${rep.target_nick ?? '(deleted)'}`),
      el('div', 'meta', `from @${rep.reporter_nick ?? '(deleted)'} · ${new Date(rep.created_at).toLocaleString()}${rep.conversation_id ? ` · chat ${rep.conversation_id}` : ''}`),
    )
    if (rep.comment) card.append(el('div', 'meta', `“${rep.comment}”`))
    if (rep.message) {
      const m = rep.message
      card.append(el('div', 'snapshot', m.kind === 'text' ? m.body ?? '' : `[${m.kind}] ${m.media_id ?? m.holo_id ?? ''}`))
    }
    if (rep.status === 'open') {
      const actions = el('div', 'actions')
      const act = (label: string, action: string, cls = '') => {
        const b = el('button', cls, label)
        b.onclick = async () => {
          if (action === 'ban' && b.dataset.armed !== '1') { b.dataset.armed = '1'; b.textContent = 'Ban — click again'; return }
          const res = await call('POST', `/api/v2/admin/reports/${rep.id}`, { action })
          if (res.status !== 200) showError(`error ${res.status}`)
          void loadReports()
        }
        return b
      }
      actions.append(act('Dismiss', 'dismiss'), ...(rep.message ? [act('Remove message', 'remove')] : []), act('Remove & ban account', 'ban', 'danger'))
      card.append(actions)
    }
    box.append(card)
  }
}

async function loadCatalog() {
  const c = await call<{ products: { sku: string; kind: string }[] }>('GET', '/api/v2/catalog')
  for (const s of document.querySelectorAll<HTMLSelectElement>('select.sku')) {
    s.replaceChildren(...(c.body.products ?? []).map((p) => { const o = el('option', '', `${p.sku} (${p.kind})`); o.value = p.sku; return o }))
  }
}

function result(r: { status: number; body: unknown }) {
  const box = $('result')
  box.hidden = false
  box.textContent = `${r.status}\n${JSON.stringify(r.body, null, 2)}`
}
$('grant').onsubmit = async (e) => {
  e.preventDefault()
  const f = new FormData(e.target as HTMLFormElement)
  result(await call('POST', '/api/v2/admin/grants', { nick: String(f.get('nick')).trim().toLowerCase(), sku: f.get('sku'), days: Number(f.get('days')) }))
}
$('promo').onsubmit = async (e) => {
  e.preventDefault()
  const f = new FormData(e.target as HTMLFormElement)
  const until = String(f.get('valid_until') ?? '')
  result(await call('POST', '/api/v2/admin/promos', { code: f.get('code'), sku: f.get('sku'), days: Number(f.get('days')), max_uses: Number(f.get('max_uses')), ...(until ? { valid_until: new Date(until).toISOString() } : {}) }))
}

for (const b of document.querySelectorAll<HTMLButtonElement>('.tabs [data-tab]')) {
  b.onclick = () => {
    for (const o of document.querySelectorAll<HTMLButtonElement>('.tabs [data-tab]')) o.classList.toggle('on', o === b)
    $('tab-reports').hidden = b.dataset.tab !== 'reports'
    $('tab-grants').hidden = b.dataset.tab !== 'grants'
  }
}
$('status').onchange = () => void loadReports()
$('refresh').onclick = () => void loadReports()

function signOut(message = '') {
  token = ''
  try { sessionStorage.removeItem(KEY) } catch { /* nothing to forget */ }
  $('panel').hidden = true
  $('logout').hidden = true
  $<HTMLInputElement>('token').hidden = false
  showError(message)
}
async function signIn() {
  const r = await call('GET', '/api/v2/admin/reports?status=open')
  if (r.status !== 200) return signOut(r.status === 401 ? 'Token not accepted (or HOLO_ADMIN_TOKEN is not set on the server)' : `error ${r.status}`)
  try { sessionStorage.setItem(KEY, token) } catch { /* only for this page load */ }
  showError('')
  $('panel').hidden = false
  $('logout').hidden = false
  $<HTMLInputElement>('token').hidden = true
  await Promise.all([loadReports(), loadCatalog()])
}
$('login').onsubmit = (e) => { e.preventDefault(); token = $<HTMLInputElement>('token').value.trim(); if (token) void signIn() }
$('logout').onclick = () => signOut()
if (token) void signIn()
