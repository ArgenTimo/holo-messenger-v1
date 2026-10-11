import '../net' // first: the ngrok header on every request
// Prototype of the mobile app screens for the in-browser emulator (docs/mobile/08) — it defines how the native app looks
// and behaves (docs/ux-upgrade-2026-10-11.md, A1–A9). Everything runs on the real API: account and nick, friends, chats
// and groups, text, replies, voice, video notes, holo messages (recording — studio /?app=1, viewing — /m/<token>?app=1),
// one-time per recipient, read marks, typing, long-poll events, rights, store (test receipts), promo codes, referrals.
// Profile (?profile=a|b) — a "phone": each has its own account; the emulator shows two side by side.
// UI strings are English for now: the real app takes them from the dictionaries. ?dev=1 shows technical details.
import QRCode from 'qrcode'
import { initTheme } from '../ui/prefs'
import { t, type I18nKey } from '../i18n'
import { PRESETS, type EffectId } from '../../shared/effects'
import { TILE_WIDTH, TILE_HEIGHT } from '../../shared/manifest'

initTheme()

// ---------------- device storage ----------------
const Q = new URLSearchParams(location.search)
const PROFILE = (Q.get('profile') ?? 'a').replace(/[^a-z0-9]/g, '').slice(0, 8) || 'a'
const DEV = Q.get('dev') === '1'
const K = {
  token: `holo.app.${PROFILE}.token`, account: `holo.app.${PROFILE}.account`, receipts: `holo.app.${PROFILE}.receipts`,
}
const get = <T>(k: string, d: T): T => { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v) as T } catch { return d } }
const put = (k: string, v: unknown) => { try { localStorage.setItem(k, JSON.stringify(v)) } catch { /* private mode */ } }

interface Account { account_id: string; nick: string | null; referral_code: string; add_policy?: 'everyone' | 'invite' }
interface HoloView {
  id: string; token?: string; url?: string; status: string; progress?: number; lifetime?: string; once?: boolean; viewed_at?: string; opened_at?: string
  duration_ms?: number; poster?: string
  /** only on your own holo: who opened it */
  opened?: { count: number; of: number; at?: string; by: string[] }
}
interface Reaction { emoji: string; count: number; nicks: string[] }
interface Quote { id: string; author?: string | null; kind?: string; body?: string; deleted?: boolean }
interface Message {
  id: string; conversation_id: string; author: string | null; kind: 'text' | 'voice' | 'video_note' | 'holo'; body?: string
  media?: { id: string; duration_ms: number; url: string }; holo?: HoloView; reply_to?: Quote; created_at: string; deleted?: boolean
  edited_at?: string; forwarded_from?: string; reactions?: Reaction[]
}
interface Member { nick: string | null; role: string; last_read?: string }
interface Conv { id: string; kind: 'direct' | 'group'; title?: string; named?: boolean; peer?: string; members: Member[]; last_message: Message | null; unread: number; created_at: string; muted_until?: string | null }
interface Friends { friends: { nick: string; since: string }[]; incoming: { nick: string }[]; outgoing: { nick: string }[]; blocked: { nick: string }[] }
interface Product { sku: string; features: string[]; kind: 'non_consumable' | 'subscription' }
interface Catalog { free: string[]; products: Product[]; enforced?: boolean; test_purchases?: boolean }
interface Ent { sku: string; source: string; granted_at: string; expires_at?: string }

let token: string | null = get<string | null>(K.token, null)
let account: Account | null = null
const uid = () => Math.random().toString(36).slice(2, 10)
/** Muted chats — the server keeps it (no pushes from them); here only a copy so banners stay quiet too */
const muted = new Set<string>()
const syncMuted = (c: Conv) => { if (c.muted_until && Date.parse(c.muted_until) > Date.now()) muted.add(c.id); else muted.delete(c.id) }

// ---------------- requests and human errors ----------------
interface Res<T> { status: number; body: T & { error?: string; code?: string } }
async function api<T = any>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<Res<T>> {
  const headers = new Headers(init.headers)
  if (token) headers.set('authorization', `Bearer ${token}`)
  if (init.json !== undefined) headers.set('content-type', 'application/json')
  try {
    const res = await fetch(path, { ...init, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body })
    return { status: res.status, body: await res.json().catch(() => ({})) as Res<T>['body'] }
  } catch {
    return { status: 0, body: { code: 'network' } as Res<T>['body'] }
  }
}
/** Server codes → words a person understands. The raw text — only with ?dev=1 */
const HUMAN: Record<string, string> = {
  network: 'No connection — check the internet and try again',
  rate_limited: 'Too many attempts — wait a minute and try again',
  not_friends: 'You can message only your friends',
  not_found: 'Not found',
  taken: 'This nick is already taken',
  invalid: 'Something is off with what you entered',
  no_nick: 'Choose a nick first',
  used: 'Already sent',
  unauthorized: 'You were signed out — open the app again',
  too_large: 'The file is too big',
  duration: 'The recording is too long',
  unsupported: 'This file type is not supported',
  not_media: 'The recording has no sound',
  self: 'That is you',
  forbidden: 'Only the group owner can do that',
  too_many: 'A group can have up to 50 people',
  not_configured: 'Purchases are not available yet',
  mismatch: 'The purchase did not match — try again',
  exhausted: 'This promo code has run out',
}
function human(r: Res<unknown>, fallback = 'Something went wrong — try again'): string {
  const code = r.body?.code ?? (r.status === 0 ? 'network' : '')
  const text = HUMAN[code] ?? (r.status >= 500 ? 'Server problem — try again in a moment' : fallback)
  return DEV ? `${text} [${code || r.status}: ${r.body?.error ?? ''}]` : text
}

let catalog: Catalog = { free: [], products: [] }
let features = new Set<string>()
let ents: Ent[] = []
async function loadRights() {
  const [c, e] = await Promise.all([api<Catalog>('/api/v2/catalog'), api<{ features: string[]; entitlements: Ent[] }>('/api/v2/me/entitlements')])
  if (c.status === 200) catalog = c.body
  if (e.status === 200) { features = new Set(e.body.features); ents = e.body.entitlements }
}
/** Media and posters need the token (only chat members see them): into <img>/<audio>/<video> via a blob */
const blobCache = new Map<string, Promise<string>>()
const authedUrl = (url: string) => {
  if (!blobCache.has(url)) {
    const p = fetch(url, { headers: { authorization: `Bearer ${token}` } }).then((r) => (r.ok ? r.blob() : Promise.reject(new Error(String(r.status))))).then((b) => URL.createObjectURL(b))
    p.catch(() => blobCache.delete(url)) // a failure is not cached: next time try again
    blobCache.set(url, p)
  }
  return blobCache.get(url)!
}

// ---------------- markup helpers ----------------
type Child = Node | string | null | undefined | false
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, any> = {}, ...kids: (Child | Child[])[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false || v === null) continue
    if (k.startsWith('on')) (el as any)[k.toLowerCase()] = v
    else if (k === 'class') el.className = v
    else if (k === 'style') el.setAttribute('style', v)
    else if (k.startsWith('data-') || k.startsWith('aria-') || k === 'role') el.setAttribute(k, String(v))
    else (el as any)[k] = v
  }
  for (const c of kids.flat()) if (c) el.append(c)
  return el
}

/** Line icons (24×24, stroke = text color): one set for the whole app, no emoji as controls */
const ICONS: Record<string, string> = {
  chats: '<path d="M20.5 11.5a8 8 0 0 1-11.7 7.1L4 20l1.3-4.4a8 8 0 1 1 15.2-4.1z"/>',
  contacts: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.6 3.4-5.5 6.5-5.5s5.7 1.9 6.5 5.5"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8"/><path d="M18.4 14.6c1.6.9 2.6 2.7 3.1 5.4"/>',
  profile: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1-4.4 4.2-6.5 8-6.5s7 2.1 8 6.5"/>',
  back: '<path d="M15 4.5 7.5 12l7.5 7.5"/>',
  more: '<circle cx="5" cy="12" r="1.4" fill="currentColor"/><circle cx="12" cy="12" r="1.4" fill="currentColor"/><circle cx="19" cy="12" r="1.4" fill="currentColor"/>',
  send: '<path d="M4.5 11.8 20 4.5l-5.6 15.4-3-6.5z"/><path d="m11.4 13.4 8.6-8.9"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/>',
  note: '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="3.2" fill="currentColor"/>',
  holo: '<ellipse cx="12" cy="19.5" rx="7" ry="1.8"/><path d="M8 19 10 7.5M16 19 14 7.5" opacity=".6"/><circle cx="12" cy="6.8" r="2.4"/><path d="M9.3 15.5c.4-2.6 1.4-4.3 2.7-4.3s2.3 1.7 2.7 4.3"/>',
  check: '<path d="m4.5 12.5 4.5 4.5L19.5 6.5"/>',
  checks: '<path d="m1.8 12.6 4.4 4.4 9.6-10.5"/><path d="m10.8 16 1 1 9.6-10.5"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.3-4.3"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  compose: '<path d="M4 20h4.2L19.5 8.7a2.1 2.1 0 0 0-3-3L5 17v3z"/><path d="m14.5 7.7 3 3"/>',
  play: '<path d="M8 5.5v13l10.5-6.5z" fill="currentColor"/>',
  pause: '<rect x="7" y="5.5" width="3.5" height="13" rx="1" fill="currentColor"/><rect x="13.5" y="5.5" width="3.5" height="13" rx="1" fill="currentColor"/>',
  stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor"/>',
  reply: '<path d="M10 8 4 13l6 5"/><path d="M4 13h9a7 7 0 0 1 7 7"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  flag: '<path d="M5 21V4M5 4h11l-2 4 2 4H5"/>',
  block: '<circle cx="12" cy="12" r="8.5"/><path d="m6 6 12 12"/>',
  bellOff: '<path d="M6 8a6 6 0 0 1 9.7-4.7M18 11v3l2 3H8M4 4l16 16"/><path d="M10 20a2 2 0 0 0 4 0"/>',
  bell: '<path d="M6 9a6 6 0 0 1 12 0v4l2 3H4l2-3z"/><path d="M10 19a2 2 0 0 0 4 0"/>',
  group: '<circle cx="8" cy="9" r="3"/><circle cx="16" cy="9" r="3"/><path d="M2.5 19c.7-3 2.8-4.5 5.5-4.5s4.8 1.5 5.5 4.5M13 15c.9-.4 1.9-.5 3-.5 2.7 0 4.8 1.5 5.5 4.5"/>',
  userPlus: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.6 3.4-5.5 6.5-5.5s5.7 1.9 6.5 5.5M19 8v6M16 11h6"/>',
  share: '<path d="M12 15V3M7.5 7.5 12 3l4.5 4.5"/><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"/>',
  gift: '<rect x="3.5" y="8" width="17" height="4.5" rx="1"/><path d="M5 12.5V20h14v-7.5M12 8v12M12 8c-2-3.5-6-3.5-6-1.5S9 8 12 8zM12 8c2-3.5 6-3.5 6-1.5S15 8 12 8z"/>',
  phone: '<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/>',
  lock: '<rect x="5" y="10.5" width="14" height="10" rx="2"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/>',
  star: '<path d="m12 3.5 2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/>',
  ticket: '<path d="M4 7h16v3a2 2 0 0 0 0 4v3H4v-3a2 2 0 0 0 0-4z"/><path d="M14 7v10" stroke-dasharray="2 2"/>',
  chevron: '<path d="m9 5 7 7-7 7"/>',
  info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.5M12 7.5v.5"/>',
  camera: '<path d="M4 8h3l2-2.5h6L17 8h3v11H4z"/><circle cx="12" cy="13.2" r="3.6"/>',
  spark: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6"/>',
  forward: '<path d="M14 8l6 5-6 5"/><path d="M20 13h-9a7 7 0 0 0-7 7"/>',
  flip: '<path d="M4 8h3l2-2.5h6L17 8h3v11H4z"/><path d="M9 13a3 3 0 0 1 5.2-2M15 13a3 3 0 0 1-5.2 2"/><path d="m14 9.5.4 1.6-1.6.3M10 16.5l-.4-1.6 1.6-.3"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  pencil: '<path d="M4 20h4L19 9a2.1 2.1 0 0 0-3-3L5 17z"/>',
  image: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><circle cx="9" cy="10" r="1.8"/><path d="m4 18 5-5 4 4 3-3 4 4"/>',
}
function icon(name: keyof typeof ICONS | string, cls = ''): HTMLElement {
  const s = h('span', { class: `ic ${cls}`.trim(), 'aria-hidden': 'true' })
  s.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${ICONS[name] ?? ''}</svg>` // static markup only
  return s
}
/** A round icon button with a spoken label (44×44 at least) */
const iconBtn = (name: string, label: string, onClick: (e: Event) => void, cls = '') =>
  h('button', { class: `icon ${cls}`.trim(), type: 'button', 'aria-label': label, title: label, onClick }, icon(name))

/**
 * Avatar: one of ten distinct gradients chosen by the name (the same person — the same color on every screen; two
 * similar nicks still differ), two LETTERS (digits make poor initials: "anna_9ppu" → AN, "max.k" → MK)
 */
const hue = (s: string) => { let x = 7; for (const ch of s) x = (x * 31 + ch.charCodeAt(0)) >>> 0; return x % 360 }
const PALETTE: [string, string][] = [
  ['#3b82f6', '#1e40af'], ['#ec4899', '#9d174d'], ['#10b981', '#065f46'], ['#f59e0b', '#b45309'], ['#8b5cf6', '#5b21b6'],
  ['#ef4444', '#991b1b'], ['#06b6d4', '#155e75'], ['#84cc16', '#3f6212'], ['#f97316', '#9a3412'], ['#6366f1', '#3730a3'],
]
const paletteOf = (s: string) => { let x = 2166136261; for (const ch of s) { x ^= ch.charCodeAt(0); x = Math.imul(x, 16777619) >>> 0 } return PALETTE[x % PALETTE.length] }
function initials(name: string) {
  const clean = name.replace(/^@/, '')
  const parts = clean.split(/[_.\s-]+/).filter(Boolean)
  const letters = (s: string) => s.replace(/[^\p{L}]/gu, '')
  const first = letters(parts[0] ?? '') || letters(clean)
  const second = parts.slice(1).find((x) => /^\p{L}/u.test(x)) // a later part that starts with a letter
  return ((first[0] ?? '?') + (second?.[0] ?? first[1] ?? '')).toUpperCase()
}
function avatar(name: string | null, size = 44, group = false): HTMLElement {
  const n = (name ?? '?').replace(/^@/, '')
  const [c1, c2] = paletteOf(n)
  return h('span', { class: `ava${group ? ' group' : ''}`, 'aria-hidden': 'true', style: `--c1:${c1};--c2:${c2};--s:${size}px` }, group ? icon('group') : initials(n))
}

// ---------------- time ----------------
const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString()
function listTime(iso: string) {
  const d = new Date(iso), now = new Date(), y = new Date(now.getTime() - 86400_000)
  if (sameDay(d, now)) return fmtTime(iso)
  if (sameDay(d, y)) return 'Yesterday'
  if (now.getTime() - d.getTime() < 6 * 86400_000) return d.toLocaleDateString([], { weekday: 'short' })
  return d.toLocaleDateString([], { day: 'numeric', month: 'short', ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) })
}
function dayLabel(iso: string) {
  const d = new Date(iso), now = new Date()
  if (sameDay(d, now)) return 'Today'
  if (sameDay(d, new Date(now.getTime() - 86400_000))) return 'Yesterday'
  return d.toLocaleDateString([], { day: 'numeric', month: 'long', ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) })
}
const mmss = (ms: number) => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` }

// ---------------- screens, banners, dialogs ----------------
const root = document.getElementById('app')!
type Screen = 'welcome' | 'chats' | 'chat' | 'contacts' | 'profile' | 'store' | 'other'
let screen: Screen = 'other'
let openChat: string | null = null
let leaveScreen: (() => void) | null = null
function mount(s: Screen, ...kids: Child[]) {
  stopRecording(false)
  leaveScreen?.()
  leaveScreen = null
  // An event re-renders the screen the person is on (a new message, a friend accepted): that must not close the dialog
  // or menu they are looking at, nor wipe the notice that just appeared. Only going to ANOTHER screen clears them —
  // a notice belongs to the screen it was about (an error is never carried over)
  if (s !== screen) {
    closeOverlay()
    if (bannerKind === 'error' || Date.now() - bannerAt > 1500) hideBanner()
  }
  screen = s
  if (s !== 'chat') openChat = null
  root.replaceChildren(...kids.filter(Boolean) as Node[])
}
const top = (title: Child, back?: () => void, ...right: Child[]) =>
  h('header', { class: 'top' }, back ? iconBtn('back', 'Back', back, 'back') : null, typeof title === 'string' ? h('h2', {}, title) : title, h('div', { class: 'top-actions' }, ...right))

/** Banner at the top (like the system ones): never covers the composer, the tab bar or a button */
let bannerTimer = 0
let bannerAt = 0
let bannerKind: 'error' | 'info' = 'info'
function banner(text: string, opts: { action?: { label: string; run: () => void }; kind?: 'error' | 'info'; ms?: number } = {}) {
  const el = document.getElementById('toast')!
  el.className = `toast${opts.kind === 'error' ? ' error' : ''}`
  el.replaceChildren(h('span', {}, text), ...(opts.action ? [h('button', { type: 'button', onClick: () => { hideBanner(); opts.action!.run() } }, opts.action.label)] : []))
  el.hidden = false
  bannerAt = Date.now()
  bannerKind = opts.kind ?? 'info'
  clearTimeout(bannerTimer)
  bannerTimer = window.setTimeout(hideBanner, opts.ms ?? (opts.action ? 6000 : 3500))
}
function hideBanner() { const el = document.getElementById('toast'); if (el) el.hidden = true; clearTimeout(bannerTimer) }
const failed = (r: Res<unknown>, fallback?: string) => banner(human(r, fallback), { kind: 'error' })

/** Modal layer: one at a time (a dialog or an action sheet); Esc and the backdrop close it */
let overlayClose: (() => void) | null = null
function closeOverlay() { overlayClose?.(); overlayClose = null }
function openOverlay(content: HTMLElement, label: string, onCancel: () => void) {
  closeOverlay()
  const back = h('div', { class: 'overlay', role: 'presentation' })
  const box = h('div', { class: `${content.className} sheet-box`, role: 'dialog', 'aria-modal': 'true', 'aria-label': label })
  box.append(...content.childNodes)
  back.append(box)
  const prevFocus = document.activeElement as HTMLElement | null
  const close = () => { back.remove(); document.removeEventListener('keydown', onKey); prevFocus?.focus?.() }
  const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { closeOverlay(); onCancel() } }
  back.onclick = (e) => { if (e.target === back) { closeOverlay(); onCancel() } }
  document.addEventListener('keydown', onKey)
  document.body.append(back)
  overlayClose = close
  requestAnimationFrame(() => box.querySelector<HTMLElement>('button, input')?.focus())
}
/** A real confirmation (instead of "tap again"): title, consequence, the dangerous button in red */
function confirmDialog(o: { title: string; text?: string; ok: string; danger?: boolean }): Promise<boolean> {
  return new Promise((done) => {
    const finish = (v: boolean) => { closeOverlay(); done(v) }
    openOverlay(h('div', { class: 'dialog' },
      h('h3', {}, o.title), o.text ? h('p', {}, o.text) : null,
      h('div', { class: 'dialog-actions' },
        h('button', { type: 'button', onClick: () => finish(false) }, 'Cancel'),
        h('button', { type: 'button', class: o.danger ? 'danger-fill' : 'primary', 'data-confirm': '1', onClick: () => finish(true) }, o.ok))), o.title, () => done(false))
  })
}
interface SheetItem { label: string; icon?: string; danger?: boolean; run: () => void }
/** Action sheet from the bottom (long press on a message, ⋯ menus) */
function actionSheet(title: string | null, items: SheetItem[]) {
  openOverlay(h('div', { class: 'action-sheet' },
    title ? h('p', { class: 'as-title' }, title) : null,
    ...items.map((it) => h('button', { type: 'button', class: `as-item${it.danger ? ' danger' : ''}`, onClick: () => { closeOverlay(); it.run() } }, it.icon ? icon(it.icon) : null, h('span', {}, it.label))),
    h('button', { type: 'button', class: 'as-item cancel', onClick: () => closeOverlay() }, 'Cancel')), title ?? 'Actions', () => {})
}

async function copyText(text: string, done = 'Copied') {
  try { await navigator.clipboard.writeText(text); banner(done) } catch { banner(text) }
}
/** System share sheet (native app: UIActivityViewController / Intent.ACTION_SEND); without it — copy */
async function share(text: string, url: string) {
  if (navigator.share) { try { await navigator.share({ title: 'HOLO', text, url }); return } catch { /* cancelled */ } }
  await copyText(`${text} ${url}`, 'Invite copied — paste it into any chat')
}
const referralLink = () => `${location.origin}/emu.html?ref=${account?.referral_code ?? ''}`
const INVITE_TEXT = 'Join me on HOLO — we send each other holograms. Sign up with my link and we both get 7 days of Pro:'

const featureName = (f: string) => {
  const [k, id] = f.split(':')
  return k === 'quality' ? `${t(`quality.${id}` as I18nKey)} quality` : t(`effect.${id}` as I18nKey)
}
const convTitle = (c: Conv) => (c.kind === 'group' ? c.title ?? 'Group' : `@${c.peer}`)

// ---------------- first launch: welcome → nick (the account is created silently) ----------------
async function boot() {
  if (!token) {
    mount('welcome', h('div', { class: 'welcome' }, holoDemo(), h('p', { class: 'hint center' }, 'Setting things up…')))
    const ref = Q.get('ref') ?? undefined
    let r = await api<{ token: string }>('/api/v2/accounts', { method: 'POST', json: ref ? { referral_code: ref } : {} })
    if (r.status === 422 && ref) r = await api('/api/v2/accounts', { method: 'POST', json: {} }) // a wrong invite code must not block the start
    if (r.status !== 201) {
      mount('welcome', h('div', { class: 'welcome' }, holoDemo(), h('p', { class: 'error center' }, human(r)), h('button', { class: 'primary wide', type: 'button', onClick: () => void boot() }, 'Try again')))
      return
    }
    token = r.body.token
    put(K.token, token)
  }
  const me = await api<Account>('/api/v2/me')
  if (me.status === 401) { localStorage.removeItem(K.token); token = null; return void boot() } // the server forgot the account (different storage)
  if (me.status !== 200) {
    mount('welcome', h('div', { class: 'welcome' }, holoDemo(), h('p', { class: 'error center' }, human(me)), h('button', { class: 'primary wide', type: 'button', onClick: () => void boot() }, 'Try again')))
    return
  }
  account = me.body
  put(K.account, account)
  void loadRights()
  if (!account.nick) return welcome()
  void listen()
  void chats()
  void followInvite()
}

/**
 * An invite link (?ref=<code>). It must not act on its own — any page can link here with someone's code — so the app
 * shows who invites and asks first. On "Add": an account created from this very invitation becomes friends at once;
 * an existing one sends a request (the server decides, api-social.ts). New accounts also get the referral bonus.
 */
async function followInvite() {
  const code = Q.get('ref')
  if (!code || code === account?.referral_code) return
  const who = await api<{ nick?: string; friends?: boolean }>(`/api/v2/invites/${encodeURIComponent(code)}`)
  if (who.status !== 200 || !who.body.nick) return
  const nick = who.body.nick
  if (who.body.friends) return banner(`You and @${nick} are already friends`, { action: { label: 'Message', run: () => void openDirect(nick) } })
  const ok = await confirmDialog({ title: `@${nick} invites you`, text: 'Add them as a friend? You can message each other and send holograms.', ok: 'Add friend' })
  if (!ok) return
  const r = await api<{ nick?: string; state?: string }>('/api/v2/friends', { method: 'POST', json: { code } })
  if (r.status === 200 && r.body.nick) banner(`You and @${r.body.nick} are friends now`, { action: { label: 'Say hi', run: () => void openDirect(r.body.nick!) } })
  else if (r.status === 201 && r.body.nick) banner(`Friend request sent to @${r.body.nick}`)
  else banner(human(r), { kind: 'error' })
}

/** A public demo hologram (HOLO_DEMO_TOKEN on the server) — the real thing on the welcome screen, before any signup */
let demoToken: string | null | undefined
async function loadDemo(): Promise<string | null> {
  if (demoToken === undefined) demoToken = (await api<{ token: string | null }>('/api/v1/demo')).body.token ?? null
  return demoToken
}
/**
 * A real hologram loop for the welcome screen: the demo's atlas (COLOR | ALPHA | DEPTH) is cut out frame by frame on a
 * small canvas — the person without the room, glowing over a projector light. Muted; nothing heavier than a 2D canvas.
 * Without a demo — the drawn figure.
 */
function liveDemo(): HTMLElement {
  const box = h('div', { class: 'live-demo', 'aria-hidden': 'true' }, holoDemo())
  void loadDemo().then(async (token) => {
    if (!token || !box.isConnected) return
    const res = await fetch(`/api/v1/bundles/${token}/atlas.mp4`).catch(() => undefined)
    if (!res?.ok || !box.isConnected) return
    const url = URL.createObjectURL(await res.blob())
    const v = h('video', { muted: true, loop: true, playsInline: true, autoplay: true, src: url }) as HTMLVideoElement
    const W = 180, H = Math.round((W * TILE_HEIGHT) / TILE_WIDTH)
    const canvas = h('canvas', { width: W, height: H, class: 'live-canvas' }) as HTMLCanvasElement
    const work = document.createElement('canvas'); work.width = W * 2; work.height = H
    const wc = work.getContext('2d', { willReadFrequently: true })!
    const cc = canvas.getContext('2d')!
    const out = cc.createImageData(W, H)
    const draw = () => {
      if (!box.isConnected) { v.pause(); URL.revokeObjectURL(url); return }
      if (v.readyState >= 2) {
        // color and alpha tiles side by side, scaled down; alpha → transparency
        wc.drawImage(v, 0, 0, TILE_WIDTH * 2, TILE_HEIGHT, 0, 0, W * 2, H)
        const px = wc.getImageData(0, 0, W * 2, H).data
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          const o = (y * W + x) * 4, c = (y * W * 2 + x) * 4, a = (y * W * 2 + W + x) * 4
          out.data[o] = px[c]; out.data[o + 1] = px[c + 1]; out.data[o + 2] = px[c + 2]; out.data[o + 3] = px[a]
        }
        cc.putImageData(out, 0, 0)
      }
      requestAnimationFrame(draw)
    }
    v.onplaying = () => { box.replaceChildren(canvas, h('span', { class: 'live-light' })); box.classList.add('real') }
    void v.play().catch(() => {})
    requestAnimationFrame(draw)
  })
  return box
}

/** A small looping hologram: shows in one glance what the app does */
function holoDemo(): HTMLElement {
  const d = h('div', { class: 'holo-demo', 'aria-hidden': 'true' })
  d.innerHTML = `<svg viewBox="0 0 160 200"><defs>
    <linearGradient id="hg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#bff1ff"/><stop offset="1" stop-color="#3fb7ff" stop-opacity=".25"/></linearGradient>
    <radialGradient id="pd"><stop offset="0" stop-color="#9fe6ff"/><stop offset="1" stop-color="#5ec8ff" stop-opacity="0"/></radialGradient>
    <pattern id="sl" width="4" height="4" patternUnits="userSpaceOnUse"><rect width="4" height="2" fill="#000" opacity=".22"/></pattern></defs>
    <path class="cone" d="M48 182 L66 70 L94 70 L112 182 Z" fill="#5ec8ff" opacity=".10"/>
    <g class="fig"><ellipse cx="80" cy="54" rx="15" ry="18" fill="url(#hg)"/><path d="M74 70h12v12h-12z" fill="url(#hg)"/>
    <path d="M40 152c1-24 8-42 22-48 6-3 11-4 18-4s12 1 18 4c14 6 21 24 22 48z" fill="url(#hg)"/>
    <rect x="44" y="36" width="72" height="116" fill="url(#sl)"/></g>
    <ellipse cx="80" cy="184" rx="44" ry="9" fill="url(#pd)"/><ellipse cx="80" cy="184" rx="30" ry="5" fill="none" stroke="#9fe6ff" stroke-width="1.5"/></svg>`
  return d
}

function welcome() {
  const tryIt = h('button', { class: 'wide', type: 'button', hidden: true, onClick: () => { if (demoToken) view({ id: 'demo', status: 'ready', token: demoToken }) } }, icon('holo'), 'See it in your room')
  void loadDemo().then((t) => { tryIt.hidden = !t })
  mount('welcome', h('div', { class: 'welcome' },
    liveDemo(),
    h('h1', {}, 'Send yourself as a hologram'),
    h('p', { class: 'lead' }, 'Record a short video — your friend sees you standing right in their room. Plus chats, voice and video notes.'),
    h('button', { class: 'primary wide', type: 'button', onClick: () => nickScreen() }, 'Get started'),
    tryIt,
    h('button', { class: 'link', type: 'button', onClick: () => claimScreen() }, 'I already have an account')))
}

const NICK_RE = /^[a-z0-9_.]{3,20}$/
/**
 * Nick field with "@" and a live check before pressing anything. mode "new" — choosing your nick: ok when it is free;
 * mode "find" — adding a friend: ok when such a person exists.
 */
function nickField(onState: (nick: string, ok: boolean) => void, mode: 'new' | 'find' = 'new', placeholder = 'yournick') {
  const input = h('input', { placeholder, autocapitalize: 'off', autocomplete: 'off', spellcheck: false, maxLength: 20, 'aria-describedby': 'nick-state', inputMode: 'text' })
  const state = h('p', { class: 'field-state', id: 'nick-state', 'aria-live': 'polite' }, '3–20 characters: a–z, 0–9, _ and .')
  let seq = 0, timer = 0
  input.oninput = () => {
    const v = input.value.trim().toLowerCase().replace(/^@/, '')
    if (input.value !== v) input.value = v
    clearTimeout(timer)
    const my = ++seq
    onState(v, false)
    if (!v) { state.className = 'field-state'; state.textContent = '3–20 characters: a–z, 0–9, _ and .'; return }
    if (!NICK_RE.test(v)) { state.className = 'field-state bad'; state.textContent = v.length < 3 ? 'At least 3 characters' : 'Only a–z, 0–9, _ and .'; return }
    state.className = 'field-state'; state.textContent = 'Checking…'
    timer = window.setTimeout(async () => {
      // one answer for both questions, always 200: a free nick is not an error (no 404 noise in logs and analytics)
      const r = await api<{ available: boolean; found: boolean; invite_only?: boolean }>(`/api/v2/nicks/${encodeURIComponent(v)}`)
      if (my !== seq) return
      if (r.status !== 200) { state.className = 'field-state bad'; state.textContent = human(r); return onState(v, false) }
      const self = v === account?.nick
      const ok = mode === 'new' ? r.body.available : r.body.found && !self && !r.body.invite_only
      state.className = `field-state ${ok ? 'good' : 'bad'}`
      state.textContent = mode === 'new'
        ? (r.body.available ? `@${v} is available` : `@${v} is taken`)
        : self ? 'That is you'
          : !r.body.found ? `No one with the nick @${v}`
            : r.body.invite_only ? `@${v} adds friends only by invite link — ask them for theirs` : `@${v} found`
      onState(v, ok)
    }, 300)
  }
  return { el: h('div', { class: 'nick-field' }, h('span', { class: 'at' }, '@'), input), input, state }
}

function nickScreen() {
  let nick = '', ok = false
  const btn = h('button', { class: 'primary wide', type: 'button', disabled: true }, 'Continue')
  const f = nickField((n, good) => { nick = n; ok = good; btn.disabled = !good })
  const save = async () => {
    if (!ok) return
    btn.disabled = true
    const r = await api<{ nick?: string }>('/api/v2/me', { method: 'PATCH', json: { nick } })
    if (r.status !== 200) { btn.disabled = false; f.state.className = 'field-state bad'; f.state.textContent = human(r); return }
    account!.nick = r.body.nick!
    put(K.account, account)
    void listen()
    await chats()
    void followInvite()
  }
  btn.onclick = () => void save()
  f.input.onkeydown = (e) => { if (e.key === 'Enter') void save() }
  mount('welcome', top('', () => welcome()), h('div', { class: 'body narrow' },
    h('h1', { class: 'screen-title' }, 'Pick a nickname'),
    h('p', { class: 'lead' }, 'Friends find you by it. No phone number, no email.'),
    f.el, f.state, btn))
  f.input.focus()
}

function claimScreen() {
  const code = h('input', { class: 'code-input', placeholder: 'abcde12345', autocapitalize: 'off', autocomplete: 'one-time-code', spellcheck: false, maxLength: 10, 'aria-label': 'Code from your old phone' })
  const btn = h('button', { class: 'primary wide', type: 'button', disabled: true }, 'Sign in')
  code.oninput = () => { code.value = code.value.toLowerCase().replace(/[^a-z0-9]/g, ''); btn.disabled = code.value.length !== 10 }
  btn.onclick = async () => {
    btn.disabled = true
    const r = await api<{ token?: string }>('/api/v2/accounts/claim', { method: 'POST', json: { code: code.value } })
    if (r.status !== 200) { btn.disabled = false; return banner(r.status === 404 ? 'The code did not match or has expired — get a new one on your old phone' : human(r), { kind: 'error' }) }
    // the placeholder account of this device (no nick yet) is not needed: delete it, switch to the transferred one
    await api('/api/v2/me', { method: 'DELETE', json: { confirm: true } })
    token = r.body.token!
    put(K.token, token)
    void boot()
  }
  mount('welcome', top('', () => welcome()), h('div', { class: 'body narrow' },
    h('h1', { class: 'screen-title' }, 'Move your account here'),
    h('ol', { class: 'steps' }, h('li', {}, 'On your old phone open Profile → Move to another phone'), h('li', {}, 'Enter the 10-character code here')),
    code, btn,
    h('p', { class: 'hint' }, 'Your chats and purchases come with you. The old phone will be signed out.')))
  code.focus()
}

// ---------------- events: long polling ----------------
let listening = false
let incomingCount = 0
const justAccepted = new Set<string>()
async function listen() {
  if (listening) return
  listening = true
  let cursor = (await api<{ cursor: string }>('/api/v2/events')).body.cursor
  for (;;) {
    const r = await api<{ cursor: string; events: { type: string; data: any }[]; reset: boolean }>(`/api/v2/events?after=${encodeURIComponent(cursor)}`)
    if (r.status !== 200) { await new Promise((res) => setTimeout(res, 3000)); continue }
    cursor = r.body.cursor
    if (r.body.reset) { refresh(); continue }
    for (const e of r.body.events) { try { onEvent(e.type, e.data) } catch (x) { console.error(x) } }
  }
}
function onEvent(type: string, d: any) {
  if (type === 'message.new') {
    const m = d.message as Message
    if ((screen === 'chat' && openChat === d.conversation_id) || loading?.id === d.conversation_id) { appendMessage(m); return }
    if (screen === 'chats') void chats()
    else if (m.author !== account?.nick && !muted.has(d.conversation_id) && !quiet()) banner(`@${m.author}: ${preview(m)}`, { action: { label: 'Open', run: () => void chat(d.conversation_id) } })
  } else if (type === 'message.edited') {
    if (screen === 'chat' && openChat === d.conversation_id) updateMessage(d.message)
    else if (screen === 'chats') void chats()
  } else if (type === 'message.reaction') {
    if (screen === 'chat' && openChat === d.conversation_id) { const m = renderedMsgs.find((x) => x.id === d.message_id); if (m) updateMessage({ ...m, reactions: d.reactions }) }
  } else if (type === 'holo.opened') {
    if (screen === 'chat' && openChat === d.conversation_id) void chat(d.conversation_id, true)
    else if (screen === 'chats') void chats()
  } else if (type === 'message.deleted') {
    if (screen === 'chat' && openChat === d.conversation_id) markDeleted(d.message_id)
    else if (screen === 'chats') void chats()
  } else if (type === 'read') {
    if (screen === 'chat' && openChat === d.conversation_id) onRead(d.nick, d.message_id)
    else if (screen === 'chats') void chats()
  } else if (type === 'conversation.updated') {
    if (screen === 'chats') void chats()
    else if (screen === 'chat' && openChat === d.conversation_id) void chat(d.conversation_id, true)
  } else if (type === 'typing') {
    if (screen === 'chat' && openChat === d.conversation_id) showTyping(d.nick)
  } else if (type === 'holo.ready' || type === 'holo.failed') {
    if (screen === 'chat' && openChat === d.conversation_id) void chat(d.conversation_id, true)
    else if (screen === 'chats') void chats()
  } else if (type === 'friend.request') {
    updateBadge()
    if (screen === 'contacts') void contacts()
    else banner(`@${d.nick} wants to be friends`, { action: { label: 'View', run: () => void contacts() } })
  } else if (type === 'friend.accepted') {
    const other = (d.nicks as string[]).find((n) => n !== account?.nick)
    updateBadge()
    if (screen === 'contacts') void contacts()
    // the one who sent the request learns it was accepted; whoever made the friendship (accepted a request, followed an
    // invite) already knows — the server says who did it
    const mine = d.by === account?.nick
    if (other) justAccepted.delete(other)
    if (other && !mine) banner(`@${other} accepted your request — you are friends now`, { action: { label: 'Message', run: () => void openDirect(other) } })
  } else if (type === 'friend.removed') {
    updateBadge()
    if (screen === 'contacts') void contacts()
  }
}
function refresh() {
  if (screen === 'chats') void chats()
  else if (screen === 'chat' && openChat) void chat(openChat, true)
  else if (screen === 'contacts') void contacts()
}
async function updateBadge() {
  const f = await api<Friends>('/api/v2/friends')
  incomingCount = f.body.incoming?.length ?? 0
  const b = document.querySelector<HTMLElement>('.tabs [data-tab=contacts] .tab-badge')
  if (b) { b.textContent = String(incomingCount); b.hidden = !incomingCount }
}

// ---------------- tabs ----------------
type Tab = 'chats' | 'contacts' | 'profile'
const TABS: [Tab, string, string, () => void][] = [['chats', 'Chats', 'chats', () => void chats()], ['contacts', 'Contacts', 'contacts', () => void contacts()], ['profile', 'Profile', 'profile', () => void profile()]]
const tabsEl = (on: Tab) => h('nav', { class: 'tabs', 'aria-label': 'Sections' },
  ...TABS.map(([id, label, ic, go]) => {
    const b = h('button', { type: 'button', class: id === on ? 'on' : '', onClick: go, 'aria-current': id === on ? 'page' : undefined, 'data-tab': id },
      h('span', { class: 'tab-ic' }, icon(ic), id === 'contacts' ? h('span', { class: 'tab-badge', hidden: !incomingCount, 'aria-label': 'requests' }, String(incomingCount)) : null),
      h('span', { class: 'tab-label' }, label))
    return b
  }))

const preview = (m: Message): string => m.deleted ? 'Message deleted' : m.kind === 'text' ? m.body! : m.kind === 'voice' ? 'Voice message' : m.kind === 'video_note' ? 'Video message' : 'Hologram'
/** Own holo: who opened it — "Opened 08:31" in a one-to-one chat, "Opened by 2 of 3" in a group, or not yet */
function openedText(hl: HoloView, group: boolean): string | null {
  const o = hl.opened
  if (!o || hl.status !== 'ready') return null
  if (!o.count) return 'Not opened yet'
  if (group || o.of > 1) return o.count >= o.of ? 'Opened by everyone' : `Opened by ${o.count} of ${o.of}`
  return o.at ? `Opened ${fmtTime(o.at)}` : 'Opened'
}

// ---------------- chat list ----------------
let chatFilter = ''
async function chats() {
  const r = await api<{ conversations: Conv[] }>('/api/v2/conversations')
  if (r.status !== 200 && r.status !== 0) return failed(r)
  const all = r.body.conversations ?? []
  all.forEach(syncMuted)
  const search = h('input', { type: 'search', class: 'search', placeholder: 'Search chats', value: chatFilter, 'aria-label': 'Search chats' })
  const list = h('div', { class: 'list', role: 'list' })
  const render = () => {
    const q = chatFilter.trim().toLowerCase()
    const shown = all.filter((c) => !q || convTitle(c).toLowerCase().includes(q))
    list.replaceChildren(...shown.map(chatRow))
    if (all.length && !shown.length) list.append(h('p', { class: 'empty small' }, `No chats with "${chatFilter}"`))
  }
  search.oninput = () => { chatFilter = search.value; render() }
  render()
  const empty = h('div', { class: 'empty-state' },
    holoDemo(),
    h('h3', {}, 'No chats yet'),
    h('p', {}, 'Add a friend by nick — or record your first hologram and send it as a link.'),
    h('div', { class: 'row' },
      h('button', { type: 'button', class: 'primary', onClick: () => void contacts(true) }, icon('userPlus'), 'Add a friend'),
      h('button', { type: 'button', onClick: () => recordHolo() }, icon('holo'), 'Record a hologram')))
  mount('chats',
    top('Chats', undefined, iconBtn('compose', 'New chat', () => newChatMenu())),
    h('div', { class: 'screen-wrap' },
      h('div', { class: 'body list-body' }, all.length ? [search, list] : empty),
      all.length ? h('button', { class: 'fab', type: 'button', 'aria-label': 'Record a hologram', onClick: () => recordHolo() }, icon('holo'), h('span', {}, 'Hologram')) : null),
    tabsEl('chats'))
  void updateBadge()
}

function readByOthers(c: Conv, m: Message): boolean {
  const others = c.members.filter((x) => x.nick !== account?.nick)
  return others.length > 0 && others.every((x) => x.last_read && x.last_read >= m.id)
}
function chatRow(c: Conv): HTMLElement {
  const m = c.last_message
  const mine = m && m.author === account?.nick
  const pre = m ? (c.kind === 'group' && !mine ? `@${m.author}: ` : '') : ''
  const holoPrev = m && !m.deleted && m.kind === 'holo'
  const opened = holoPrev && mine ? openedText(m!.holo!, c.kind === 'group') : null
  return h('button', { type: 'button', class: `row-item${c.unread ? ' unread' : ''}`, role: 'listitem', onClick: () => void chat(c.id), 'data-chat': c.id },
    avatar(c.kind === 'group' ? convTitle(c) : c.peer ?? '?', 52, c.kind === 'group'),
    h('span', { class: 'ri-main' },
      h('span', { class: 'ri-top' }, c.kind === 'group' ? icon('group', 'title-ic') : null, h('span', { class: 'ri-name' }, convTitle(c)), muted.has(c.id) ? icon('bellOff', 'muted-ic') : null, h('span', { class: 'ri-time' }, m ? listTime(m.created_at) : listTime(c.created_at))),
      h('span', { class: 'ri-bottom' },
        mine && !m!.deleted ? icon(readByOthers(c, m!) ? 'checks' : 'check', `tick${readByOthers(c, m!) ? ' read' : ''}`) : null,
        h('span', { class: `ri-prev${holoPrev ? ' holo-prev' : ''}` }, m ? `${pre}${preview(m)}${opened ? ` · ${opened}` : ''}` : c.kind === 'group' ? 'Group created' : 'No messages yet'),
        c.unread ? h('span', { class: 'badge', 'aria-label': `${c.unread} unread` }, String(c.unread)) : null)))
}

function newChatMenu() {
  actionSheet(null, [
    { label: 'New chat', icon: 'chats', run: () => void pickPeople({ title: 'New chat', single: true, done: (n) => void openDirect(n[0]) }) },
    { label: 'New group', icon: 'group', run: () => void newGroup() },
    { label: 'Add a friend', icon: 'userPlus', run: () => void contacts(true) },
  ])
}

// ---------------- contacts ----------------
async function contacts(focusAdd = false) {
  const r = await api<Friends>('/api/v2/friends')
  if (r.status !== 200) return failed(r)
  const f = r.body
  incomingCount = f.incoming?.length ?? 0
  let nick = '', ok = false
  const add = h('button', { class: 'primary', type: 'button', disabled: true }, 'Add')
  const field = nickField((n, found) => { nick = n; ok = found; add.disabled = !found }, 'find', 'friend nick')
  const doAdd = async () => {
    if (!ok || !nick) return
    add.disabled = true
    const x = await api<{ state?: string }>('/api/v2/friends', { method: 'POST', json: { nick } })
    if (x.status >= 400 || x.status === 0) { add.disabled = false; field.state.className = 'field-state bad'; field.state.textContent = x.body.code === 'not_found' ? `No one with the nick @${nick}` : x.body.code === 'invite_only' ? `@${nick} adds friends only by invite link` : human(x); return }
    banner(x.body.state === 'friends' ? `@${nick} is now your friend` : `Request sent to @${nick}`)
    void contacts()
  }
  add.onclick = () => void doAdd()
  field.input.onkeydown = (e) => { if (e.key === 'Enter') void doAdd() }
  const section = (title: string, items: HTMLElement[]) => items.length ? [h('h3', { class: 'section' }, title, h('span', { class: 'count' }, String(items.length))), h('div', { class: 'list' }, items)] : []
  const person = (n: string, sub: string, onClick: (() => void) | null, ...actions: Child[]) => {
    const el = h('div', { class: 'row-item static', 'data-person': n },
      h('button', { type: 'button', class: 'ri-hit', onClick: onClick ?? undefined, disabled: !onClick, 'aria-label': `@${n}` }, avatar(n, 44), h('span', { class: 'ri-main' }, h('span', { class: 'ri-name' }, `@${n}`), h('span', { class: 'ri-prev' }, sub))),
      ...actions)
    return el
  }
  const since = (iso: string) => `Friends since ${new Date(iso).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })}`
  mount('contacts', top('Contacts'), h('div', { class: 'body' },
    h('div', { class: 'card add-card' }, h('h3', {}, 'Add by nick'), h('div', { class: 'field' }, field.el, add), field.state),
    ...section('Requests', f.incoming.map((x) => person(x.nick, 'Wants to add you', () => personScreen(x.nick, 'incoming'),
      h('button', { type: 'button', class: 'primary sm', onClick: () => void acceptRequest(x.nick) }, 'Accept'),
      iconBtn('close', `Decline @${x.nick}`, async () => { await api(`/api/v2/friends/${x.nick}/decline`, { method: 'POST' }); void contacts() })))),
    ...section('Friends', f.friends.map((x) => person(x.nick, since(x.since), () => void openDirect(x.nick),
      iconBtn('more', `More about @${x.nick}`, () => personMenu(x.nick))))),
    ...section('Sent requests', f.outgoing.map((x) => person(x.nick, 'waiting for an answer', null,
      h('button', { type: 'button', class: 'sm', onClick: async () => { await api(`/api/v2/friends/${x.nick}`, { method: 'DELETE' }); void contacts() } }, 'Cancel')))),
    ...section('Blocked', f.blocked.map((x) => person(x.nick, 'cannot see you or message you', null,
      h('button', { type: 'button', class: 'sm', onClick: async () => { await api(`/api/v2/friends/${x.nick}/block`, { method: 'DELETE' }); void contacts() } }, 'Unblock')))),
    !f.friends.length && !f.incoming.length && !f.outgoing.length ? h('p', { class: 'empty small' }, 'No friends yet — add someone by nick or invite them.') : null,
    inviteCard()),
  tabsEl('contacts'))
  if (focusAdd) field.input.focus()
}

/** Accept → the obvious next step is to say hi (not a dead end on the contacts list) */
async function acceptRequest(nick: string) {
  justAccepted.add(nick)
  const r = await api(`/api/v2/friends/${nick}/accept`, { method: 'POST' })
  if (r.status !== 200) return failed(r)
  await contacts()
  banner(`You and @${nick} are friends now`, { action: { label: 'Say hi', run: () => void openDirect(nick) }, ms: 8000 })
}

function inviteCard() {
  // a Pro member is not offered "Pro for you" — the gift is for the friend
  const pro = !!proEnt()
  return h('div', { class: 'card invite' },
    h('div', { class: 'invite-head' }, icon('gift', 'big accent'), h('div', {},
      h('h3', {}, pro ? 'Give friends 7 days of Pro' : 'Invite friends — you both get 7 days of Pro'),
      h('p', { class: 'sub' }, pro ? 'They get Pro when they send their first hologram — and you are friends right away.' : 'The bonus comes when your friend sends their first hologram. You become friends right away.'))),
    h('button', { type: 'button', class: 'primary wide', onClick: () => void share(INVITE_TEXT, referralLink()) }, icon('share'), 'Invite'))
}

/** ⋯ on a person: everything that can be done with them (A1: block and report always reachable) */
function personMenu(nick: string) {
  actionSheet(`@${nick}`, [
    { label: 'Message', icon: 'chats', run: () => void openDirect(nick) },
    { label: 'Send a hologram', icon: 'holo', run: () => void openDirect(nick).then(() => recordHolo(openChat ?? undefined)) },
    { label: 'View profile', icon: 'profile', run: () => personScreen(nick, 'friend') },
    { label: 'Remove from friends', icon: 'close', run: () => void removeFriend(nick) },
    { label: 'Block', icon: 'block', danger: true, run: () => void blockPerson(nick) },
    { label: 'Report', icon: 'flag', danger: true, run: () => reportScreen({ nick }, `@${nick}`) },
  ])
}
async function removeFriend(nick: string) {
  if (!await confirmDialog({ title: `Remove @${nick} from friends?`, text: 'You will no longer be able to message each other. The chat history stays.', ok: 'Remove', danger: true })) return
  const r = await api(`/api/v2/friends/${nick}`, { method: 'DELETE' })
  if (r.status !== 200) return failed(r)
  banner(`@${nick} removed from friends`)
  void contacts()
}
async function blockPerson(nick: string) {
  if (!await confirmDialog({ title: `Block @${nick}?`, text: 'They will not be able to find you or message you. They will not be notified.', ok: 'Block', danger: true })) return
  const r = await api(`/api/v2/friends/${nick}/block`, { method: 'POST' })
  if (r.status !== 200) return failed(r)
  banner(`@${nick} is blocked`)
  void contacts()
}

function personScreen(nick: string, rel: 'friend' | 'incoming' | 'group') {
  const back = openChat ? (() => { const id = openChat!; return () => void chat(id) })() : () => void contacts()
  mount('other', top('', back), h('div', { class: 'body person' },
    h('div', { class: 'person-head' }, avatar(nick, 96), h('h2', {}, `@${nick}`)),
    h('div', { class: 'row' },
      rel === 'incoming'
        ? h('button', { type: 'button', class: 'primary', onClick: async () => { justAccepted.add(nick); const r = await api(`/api/v2/friends/${nick}/accept`, { method: 'POST' }); if (r.status !== 200) return failed(r); void openDirect(nick) } }, 'Accept and say hi')
        : h('button', { type: 'button', class: 'primary', onClick: () => void openDirect(nick) }, icon('chats'), 'Message'),
      rel !== 'incoming' ? h('button', { type: 'button', onClick: () => void openDirect(nick).then(() => recordHolo(openChat ?? undefined)) }, icon('holo'), 'Hologram') : null),
    h('div', { class: 'list menu-list' },
      rel === 'friend' ? h('button', { type: 'button', class: 'menu-item', onClick: () => void removeFriend(nick) }, icon('close'), 'Remove from friends') : null,
      h('button', { type: 'button', class: 'menu-item danger', onClick: () => void blockPerson(nick) }, icon('block'), 'Block'),
      h('button', { type: 'button', class: 'menu-item danger', onClick: () => reportScreen({ nick }, `@${nick}`) }, icon('flag'), 'Report'))))
}

const REASONS: [string, string][] = [['spam', 'Spam or scam'], ['abuse', 'Insults or harassment'], ['nudity', 'Nudity or sexual content'], ['violence', 'Violence or threats'], ['other', 'Something else']]
function reportScreen(target: { nick?: string; conversation_id?: string; message_id?: string }, label: string) {
  const back = openChat ? (() => { const id = openChat!; return () => void chat(id, true) })() : () => void contacts()
  let reason = ''
  const comment = h('textarea', { placeholder: 'Anything else the moderator should know? (optional)', maxLength: 500, rows: 3 })
  const send = h('button', { type: 'button', class: 'primary wide', disabled: true }, 'Send report')
  const opts = REASONS.map(([id, text]) => h('label', { class: 'radio-row' }, h('input', { type: 'radio', name: 'reason', value: id, onChange: () => { reason = id; send.disabled = false } }), h('span', {}, text)))
  send.onclick = async () => {
    send.disabled = true
    const r = await api('/api/v2/reports', { method: 'POST', json: { ...target, reason, ...(comment.value.trim() ? { comment: comment.value.trim() } : {}) } })
    if (r.status !== 201) { send.disabled = false; return failed(r) }
    back()
    banner('Thank you — a moderator will review it. They will not know who reported.')
  }
  mount('other', top('Report', back), h('div', { class: 'body narrow' },
    h('p', { class: 'lead' }, `What is wrong with ${label}?`),
    h('div', { class: 'radios', role: 'radiogroup' }, opts), comment, send,
    target.nick ? h('button', { type: 'button', class: 'link', onClick: () => void blockPerson(target.nick!) }, `Also block @${target.nick}`) : null))
}

async function openDirect(nick: string) {
  const r = await api<Conv>('/api/v2/conversations', { method: 'POST', json: { kind: 'direct', nick } })
  if (r.status !== 200) return failed(r)
  await chat(r.body.id)
}

/** People picker with avatars, search and chips (new chat, new group, add to group) */
async function pickPeople(o: { title: string; single?: boolean; exclude?: Set<string>; done: (nicks: string[]) => void; back?: () => void; next?: string }) {
  const f = (await api<Friends>('/api/v2/friends')).body
  const people = (f.friends ?? []).map((x) => x.nick).filter((n) => !o.exclude?.has(n))
  const back = o.back ?? (() => void chats())
  if (!people.length) {
    mount('other', top(o.title, back), h('div', { class: 'body' }, h('div', { class: 'empty-state' },
      h('h3', {}, o.exclude?.size ? 'Everyone is already here' : 'No friends yet'), h('p', {}, 'Add friends by nick first.'),
      h('button', { type: 'button', class: 'primary', onClick: () => void contacts(true) }, icon('userPlus'), 'Add a friend'))))
    return
  }
  const chosen = new Set<string>()
  const chips = h('div', { class: 'chips', 'aria-live': 'polite' })
  const next = h('button', { type: 'button', class: 'primary', disabled: true }, o.next ?? 'Next')
  const search = h('input', { type: 'search', class: 'search', placeholder: 'Search', 'aria-label': 'Search friends' })
  const list = h('div', { class: 'list' })
  const render = () => {
    chips.replaceChildren(...[...chosen].map((n) => h('button', { type: 'button', class: 'chip', onClick: () => { chosen.delete(n); render() }, 'aria-label': `Remove @${n}` }, avatar(n, 24), `@${n}`, icon('close'))))
    next.disabled = !chosen.size
    const q = search.value.trim().toLowerCase()
    list.replaceChildren(...people.filter((n) => !q || n.includes(q)).map((n) => h('button', { type: 'button', class: `row-item pick${chosen.has(n) ? ' on' : ''}`, role: o.single ? 'button' : 'checkbox', 'aria-checked': o.single ? undefined : String(chosen.has(n)),
      onClick: () => { if (o.single) return o.done([n]); chosen.has(n) ? chosen.delete(n) : chosen.add(n); render() } },
    avatar(n, 44), h('span', { class: 'ri-main' }, h('span', { class: 'ri-name' }, `@${n}`)), o.single ? icon('chevron', 'chev') : h('span', { class: 'checkbox', 'aria-hidden': 'true' }, chosen.has(n) ? icon('check') : null))))
  }
  search.oninput = render
  next.onclick = () => o.done([...chosen])
  render()
  mount('other', top(o.title, back, o.single ? null : next), h('div', { class: 'body' }, o.single ? null : chips, search, list))
}

async function newGroup() {
  await pickPeople({ title: 'New group', next: 'Next', done: (nicks) => groupName(nicks) })
}
function groupName(nicks: string[]) {
  // without a name each member sees the others' nicks (the server names it per viewer) — never "@me, @you" for everyone
  const auto = ['You', ...nicks.map((n) => `@${n}`)].join(', ')
  const title = h('input', { class: 'title-input', placeholder: 'Group name (optional)', maxLength: 64, 'aria-label': 'Group name' })
  const create = h('button', { type: 'button', class: 'primary wide' }, 'Create group')
  // the avatar is keyed by the name everywhere (here, in the list, in the chat) — so it is the same color on every screen
  let ava = avatar(auto, 72, true)
  title.oninput = () => { const next = avatar(title.value.trim() || auto, 72, true); ava.replaceWith(next); ava = next }
  create.onclick = async () => {
    create.disabled = true
    const r = await api<Conv>('/api/v2/conversations', { method: 'POST', json: { kind: 'group', title: title.value.trim(), nicks } })
    if (r.status !== 201) { create.disabled = false; return failed(r) }
    void chat(r.body.id)
  }
  title.onkeydown = (e) => { if (e.key === 'Enter') create.click() }
  mount('other', top('New group', () => void newGroup()), h('div', { class: 'body narrow' },
    h('div', { class: 'group-head' }, ava, title),
    h('p', { class: 'hint' }, `${nicks.length + 1} members: ${auto.replace(/^You/, 'you')}`),
    h('p', { class: 'hint' }, 'No name? Everyone will see the others\' nicks instead. A one-time hologram can be viewed once by each member.'),
    create))
  title.focus()
}

// ---------------- chat ----------------
let feedEl: HTMLElement | null = null
let openConv: Conv | null = null
let lastSeen: string | null = null
let replyTo: Message | null = null
/** While a chat feed loads, new messages from events accumulate here — otherwise they would land in the old feed and be lost */
let loading: { id: string; msgs: Message[] } | null = null
let renderedMsgs: Message[] = []

async function chat(id: string, keepScroll = false) {
  const pending = { id, msgs: [] as Message[] }
  loading = pending
  const [c, m, fr] = await Promise.all([api<Conv>(`/api/v2/conversations/${id}`), api<{ messages: Message[] }>(`/api/v2/conversations/${id}/messages?limit=100`), api<Friends>('/api/v2/friends')])
  if (loading === pending) loading = null
  else return // something else (or the same chat again) was opened while loading — the latest call renders
  if (c.status !== 200) { if (c.status === 404) banner('This chat is no longer available'); return void chats() }
  const conv = c.body
  // a direct chat with someone you blocked / are no longer friends with: say so where the composer is (honest, on YOUR side)
  const rel: 'ok' | 'blocked' | 'stranger' = conv.kind !== 'direct' || fr.status !== 200 ? 'ok'
    : fr.body.blocked.some((x) => x.nick === conv.peer) ? 'blocked'
      : fr.body.friends.some((x) => x.nick === conv.peer) ? 'ok' : 'stranger'
  const prevScroll = keepScroll && feedEl && openChat === id ? feedEl.scrollTop : null
  const keepDraft = keepScroll && openChat === id ? (document.getElementById('composer-input') as HTMLTextAreaElement | null)?.value ?? '' : ''
  if (!(keepScroll && openChat === id)) replyTo = null
  openConv = conv
  renderedMsgs = m.body.messages ?? []
  const feed = h('div', { class: 'feed', role: 'log', 'aria-live': 'polite', 'aria-label': 'Messages' })
  renderFeed(feed, renderedMsgs, conv)
  const peer = conv.kind === 'direct' ? conv.peer ?? '?' : null
  const sub = h('span', { class: 'chat-sub', id: 'chat-sub', 'aria-live': 'polite' }, conv.kind === 'group' ? `${conv.members.length} members` : '')
  const head = h('button', { type: 'button', class: 'chat-head', onClick: () => (conv.kind === 'group' ? void groupInfo(conv) : personScreen(peer!, 'friend')), 'aria-label': `About ${convTitle(conv)}` },
    avatar(conv.kind === 'group' ? convTitle(conv) : peer, 38, conv.kind === 'group'),
    h('span', { class: 'chat-head-text' }, h('span', { class: 'chat-title' }, convTitle(conv)), sub))
  // the date floats only while scrolling (then fades) — it never sits over the text
  const floatDay = h('div', { class: 'float-day', 'aria-hidden': 'true' })
  let dayTimer = 0
  feed.addEventListener('scroll', () => {
    const top = feed.getBoundingClientRect().top + 8
    const first = [...feed.querySelectorAll<HTMLElement>('.msg[data-id]')].find((el) => el.getBoundingClientRect().bottom > top)
    const msg = first && renderedMsgs.find((x) => x.id === first.dataset.id)
    if (!msg) return
    floatDay.textContent = dayLabel(msg.created_at)
    floatDay.classList.add('on')
    clearTimeout(dayTimer)
    dayTimer = window.setTimeout(() => floatDay.classList.remove('on'), 1000)
  }, { passive: true })
  mount('chat', top(head, () => void chats(), iconBtn('more', 'Chat menu', () => chatMenu(conv))), h('div', { class: 'feed-wrap' }, feed, floatDay), rel === 'ok' ? composer(conv, keepDraft) : relationBar(conv, rel))
  openChat = id
  feedEl = feed
  feed.scrollTop = prevScroll ?? feed.scrollHeight
  markRead(id, renderedMsgs)
  for (const x of pending.msgs) appendMessage(x)
}

/** Instead of the composer when YOU cannot write here — what happened and the one action that fixes it */
function relationBar(conv: Conv, rel: 'blocked' | 'stranger'): HTMLElement {
  const peer = conv.peer!
  return h('div', { class: 'compose-wrap rel-bar', role: 'status' },
    h('p', {}, rel === 'blocked' ? `You blocked @${peer}. They cannot message you.` : `You and @${peer} are no longer friends.`),
    rel === 'blocked'
      ? h('button', { type: 'button', class: 'primary sm', onClick: async () => {
        const r = await api<{ state: string }>(`/api/v2/friends/${peer}/block`, { method: 'DELETE' })
        if (r.status !== 200) return failed(r)
        banner(r.body.state === 'friends' ? `@${peer} is unblocked` : `@${peer} is unblocked — add them again to chat`)
        void chat(conv.id, true)
      } }, 'Unblock')
      : h('button', { type: 'button', class: 'primary sm', onClick: async () => {
        const r = await api<{ state: string }>('/api/v2/friends', { method: 'POST', json: { nick: peer } })
        if (r.status >= 400) return banner(r.body.code === 'invite_only' ? `@${peer} adds friends only by invite link` : human(r), { kind: 'error' })
        banner(r.body.state === 'friends' ? `You and @${peer} are friends again` : `Request sent to @${peer}`)
        void chat(conv.id, true)
      } }, 'Add friend'))
}

/** Mute a chat: the server stops pushes (for a while or for good); unmute in one tap */
function muteItem(conv: Conv, after?: () => void): SheetItem {
  syncMuted(conv)
  const setMute = async (f: string, text: string) => {
    const r = await api<{ muted_until: string | null }>(`/api/v2/conversations/${conv.id}/mute`, { method: 'PUT', json: { for: f } })
    if (r.status !== 200) return failed(r)
    conv.muted_until = r.body.muted_until
    syncMuted(conv)
    banner(text)
    after?.()
  }
  return muted.has(conv.id)
    ? { label: 'Unmute', icon: 'bell', run: () => void setMute('off', 'Notifications are on') }
    : { label: 'Mute…', icon: 'bellOff', run: () => actionSheet('Mute notifications', [
      { label: 'For 1 hour', icon: 'bellOff', run: () => void setMute('1h', 'Muted for 1 hour') },
      { label: 'For 8 hours', icon: 'bellOff', run: () => void setMute('8h', 'Muted for 8 hours') },
      { label: 'For a week', icon: 'bellOff', run: () => void setMute('1w', 'Muted for a week') },
      { label: 'Until I turn it back on', icon: 'bellOff', run: () => void setMute('forever', 'Muted') },
    ]) }
}
function chatMenu(conv: Conv) {
  const toggleMute = muteItem(conv)
  if (conv.kind === 'group') {
    actionSheet(conv.title ?? 'Group', [
      { label: 'Group info', icon: 'info', run: () => void groupInfo(conv) },
      toggleMute,
      { label: 'Leave the group', icon: 'close', danger: true, run: () => void leaveGroup(conv) },
    ])
  } else {
    const peer = conv.peer!
    actionSheet(`@${peer}`, [
      { label: 'View profile', icon: 'profile', run: () => personScreen(peer, 'friend') },
      toggleMute,
      { label: 'Block', icon: 'block', danger: true, run: () => void blockPerson(peer) },
      { label: 'Report', icon: 'flag', danger: true, run: () => reportScreen({ nick: peer }, `@${peer}`) },
    ])
  }
}

/** Day separators, runs of one author (name only in groups, only on the first), the empty state */
function renderFeed(feed: HTMLElement, list: Message[], conv: Conv) {
  feed.replaceChildren()
  // a group starts with its own system line at the top — not floating mid-screen
  if (conv.kind === 'group') feed.append(h('p', { class: 'system top' }, conv.named === false ? 'Group created' : `Group "${convTitle(conv)}" created`))
  if (!list.length) {
    const who = conv.kind === 'group' ? 'the group' : `@${conv.peer}`
    feed.append(h('div', { class: 'feed-empty' },
      holoDemo(),
      h('p', {}, `Say hi to ${who} — or send your first hologram`),
      h('button', { type: 'button', class: 'primary', onClick: () => recordHolo(conv.id) }, icon('holo'), 'Record a hologram')))
    return
  }
  let prev: Message | null = null
  for (const m of list) { feed.append(...bubbleWithContext(m, prev, conv)); prev = m }
}
function bubbleWithContext(m: Message, prev: Message | null, conv: Conv): HTMLElement[] {
  const out: HTMLElement[] = []
  if (!prev || !sameDay(new Date(prev.created_at), new Date(m.created_at))) out.push(h('div', { class: 'day', role: 'separator' }, h('span', {}, dayLabel(m.created_at))))
  out.push(bubble(m, conv, isCont(m, prev)))
  return out
}
const isCont = (m: Message, prev: Message | null) => !!prev && prev.author === m.author && sameDay(new Date(prev.created_at), new Date(m.created_at)) && Date.parse(m.created_at) - Date.parse(prev.created_at) < 5 * 60_000

/** Editing own text: the composer turns into an edit field (15 minutes, like the server allows) */
let editing: Message | null = null
const EDIT_MS = 15 * 60_000
const canEdit = (m: Message) => m.author === account?.nick && m.kind === 'text' && !m.deleted && Date.now() - Date.parse(m.created_at) < EDIT_MS

function composer(conv: Conv, draft: string): HTMLElement {
  const id = conv.id
  const wrap = h('div', { class: 'compose-wrap' })
  const replyBar = h('div', { class: 'reply-bar', hidden: true })
  const input = h('textarea', { id: 'composer-input', placeholder: 'Message', rows: 1, maxLength: 4000, 'aria-label': 'Message', enterKeyHint: 'send' })
  input.value = draft
  const send = iconBtn('send', 'Send', () => void doSend(), 'send-btn')
  const save = iconBtn('check', 'Save the edit', () => void doSend(), 'send-btn')
  const mic = iconBtn('mic', 'Record a voice message', () => void startRecording(id, 'voice'), 'mic-btn')
  const note = iconBtn('note', 'Record a video message', () => void startRecording(id, 'video_note'), 'note-btn')
  const holoBtn = iconBtn('holo', 'Record a hologram', () => recordHolo(id), 'holo-btn')
  const right = h('div', { class: 'compose-right' })
  const swap = () => {
    // WhatsApp/Telegram: with text — "send" (or "save" while editing); empty — voice and video note
    right.replaceChildren(...(editing ? [save] : input.value.trim() ? [send] : [note, mic]))
    input.style.height = 'auto'
    input.style.height = `${Math.min(120, input.scrollHeight)}px`
  }
  const showBar = () => {
    replyBar.hidden = !replyTo && !editing
    if (editing) {
      replyBar.replaceChildren(icon('compose', 'accent'), h('div', { class: 'rb-text' }, h('b', {}, 'Edit message'), h('span', {}, editing.body ?? '')),
        iconBtn('close', 'Cancel editing', () => { editing = null; input.value = ''; showBar(); swap() }))
    } else if (replyTo) {
      replyBar.replaceChildren(icon('reply', 'accent'), h('div', { class: 'rb-text' }, h('b', {}, replyTo.author === account?.nick ? 'You' : `@${replyTo.author}`), h('span', {}, preview(replyTo))),
        iconBtn('close', 'Cancel reply', () => { replyTo = null; showBar() }))
    }
  }
  ;(wrap as any).showReply = showBar
  ;(wrap as any).startEdit = (m: Message) => { editing = m; replyTo = null; input.value = m.body ?? ''; showBar(); swap(); input.focus() }
  let typedAt = 0
  input.oninput = () => {
    swap()
    if (!editing && input.value.trim() && Date.now() - typedAt > 2000) { typedAt = Date.now(); void api(`/api/v2/conversations/${id}/typing`, { method: 'POST' }) }
  }
  input.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void doSend() }
    if (e.key === 'Escape' && editing) { editing = null; input.value = ''; showBar(); swap() }
  }
  async function doSend() {
    const body = input.value.trim()
    if (editing) {
      const m = editing
      if (!body || body === m.body) { editing = null; input.value = ''; showBar(); swap(); return }
      editing = null; input.value = ''; showBar(); swap()
      const r = await api<Message>(`/api/v2/conversations/${id}/messages/${m.id}`, { method: 'PATCH', json: { body } })
      if (r.status !== 200) { banner(r.body.code === 'too_late' ? 'A message can be edited for 15 minutes' : human(r), { kind: 'error' }); return }
      updateMessage(r.body)
      return
    }
    if (!body) return
    const quote = replyTo
    input.value = ''; replyTo = null; showBar(); swap()
    const r = await api<Message>(`/api/v2/conversations/${id}/messages`, { method: 'POST', json: { kind: 'text', body, ...(quote ? { reply_to: quote.id } : {}) }, headers: { 'Idempotency-Key': uid() } })
    if (r.status !== 201) { input.value = body; replyTo = quote; showBar(); swap(); return failed(r) } // the event will also bring it — duplicates are dropped by id
    appendMessage(r.body)
  }
  editing = null
  wrap.append(replyBar, h('div', { class: 'compose', id: 'compose' }, holoBtn, input, right))
  swap()
  showBar()
  return wrap
}
const composerShowReply = () => (document.querySelector('.compose-wrap') as any)?.showReply?.()
const composerStartEdit = (m: Message) => (document.querySelector('.compose-wrap') as any)?.startEdit?.(m)

let typingTimer = 0
function showTyping(nick: string) {
  const el = document.getElementById('chat-sub')
  if (!el || !openConv) return
  el.textContent = openConv.kind === 'group' ? `${nick} is typing…` : 'typing…'
  el.classList.add('typing')
  clearTimeout(typingTimer)
  typingTimer = window.setTimeout(stopTyping, 4000)
}
function stopTyping() {
  clearTimeout(typingTimer)
  const el = document.getElementById('chat-sub')
  if (!el || !openConv || !el.classList.contains('typing')) return
  el.classList.remove('typing')
  el.textContent = openConv.kind === 'group' ? `${openConv.members.length} members` : ''
}
function markRead(cid: string, list: Message[]) {
  const last = list[list.length - 1]
  if (!last || last.id === lastSeen) return
  lastSeen = last.id
  void api(`/api/v2/conversations/${cid}/read`, { method: 'POST', json: { message_id: last.id } })
}
function appendMessage(m: Message) {
  if (loading?.id === m.conversation_id) { loading.msgs.push(m); return }
  if (!feedEl || !openConv || openChat !== m.conversation_id || feedEl.querySelector(`[data-id="${m.id}"]`)) return
  const near = feedEl.scrollHeight - feedEl.scrollTop - feedEl.clientHeight < 120
  const prev = renderedMsgs[renderedMsgs.length - 1] ?? null
  if (!renderedMsgs.length) feedEl.replaceChildren()
  renderedMsgs.push(m)
  feedEl.append(...bubbleWithContext(m, prev, openConv))
  if (m.author !== account?.nick) stopTyping() // the message arrived — they are no longer typing
  if (near || m.author === account?.nick) feedEl.scrollTop = feedEl.scrollHeight
  if (m.author !== account?.nick) markRead(m.conversation_id, [m])
}
function onRead(nick: string, messageId: string) {
  if (!openConv || nick === account?.nick) return
  const mem = openConv.members.find((x) => x.nick === nick)
  if (mem) mem.last_read = messageId
  // repaint the ticks of own messages
  for (const el of feedEl?.querySelectorAll<HTMLElement>('.msg.me[data-id]') ?? []) {
    const m = renderedMsgs.find((x) => x.id === el.dataset.id)
    const tk = el.querySelector('.tick')
    if (m && tk) tk.replaceWith(tick(m))
  }
}
function markDeleted(id: string) {
  const i = renderedMsgs.findIndex((x) => x.id === id)
  if (i < 0 || !openConv) return
  renderedMsgs[i] = { ...renderedMsgs[i], deleted: true, body: undefined, media: undefined, holo: undefined, reply_to: undefined }
  const el = feedEl?.querySelector(`[data-id="${id}"]`)
  if (el) el.replaceWith(bubble(renderedMsgs[i], openConv, el.classList.contains('cont')))
}

async function groupInfo(c: Conv) {
  const me = c.members.find((m) => m.nick === account?.nick)
  const canEdit = me?.role === 'owner' || me?.role === 'admin'
  const title = h('input', { value: c.named === false ? '' : c.title ?? '', placeholder: c.named === false ? 'Name the group' : '', maxLength: 64, readOnly: !canEdit, 'aria-label': 'Group name', class: 'title-input' })
  title.onchange = async () => {
    const v = title.value.trim()
    if (!v || v === c.title) return
    const r = await api<Conv>(`/api/v2/conversations/${c.id}`, { method: 'PATCH', json: { title: v } })
    if (r.status !== 200) return failed(r)
    c.title = v; c.named = true
    banner('Group renamed')
  }
  syncMuted(c)
  const removeMember = async (nick: string) => {
    if (!await confirmDialog({ title: `Remove @${nick} from the group?`, text: 'They stop getting its messages. They can be added again later.', ok: 'Remove', danger: true })) return
    const r = await api(`/api/v2/conversations/${c.id}/members/${nick}`, { method: 'DELETE' })
    if (r.status !== 200) return failed(r)
    banner(`@${nick} removed`)
    const fresh = await api<Conv>(`/api/v2/conversations/${c.id}`)
    if (fresh.status === 200) void groupInfo(fresh.body)
  }
  const sorted = [...c.members].sort((a, b) => (a.role === 'owner' ? -1 : b.role === 'owner' ? 1 : (a.nick ?? '').localeCompare(b.nick ?? '')))
  // shared media: holograms, video and voice messages of this group, newest first — tap jumps to it in the chat
  const media = h('div', { class: 'media-grid' })
  void api<{ messages: Message[] }>(`/api/v2/conversations/${c.id}/messages?limit=100`).then((r) => {
    const items = (r.body.messages ?? []).filter((m) => !m.deleted && m.kind !== 'text').reverse().slice(0, 12)
    if (!items.length) { media.replaceWith(h('p', { class: 'hint' }, 'Holograms, video and voice messages of the group will appear here.')); return }
    media.replaceChildren(...items.map((m) => {
      const tile = h('button', { type: 'button', class: `media-tile ${m.kind}`, 'aria-label': `${preview(m)} from @${m.author}`, onClick: () => void chat(c.id).then(() => jumpTo(m.id)) },
        icon(m.kind === 'holo' ? 'holo' : m.kind === 'voice' ? 'mic' : 'note'), h('span', {}, m.kind === 'voice' && m.media ? mmss(m.media.duration_ms) : m.kind === 'holo' ? 'Hologram' : 'Video'))
      if (m.kind === 'holo' && m.holo?.poster && !m.holo.once) authedUrl(m.holo.poster).then((u) => { tile.style.backgroundImage = `url("${u}")`; tile.classList.add('has-poster') }).catch(() => {})
      return tile
    }))
  })
  mount('other', top('Group info', () => void chat(c.id)), h('div', { class: 'body' },
    h('div', { class: 'group-head' }, avatar(convTitle(c), 80, true),
      h('div', { class: 'title-edit' }, title, canEdit ? h('span', { class: 'pencil', 'aria-hidden': 'true' }, icon('pencil')) : null),
      h('p', { class: 'hint' }, `${c.members.length} members${canEdit ? ' · tap the name to rename' : ''}`)),
    h('div', { class: 'list menu-list' },
      h('button', { type: 'button', class: 'menu-item', onClick: () => void pickPeople({ title: 'Add members', exclude: new Set(c.members.map((m) => m.nick ?? '')), next: 'Add', back: () => void groupInfo(c), done: async (nicks) => {
        for (const n of nicks) { const r = await api(`/api/v2/conversations/${c.id}/members`, { method: 'POST', json: { nick: n } }); if (r.status !== 200) failed(r) }
        void chat(c.id)
      } }) }, icon('userPlus', 'accent'), 'Add members'),
      h('button', { type: 'button', class: 'menu-item', onClick: () => muteItem(c, () => void groupInfo(c)).run() }, icon(muted.has(c.id) ? 'bell' : 'bellOff'), muted.has(c.id) ? 'Unmute notifications' : 'Mute notifications')),
    h('h3', { class: 'section' }, 'Shared media'), media,
    h('h3', { class: 'section' }, 'Members', h('span', { class: 'count' }, String(c.members.length))),
    h('div', { class: 'list' }, sorted.map((m) => h('div', { class: 'row-item static' }, avatar(m.nick, 40),
      h('span', { class: 'ri-main' }, h('span', { class: 'ri-name' }, `@${m.nick}${m.nick === account?.nick ? ' (you)' : ''}`), h('span', { class: 'ri-prev' }, m.role === 'owner' ? 'owner' : m.role === 'admin' ? 'admin' : 'member')),
      canEdit && m.nick && m.nick !== account?.nick && m.role !== 'owner' ? iconBtn('close', `Remove @${m.nick}`, () => void removeMember(m.nick!)) : null))),
    h('button', { type: 'button', class: 'menu-item danger', onClick: () => void leaveGroup(c) }, icon('close'), 'Leave the group')))
}
async function leaveGroup(c: Conv) {
  if (!await confirmDialog({ title: `Leave "${c.title ?? 'group'}"?`, text: 'You will stop getting its messages. Someone in the group can add you again.', ok: 'Leave', danger: true })) return
  const r = await api(`/api/v2/conversations/${c.id}/members/${account!.nick}`, { method: 'DELETE' })
  if (r.status !== 200) return failed(r)
  void chats()
}

// ---------------- bubbles ----------------
function tick(m: Message): HTMLElement {
  const read = !!openConv && readByOthers(openConv, m)
  const el = icon(read ? 'checks' : 'check', `tick${read ? ' read' : ''}`)
  el.setAttribute('aria-label', read ? 'Read' : 'Sent')
  el.removeAttribute('aria-hidden')
  el.setAttribute('role', 'img')
  return el
}
function quoteEl(q: Quote): HTMLElement {
  return h('button', { type: 'button', class: 'quote', onClick: (e: Event) => { e.stopPropagation(); jumpTo(q.id) }, 'aria-label': 'Go to the quoted message' },
    h('b', {}, q.author === account?.nick ? 'You' : `@${q.author ?? '…'}`),
    h('span', {}, q.deleted ? 'Message deleted' : q.kind === 'text' ? q.body ?? '' : q.kind === 'voice' ? 'Voice message' : q.kind === 'video_note' ? 'Video message' : 'Hologram'))
}
function jumpTo(id: string) {
  const el = feedEl?.querySelector<HTMLElement>(`[data-id="${id}"]`)
  if (!el) return banner('The message is further back in the chat')
  el.scrollIntoView({ block: 'center', behavior: 'smooth' })
  el.classList.add('flash')
  setTimeout(() => el.classList.remove('flash'), 1200)
}

/** A message changed (edited, reacted to, deleted elsewhere): replace it in place, keeping its run */
function updateMessage(next: Message) {
  const i = renderedMsgs.findIndex((x) => x.id === next.id)
  if (i < 0 || !openConv) return
  renderedMsgs[i] = { ...renderedMsgs[i], ...next }
  const el = feedEl?.querySelector(`[data-id="${next.id}"]`)
  if (el) el.replaceWith(bubble(renderedMsgs[i], openConv, el.classList.contains('cont')))
}

function bubble(m: Message, conv: Conv, cont = false): HTMLElement {
  const mine = m.author === account?.nick
  const showName = conv.kind === 'group' && !mine && !cont
  const meta = h('span', { class: 'meta' }, m.edited_at && !m.deleted ? h('span', { class: 'edited' }, 'edited') : null, fmtTime(m.created_at), mine && !m.deleted ? tick(m) : null)
  const wrap = (cls: string, kids: Child[], metaInside = false) => {
    const el = h('div', { class: `msg${mine ? ' me' : ''}${cont ? ' cont' : ''}${cls}`, 'data-id': m.id, tabIndex: 0 },
      showName ? h('div', { class: 'who', style: `--h:${hue(m.author ?? '?')}` }, `@${m.author ?? '—'}`) : null,
      m.forwarded_from && !m.deleted ? h('div', { class: 'fwd' }, icon('forward'), `Forwarded from @${m.forwarded_from}`) : null,
      m.reply_to && !m.deleted ? quoteEl(m.reply_to) : null, ...kids, metaInside ? null : meta)
    if (!m.deleted && m.reactions?.length) el.append(reactionsRow(m))
    if (!m.deleted) attachMenu(el, m, conv)
    return el
  }
  if (m.deleted) return wrap(' deleted', [h('i', {}, mine ? 'You deleted this message' : 'Message deleted')])
  if (m.kind === 'text') return wrap('', [h('span', { class: 'text' }, m.body)])
  if (m.kind === 'voice') return wrap(' voice', [voicePlayer(m, meta)], true)
  if (m.kind === 'video_note') return wrap(' note', [notePlayer(m)])
  return wrap(' holo', [holoCard(m, mine, conv)])
}

/** Reactions under a bubble: who reacted (on long press / title), tap your own to remove, someone else's to join */
function reactionsRow(m: Message): HTMLElement {
  return h('div', { class: 'reactions' }, (m.reactions ?? []).map((r) => {
    const mineR = !!account?.nick && r.nicks.includes(account.nick)
    return h('button', { type: 'button', class: `react-chip${mineR ? ' on' : ''}`, title: r.nicks.map((n) => `@${n}`).join(', '), 'aria-pressed': String(mineR), 'aria-label': `${r.emoji} ${r.count}${mineR ? ', yours' : ''}`,
      onClick: (e: Event) => { e.stopPropagation(); void react(m, mineR ? null : r.emoji) } }, h('span', { class: 'e' }, r.emoji), String(r.count))
  }))
}
async function react(m: Message, emoji: string | null) {
  const url = `/api/v2/conversations/${m.conversation_id}/messages/${m.id}/reactions`
  const r = emoji ? await api<{ reactions: Reaction[] }>(url, { method: 'POST', json: { emoji } }) : await api<{ reactions: Reaction[] }>(url, { method: 'DELETE' })
  if (r.status !== 200) return failed(r)
  updateMessage({ ...m, reactions: r.body.reactions })
}

const REACTION_SET = ['❤️', '😂', '😮', '😢', '👍', '🔥']
/**
 * Long press / right click: the message lifted above a sheet (you see exactly what you act on), the reaction bar, then
 * Reply / Copy / Edit / Forward / Delete / Report — what applies to this message
 */
function attachMenu(el: HTMLElement, m: Message, conv: Conv) {
  let timer = 0
  const open = () => {
    const mine = m.author === account?.nick
    navigator.vibrate?.(15)
    const current = renderedMsgs.find((x) => x.id === m.id) ?? m
    const myReaction = current.reactions?.find((r) => account?.nick && r.nicks.includes(account.nick))?.emoji ?? null
    const lifted = el.cloneNode(true) as HTMLElement
    lifted.removeAttribute('tabindex')
    lifted.querySelectorAll('button, video, audio').forEach((x) => x.setAttribute('tabindex', '-1'))
    const items: SheetItem[] = [
      { label: 'Reply', icon: 'reply', run: () => { editing = null; replyTo = current; composerShowReply(); document.getElementById('composer-input')?.focus() } },
      ...(current.kind === 'text' && current.body ? [{ label: 'Copy', icon: 'copy', run: () => void copyText(current.body!) }] : []),
      ...(canEdit(current) ? [{ label: 'Edit', icon: 'compose', run: () => composerStartEdit(current) }] : []),
      ...(canForward(current) ? [{ label: 'Forward', icon: 'forward', run: () => void forwardScreen(current) }] : []),
      ...(mine ? [{ label: 'Delete for everyone', icon: 'trash', danger: true, run: () => void deleteMessage(current) }] : []),
      ...(!mine ? [{ label: 'Report', icon: 'flag', danger: true, run: () => reportScreen({ conversation_id: conv.id, message_id: current.id }, `this message from @${current.author}`) }] : []),
    ]
    const bar = h('div', { class: 'react-bar', role: 'group', 'aria-label': 'React' }, REACTION_SET.map((e) => h('button', { type: 'button', class: `react-opt${e === myReaction ? ' on' : ''}`, 'aria-label': `React ${e}`, 'aria-pressed': String(e === myReaction),
      onClick: () => { closeOverlay(); void react(current, e === myReaction ? null : e) } }, e)))
    openOverlay(h('div', { class: 'action-sheet msg-menu' },
      h('div', { class: `lifted${mine ? ' me' : ''}` }, lifted), bar,
      ...items.map((it) => h('button', { type: 'button', class: `as-item${it.danger ? ' danger' : ''}`, onClick: () => { closeOverlay(); it.run() } }, it.icon ? icon(it.icon) : null, h('span', {}, it.label))),
      h('button', { type: 'button', class: 'as-item cancel', onClick: () => closeOverlay() }, 'Cancel')), 'Message actions', () => {})
  }
  el.addEventListener('contextmenu', (e) => { e.preventDefault(); open() })
  el.addEventListener('touchstart', () => { timer = window.setTimeout(open, 480) }, { passive: true })
  for (const ev of ['touchend', 'touchmove', 'touchcancel']) el.addEventListener(ev, () => clearTimeout(timer), { passive: true })
  el.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ' || e.key === 'ContextMenu') && e.target === el) { e.preventDefault(); open() } })
}
async function deleteMessage(m: Message) {
  if (!await confirmDialog({ title: 'Delete for everyone?', text: 'The message disappears from the chat for all members.', ok: 'Delete', danger: true })) return
  const r = await api(`/api/v2/conversations/${m.conversation_id}/messages/${m.id}`, { method: 'DELETE' })
  if (r.status !== 200) return failed(r)
  markDeleted(m.id)
}

/** What can be forwarded: text and voice/video notes always; a hologram — only your own and not one-time (it is you) */
const canForward = (m: Message) => !m.deleted && (m.kind !== 'holo' || (m.author === account?.nick && !m.holo?.once && m.holo?.status === 'ready'))
async function forwardScreen(m: Message) {
  const r = await api<{ conversations: Conv[] }>('/api/v2/conversations')
  if (r.status !== 200) return failed(r)
  const back = () => void chat(m.conversation_id, true)
  const go = async (c: Conv) => {
    const x = await api<Message>(`/api/v2/conversations/${c.id}/messages`, { method: 'POST', json: { forward: { conversation_id: m.conversation_id, message_id: m.id } }, headers: { 'Idempotency-Key': uid() } })
    if (x.status !== 201) return failed(x)
    back()
    banner(`Forwarded to ${convTitle(c)}`, { action: { label: 'Open', run: () => void chat(c.id) } })
  }
  const list = (r.body.conversations ?? []).filter((c) => c.id !== m.conversation_id)
  mount('other', top('Forward to…', back), h('div', { class: 'body' },
    list.length
      ? h('div', { class: 'list' }, list.map((c) => h('button', { type: 'button', class: 'row-item', onClick: () => void go(c) },
        avatar(c.kind === 'group' ? convTitle(c) : c.peer ?? '?', 44, c.kind === 'group'), h('span', { class: 'ri-main' }, h('span', { class: 'ri-name' }, convTitle(c))), icon('send', 'chev'))))
      : h('p', { class: 'empty small' }, 'No other chats yet')))
}

/** Voice: play/pause (44 px), a waveform (drawn from the id — stable for a message), the time that counts down; meta inline */
function voicePlayer(m: Message, meta: HTMLElement): HTMLElement {
  const dur = m.media?.duration_ms ?? 0
  const audio = new Audio()
  audio.preload = 'none'
  const bars = 28
  let seed = hue(m.id)
  const heights = Array.from({ length: bars }, () => { seed = (seed * 1103515245 + 12345) >>> 0; return 25 + (seed % 75) })
  const wave = h('span', { class: 'wave', 'aria-hidden': 'true' }, heights.map((v) => h('i', { style: `height:${v}%` })))
  const time = h('span', { class: 'v-time' }, mmss(dur))
  const btn = h('button', { type: 'button', class: 'v-play', 'aria-label': 'Play voice message' }, icon('play'))
  const paint = () => {
    const p = audio.duration ? audio.currentTime / audio.duration : 0
    wave.querySelectorAll('i').forEach((b, i) => b.classList.toggle('on', i / bars < p))
    time.textContent = mmss(audio.paused && !audio.currentTime ? dur : (audio.duration || dur / 1000) * 1000 - audio.currentTime * 1000)
  }
  audio.ontimeupdate = paint
  audio.onended = () => { btn.replaceChildren(icon('play')); audio.currentTime = 0; paint() }
  btn.onclick = async (e) => {
    e.stopPropagation()
    if (!audio.src) {
      if (!m.media) return
      try { audio.src = await authedUrl(m.media.url) } catch { return banner('This voice message is unavailable', { kind: 'error' }) }
    }
    if (audio.paused) {
      document.querySelectorAll('audio, video.note-v').forEach((x) => { if (x !== audio) (x as HTMLMediaElement).pause() })
      void audio.play(); btn.replaceChildren(icon('pause')); btn.setAttribute('aria-label', 'Pause')
    } else { audio.pause(); btn.replaceChildren(icon('play')); btn.setAttribute('aria-label', 'Play voice message') }
  }
  return h('span', { class: 'voice-player' }, btn, h('span', { class: 'v-body' }, wave, h('span', { class: 'v-foot' }, time, meta)))
}

/** Video note: a bare circle with a progress ring; plays silently in a loop, a tap — from the start with sound */
function notePlayer(m: Message): HTMLElement {
  const v = h('video', { class: 'note-v', playsInline: true, muted: true, loop: true, preload: 'metadata' }) as HTMLVideoElement
  const ring = h('span', { class: 'ring' })
  ring.innerHTML = '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="48" pathLength="1"/></svg>'
  const circle = ring.querySelector('circle')!
  const dur = h('span', { class: 'n-dur' }, icon('note'), mmss(m.media?.duration_ms ?? 0))
  const box = h('button', { type: 'button', class: 'note-box', 'aria-label': 'Play video message with sound' }, v, ring, dur)
  if (m.media) authedUrl(m.media.url).then((u) => { v.src = u; void v.play().catch(() => {}) }).catch(() => box.replaceWith(h('span', { class: 'hint' }, 'Video unavailable')))
  v.ontimeupdate = () => { if (!v.muted && v.duration) circle.style.strokeDashoffset = String(1 - v.currentTime / v.duration) }
  box.onclick = (e) => {
    e.stopPropagation()
    if (v.muted) { v.muted = false; v.loop = false; v.currentTime = 0; void v.play(); box.classList.add('sound') }
    else if (v.paused) void v.play()
    else v.pause()
  }
  v.onended = () => { v.muted = true; v.loop = true; circle.style.strokeDashoffset = '1'; box.classList.remove('sound'); void v.play().catch(() => {}) }
  return box
}

/**
 * Hologram: the sender's own frame as a poster, "View in your room", duration. One-time: never a face, and once the
 * recipient has opened it — "Opened", no way to invite a re-watch. Own cards: who opened it ("Opened 08:31", "2 of 3").
 */
function holoCard(m: Message, mine: boolean, conv: Conv): HTMLElement {
  const hl = m.holo!
  const ready = hl.status === 'ready'
  const used = !mine && !!hl.once && (!!hl.viewed_at || openedHere.has(m.id))
  const art = h('div', { class: `holo-art${hl.once ? ' once' : ''}${used ? ' used' : ''}` })
  if (ready && hl.poster && !hl.once) authedUrl(hl.poster).then((u) => { art.style.backgroundImage = `url("${u}")`; art.classList.add('has-poster') }).catch(() => {})
  if (hl.once || !hl.poster) art.append(holoDemo())
  const chips = h('div', { class: 'holo-chips' },
    hl.once ? h('span', { class: 'hchip' }, 'One-time') : null,
    hl.duration_ms ? h('span', { class: 'hchip' }, mmss(hl.duration_ms)) : null)
  const status = mine ? openedText(hl, conv.kind === 'group') : null
  let foot: HTMLElement
  if (used) foot = h('div', { class: 'holo-foot muted' }, icon('check'), 'Opened')
  else if (ready) {
    foot = h('div', { class: 'holo-foot' }, h('span', { class: 'cta' }, icon('play'), mine ? 'View' : hl.opened_at ? 'Watch again' : 'View in your room'),
      status ? h('span', { class: `hstatus${hl.opened?.count ? ' seen' : ''}` }, status) : null)
  } else if (hl.status === 'failed') foot = h('div', { class: 'holo-foot error' }, mine ? 'Could not process — record again' : 'Could not be processed')
  else if (hl.status === 'expired') foot = h('div', { class: 'holo-foot muted' }, 'Expired')
  else {
    const p = Math.round((hl.progress ?? 0) * 100)
    art.classList.add('processing')
    foot = h('div', { class: 'holo-foot' }, h('span', { class: 'proc' }, h('span', { class: 'spin', 'aria-hidden': 'true' }), `Preparing… ${p}%`))
  }
  const card = h('div', { class: 'holo-card' }, art, chips, foot,
    mine && hl.url && !hl.once ? h('button', { type: 'button', class: 'holo-link', onClick: (e: Event) => { e.stopPropagation(); void share('A hologram for you — open it to see me in your room', hl.url!) }, 'aria-label': 'Share hologram link' }, icon('share')) : null)
  if (ready && !used) {
    card.setAttribute('role', 'button')
    card.setAttribute('aria-label', mine ? 'View your hologram' : 'View the hologram in your room')
    card.onclick = () => view(hl, m)
  }
  if (hl.status === 'queued' || hl.status === 'processing') void pollHolo(m)
  return card
}

// ---------------- voice and video note recording: bar with timer, cancel, preview, send ----------------
const LIMIT_MS = { voice: 299_000, video_note: 59_000 }
interface Rec {
  mr: MediaRecorder; stream: MediaStream; chunks: Blob[]; kind: 'voice' | 'video_note'; cid: string; started: number; timer: number
  preview?: HTMLElement; cancelled?: boolean; facing: 'user' | 'environment'; audio?: AudioContext
}
let rec: Rec | null = null
function stopRecording(save: boolean) {
  if (!rec) return
  const r = rec
  rec = null
  clearInterval(r.timer)
  r.cancelled = !save
  if (r.mr.state !== 'inactive') r.mr.stop()
  r.stream.getTracks().forEach((tr) => tr.stop())
  void r.audio?.close().catch(() => {})
  if (!save) { r.preview?.remove(); restoreComposer() }
}
function restoreComposer() {
  const bar = document.getElementById('rec-bar')
  const comp = document.getElementById('compose')
  bar?.remove()
  document.querySelector('.note-live')?.remove()
  if (comp) comp.hidden = false
}
async function startRecording(cid: string, kind: 'voice' | 'video_note', facing: 'user' | 'environment' = 'user') {
  if (rec) return
  let stream: MediaStream
  try { stream = await navigator.mediaDevices.getUserMedia(kind === 'voice' ? { audio: true } : { audio: true, video: { facingMode: facing, width: 480, height: 480 } }) }
  catch { return banner(kind === 'voice' ? 'Allow the microphone to record voice messages' : 'Allow the camera and microphone to record video messages', { kind: 'error' }) }
  const mr = new MediaRecorder(stream)
  const r: Rec = { mr, stream, chunks: [], kind, cid, started: Date.now(), timer: 0, facing }
  rec = r
  mr.ondataavailable = (e) => { if (e.data.size) r.chunks.push(e.data) }
  mr.onstop = () => { if (!r.cancelled && r.chunks.length) previewRecording(r.cid, r.kind, new Blob(r.chunks, { type: mr.mimeType }), Date.now() - r.started, r.preview) }
  mr.start(250)
  const time = h('span', { class: 'rec-time', 'aria-live': 'off' }, '0:00')
  const limit = h('span', { class: 'rec-limit' }, `/ ${mmss(LIMIT_MS[kind] + 1000)}`)
  // voice: a live level meter — you see the microphone hears you (WhatsApp/Telegram)
  const level = h('span', { class: 'rec-level', 'aria-hidden': 'true' }, Array.from({ length: 16 }, () => h('i')))
  if (kind === 'voice') {
    try {
      const ctx = new AudioContext()
      const an = ctx.createAnalyser()
      an.fftSize = 256
      ctx.createMediaStreamSource(stream).connect(an)
      r.audio = ctx
      const buf = new Uint8Array(an.fftSize)
      const bars = [...level.querySelectorAll('i')]
      const loop = () => {
        if (rec !== r) return
        an.getByteTimeDomainData(buf)
        let peak = 0
        for (const v of buf) peak = Math.max(peak, Math.abs(v - 128))
        const lv = Math.min(1, peak / 64)
        bars.push(bars.shift()!) // scroll left: the newest level on the right
        bars[bars.length - 1].style.height = `${12 + lv * 88}%`
        level.replaceChildren(...bars)
        requestAnimationFrame(loop)
      }
      requestAnimationFrame(loop)
    } catch { /* no Web Audio — no meter, recording still works */ }
  }
  const bar = h('div', { class: 'rec-bar', id: 'rec-bar', role: 'status' },
    iconBtn('trash', 'Cancel recording', () => stopRecording(false), 'rec-cancel'),
    h('span', { class: 'rec-dot', 'aria-hidden': 'true' }), time, limit,
    kind === 'voice' ? level : h('span', { class: 'rec-label' }, 'Recording video'),
    iconBtn('stop', 'Stop recording', () => stopRecording(true), 'rec-stop'))
  const comp = document.getElementById('compose')
  if (comp) { comp.hidden = true; comp.after(bar) }
  if (kind === 'video_note') {
    // Telegram: a big circle in the middle over a dimmed chat — you see yourself; flip switches the camera (starts over)
    const v = h('video', { class: `note-live-v${facing === 'user' ? ' mirror' : ''}`, muted: true, playsInline: true, autoplay: true }) as HTMLVideoElement
    v.srcObject = stream
    const flip = iconBtn('flip', 'Switch camera', () => {
      const next = r.facing === 'user' ? 'environment' : 'user'
      stopRecording(false)
      void startRecording(cid, 'video_note', next)
    }, 'note-flip')
    const live = h('div', { class: 'note-live' }, h('div', { class: 'note-circle rec' }, v), flip)
    document.querySelector('.feed-wrap')?.append(live)
    r.preview = live
  }
  r.timer = window.setInterval(() => {
    const ms = Date.now() - r.started
    time.textContent = mmss(ms)
    if (ms >= LIMIT_MS[kind]) stopRecording(true) // the limit — stop and offer to send, not silently
  }, 250)
}
function previewRecording(cid: string, kind: 'voice' | 'video_note', blob: Blob, ms: number, live?: HTMLElement) {
  live?.remove()
  const url = URL.createObjectURL(blob)
  const bar = document.getElementById('rec-bar')
  if (!bar || openChat !== cid) return
  const media = kind === 'voice' ? new Audio(url) : null
  const play = iconBtn('play', 'Listen', () => { if (!media) return; media.paused ? void media.play() : media.pause() }, 'rec-play')
  if (media) { media.onplay = () => play.replaceChildren(icon('pause')); media.onpause = () => play.replaceChildren(icon('play')) }
  if (kind === 'video_note') {
    // the preview plays with sound once (tap to replay), like the sent bubble
    const v = h('video', { class: 'note-live-v', src: url, playsInline: true, autoplay: true, loop: true, muted: true }) as HTMLVideoElement
    const circle = h('button', { type: 'button', class: 'note-circle preview', 'aria-label': 'Play with sound' }, v)
    circle.onclick = () => { v.muted = !v.muted; v.currentTime = 0; void v.play() }
    document.querySelector('.feed-wrap')?.append(h('div', { class: 'note-live' }, circle))
  }
  bar.className = 'rec-bar preview'
  bar.replaceChildren(
    iconBtn('trash', 'Discard', () => { URL.revokeObjectURL(url); restoreComposer() }, 'rec-cancel'),
    ...(media ? [play] : []),
    h('span', { class: 'rec-time' }, mmss(ms)),
    h('span', { class: 'rec-label' }, kind === 'voice' ? 'Voice message' : 'Video message'),
    iconBtn('send', 'Send', () => { restoreComposer(); void sendMedia(cid, kind, blob) }, 'rec-send'))
}
async function sendMedia(cid: string, kind: 'voice' | 'video_note', blob: Blob) {
  const form = new FormData()
  form.append('kind', kind)
  form.append('file', blob, `${kind}.${blob.type.includes('mp4') ? 'mp4' : 'webm'}`)
  banner(kind === 'voice' ? 'Sending voice message…' : 'Sending video message…', { ms: 15000 })
  const up = await api<{ media_id?: string }>('/api/v2/media', { method: 'POST', body: form })
  if (up.status !== 201) return failed(up)
  const r = await api<Message>(`/api/v2/conversations/${cid}/messages`, { method: 'POST', json: { kind, media_id: up.body.media_id, ...(replyTo ? { reply_to: replyTo.id } : {}) }, headers: { 'Idempotency-Key': uid() } })
  hideBanner()
  if (r.status !== 201) return failed(r)
  replyTo = null
  composerShowReply()
  appendMessage(r.body)
}

// ---------------- holo: recording is the real studio, viewing is the real viewer (full screen, no web chrome) ----------------
const sheet = document.getElementById('sheet')!
const frame = document.getElementById('sheet-frame') as HTMLIFrameElement
function openSheet(title: string, src: string) {
  stopRecording(false)
  document.getElementById('sheet-title')!.textContent = title
  frame.src = src
  sheet.hidden = false
  sheet.focus()
}
/** The holo being viewed: when the viewer closes, its card turns "Opened" at once and the author learns it */
let viewing: Message | null = null
const openedHere = new Set<string>()
function closeSheet() {
  sheet.hidden = true
  frame.src = 'about:blank'
  const v = viewing
  viewing = null
  const refresh = () => { if (openChat) void chat(openChat, true) }
  if (v && v.author !== account?.nick) {
    openedHere.add(v.id)
    void api(`/api/v2/conversations/${v.conversation_id}/messages/${v.id}/opened`, { method: 'POST' }).finally(refresh)
  } else refresh()
}
document.getElementById('sheet-close')!.onclick = closeSheet
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !sheet.hidden && !overlayClose) closeSheet() })

let holoTarget: string | null = null
function recordHolo(cid?: string) {
  holoTarget = cid ?? null
  // the studio shows who it is for ("Hologram → @anna") — the app knows the chat
  const c = cid && openConv?.id === cid ? openConv : null
  const to = c ? `&to=${encodeURIComponent(convTitle(c))}` : ''
  openSheet('New hologram', `/?app=1&profile=${PROFILE}${to}`)
}
/** With the account token: the author views any number of times, a one-time recipient — their single time */
function view(hl: HoloView, m?: Message) {
  viewing = m ?? null
  openSheet('Hologram', `/m/${hl.token}?app=1&profile=${PROFILE}`)
}

async function attachHolo(cid: string, holoId: string) {
  const r = await api<Message>(`/api/v2/conversations/${cid}/messages`, { method: 'POST', json: { kind: 'holo', holo_id: holoId }, headers: { 'Idempotency-Key': `holo-${holoId}` } })
  if (r.status !== 201) failed(r)
  return r.status === 201
}

window.addEventListener('message', (e) => {
  if (e.origin !== location.origin || e.source !== frame.contentWindow) return
  const d = e.data as { type?: string } & Record<string, any>
  if (d.type === 'holo:sent') {
    // in the app the chat message appears at once — "preparing…"; the recording screen closes by itself
    if (holoTarget) {
      const cid = holoTarget
      void attachHolo(cid, d.id).then((ok) => { if (ok) setTimeout(() => { if (!sheet.hidden) { closeSheet(); banner('Hologram sent — it is being prepared in the chat') } }, 1200) })
    } else void pickRecipient(d.id, d.url)
  } else if (d.type === 'holo:locked') {
    const f = (d.features as string[])[0]
    banner(`${(d.features as string[]).map(featureName).join(', ')} — part of a paid pack`, { action: { label: 'See options', run: () => { closeSheet(); void store(f) } }, ms: 9000 })
  }
})

async function pickRecipient(holoId: string, url: string) {
  sheet.hidden = true; frame.src = 'about:blank'
  const [c, f] = await Promise.all([api<{ conversations: Conv[] }>('/api/v2/conversations'), api<Friends>('/api/v2/friends')])
  const convs = c.body.conversations ?? []
  const withDirect = new Set(convs.filter((x) => x.kind === 'direct').map((x) => x.peer))
  const send = async (cid: string) => { if (await attachHolo(cid, holoId)) void chat(cid) }
  const targets = [
    ...convs.map((x) => ({ label: convTitle(x), ava: avatar(x.kind === 'group' ? convTitle(x) : x.peer ?? '?', 44, x.kind === 'group'), go: () => send(x.id) })),
    ...(f.body.friends ?? []).filter((x) => !withDirect.has(x.nick)).map((x) => ({ label: `@${x.nick}`, ava: avatar(x.nick, 44), go: async () => {
      const r = await api<Conv>('/api/v2/conversations', { method: 'POST', json: { kind: 'direct', nick: x.nick } })
      if (r.status === 200) await send(r.body.id)
    } })),
  ]
  mount('other', top('Send to…', () => void chats()), h('div', { class: 'body' },
    targets.length ? h('div', { class: 'list' }, targets.map((x) => h('button', { type: 'button', class: 'row-item', onClick: () => void x.go() }, x.ava, h('span', { class: 'ri-main' }, h('span', { class: 'ri-name' }, x.label)), icon('send', 'chev'))))
      : h('p', { class: 'empty small' }, 'No friends here yet — share the link instead:'),
    h('div', { class: 'card' }, h('h3', {}, 'Or send as a link'), h('p', { class: 'sub' }, 'Opens in any browser, even without the app.'),
      h('button', { type: 'button', class: 'wide', onClick: () => void share('A hologram for you — open it to see me in your room', url) }, icon('share'), 'Share link'))))
}

const polling = new Set<string>()
async function pollHolo(m: Message) {
  const hl = m.holo!
  if (polling.has(hl.id)) return
  polling.add(hl.id)
  try {
    for (let delay = 1500; ; delay = Math.min(8000, delay * 1.3)) {
      await new Promise((res) => setTimeout(res, delay))
      if (openChat !== m.conversation_id) return
      const r = await api<{ status: string; progress?: number }>(`/api/v1/messages/${hl.id}/status`)
      const s = r.status === 404 ? 'failed' : r.body.status
      if (s === 'ready' || s === 'failed') { void chat(m.conversation_id, true); return } // a fresh view also brings the poster and duration
      const p = feedEl?.querySelector<HTMLElement>(`[data-id="${m.id}"] .proc`)
      if (p) p.lastChild!.textContent = `Preparing… ${Math.round((r.body.progress ?? 0) * 100)}%`
    }
  } finally { polling.delete(hl.id) }
}

// ---------------- profile ----------------
const PRO_SKUS = ['pro', 'pro.year']
const proEnt = () => ents.find((e) => PRO_SKUS.includes(e.sku))
/** "Pro · renews 11 Nov" for a store subscription, "Pro · until 18 Oct" for a gift/promo/invite bonus, "Pro" otherwise */
function proLine(e: Ent): string {
  const d = e.expires_at ? new Date(e.expires_at).toLocaleDateString([], { day: 'numeric', month: 'short' }) : ''
  if (!d) return 'Pro'
  return e.source === 'purchase' ? `Pro · renews ${d}` : `Pro · until ${d}`
}
const SOURCE: Record<string, string> = { purchase: '', grant: 'gift', promo: 'promo code', referral: 'invite bonus' }
async function profile() {
  await loadRights()
  const eco = await api<{ products: { id: string; name: string; url?: string; current?: boolean }[] }>('/api/v1/ecosystem').then((r) => r.body.products ?? []).catch(() => [])
  const live = eco.filter((p) => p.url && !p.current)
  const pro = proEnt()
  const promo = h('input', { placeholder: 'Promo code', autocapitalize: 'characters', 'aria-label': 'Promo code', spellcheck: false })
  const apply = h('button', { type: 'button', disabled: true }, 'Apply')
  promo.oninput = () => { apply.disabled = promo.value.trim().length < 3 }
  apply.onclick = async () => {
    const r = await api('/api/v2/promo/redeem', { method: 'POST', json: { code: promo.value.trim() } })
    if (r.status !== 200) return banner(r.status === 404 ? 'No such promo code' : r.body.code === 'used' ? 'You have already used this code' : human(r), { kind: 'error' })
    banner('Promo code applied — enjoy!'); void profile()
  }
  const packs = ents.filter((e) => !PRO_SKUS.includes(e.sku))
  mount('profile', top('Profile', undefined, iconBtn('settings', 'Settings', () => void settings())), h('div', { class: 'body' },
    h('div', { class: 'profile-head' }, avatar(account?.nick ?? '?', 84), h('h2', {}, `@${account?.nick}`), h('span', { class: `plan-badge${pro ? ' pro' : ''}` }, pro ? proLine(pro) : packs.length ? 'Free + packs' : 'Free'),
      DEV ? h('p', { class: 'dev' }, `account ${account?.account_id} · ${catalog.enforced ? 'rights enforced (402)' : 'rights not enforced'}`) : null),
    pro ? null : h('button', { type: 'button', class: 'pro-mini', onClick: () => void store() },
      h('span', { class: 'pm-glow', 'aria-hidden': 'true' }), h('span', { class: 'pm-text' }, h('b', {}, 'HOLO Pro'), h('span', {}, 'Try 7 days free · every effect, Ultra quality')), icon('chevron')),
    ents.length ? h('div', { class: 'card plan' }, h('div', { class: 'plan-top' }, h('h3', {}, 'Your plan'),
      pro && pro.source === 'purchase' ? h('button', { type: 'button', class: 'link', onClick: () => void manageSubscription() }, 'Manage') : null),
    ents.map((e) => h('div', { class: 'ent' }, icon(PRO_SKUS.includes(e.sku) ? 'star' : 'spark', 'accent'),
      h('span', { class: 'ent-name' }, SKU[e.sku]?.name ?? e.sku, pro && !PRO_SKUS.includes(e.sku) ? h('small', {}, ' · also included in Pro') : null),
      h('span', { class: 'ent-src' }, [SOURCE[e.source], e.expires_at ? `${e.source === 'purchase' ? 'renews' : 'until'} ${new Date(e.expires_at).toLocaleDateString([], { day: 'numeric', month: 'short' })}` : PRO_SKUS.includes(e.sku) ? 'active' : 'yours forever'].filter(Boolean).join(' · '))))) : null,
    inviteCard(),
    h('div', { class: 'card' }, h('h3', {}, 'Promo code'), h('div', { class: 'field' }, promo, apply)),
    h('div', { class: 'list menu-list' },
      h('button', { type: 'button', class: 'menu-item', onClick: () => void store() }, icon('star'), 'Store', icon('chevron', 'chev')),
      h('button', { type: 'button', class: 'menu-item', onClick: () => void settings() }, icon('settings'), 'Settings', icon('chevron', 'chev')),
      h('button', { type: 'button', class: 'menu-item', onClick: () => void transferScreen() }, icon('phone'), 'Move to another phone', icon('chevron', 'chev')),
      h('button', { type: 'button', class: 'menu-item danger', onClick: () => deleteScreen() }, icon('trash'), 'Delete account', icon('chevron', 'chev'))),
    // other HOLO products: one quiet row, only what is live — "soon" entries are noise in a profile
    live.length ? h('div', { class: 'eco-row' }, h('span', { class: 'eco-label' }, 'More from HOLO'),
      ...live.map((p) => h('a', { class: 'eco-link', href: p.url, target: '_blank', rel: 'noopener' }, p.name.replace(/^HOLO /, ''), ' ↗'))) : null),
  tabsEl('profile'))
}
/** In the app: the system subscription page (App Store / Google Play) — cancel, change plan, refunds live there */
async function manageSubscription() {
  await confirmDialog({ title: 'Manage your subscription', text: 'Change or cancel HOLO Pro in your App Store / Google Play subscriptions. In the app this opens the system page.', ok: 'Got it' })
}

// ---------------- settings ----------------
const QUIET = `holo.app.${PROFILE}.quiet`
const quiet = () => get<boolean>(QUIET, false)
function applyTheme(choice: 'system' | 'light' | 'dark') {
  // the same key the web pages use (ui/prefs.ts): one choice for the whole site
  try { if (choice === 'system') localStorage.removeItem('holo.theme'); else localStorage.setItem('holo.theme', choice) } catch { /* private mode */ }
  const sys = window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
  document.documentElement.dataset.theme = choice === 'system' ? sys : choice
}
async function settings() {
  const me = await api<Account>('/api/v2/me')
  if (me.status === 200) account = { ...account!, ...me.body }
  const themeNow = (() => { try { return (localStorage.getItem('holo.theme') as 'light' | 'dark' | null) ?? 'system' } catch { return 'system' } })()
  const seg = <T extends string>(name: string, opts: [T, string][], value: T, onPick: (v: T) => void) => {
    const group = h('div', { class: 'segmented', role: 'radiogroup', 'aria-label': name })
    const paint = (v: T) => group.querySelectorAll<HTMLButtonElement>('button').forEach((b) => { const on = b.dataset.v === v; b.classList.toggle('on', on); b.setAttribute('aria-checked', String(on)) })
    group.append(...opts.map(([v, label]) => h('button', { type: 'button', role: 'radio', 'data-v': v, onClick: () => { paint(v); onPick(v) } }, label)))
    paint(value)
    return group
  }
  const quietToggle = h('input', { type: 'checkbox', checked: quiet(), 'aria-label': 'Pause notifications' }) as HTMLInputElement
  quietToggle.onchange = () => { put(QUIET, quietToggle.checked); banner(quietToggle.checked ? 'Notifications paused in this app' : 'Notifications are on') }
  const lang = navigator.language || 'en'
  mount('other', top('Settings', () => void profile()), h('div', { class: 'body' },
    h('h3', { class: 'section' }, 'Appearance'),
    h('div', { class: 'card' }, seg('Theme', [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']], themeNow, (v) => applyTheme(v)),
      h('p', { class: 'sub' }, 'Holograms always play on a dark stage — they glow best there.')),
    h('h3', { class: 'section' }, 'Notifications'),
    h('div', { class: 'card' },
      h('label', { class: 'switch-row' }, h('span', {}, h('b', {}, 'Pause all notifications'), h('small', {}, 'No banners while you use the app. To mute one chat, use its ⋯ menu.')), quietToggle),
      h('p', { class: 'sub' }, 'Sounds and lock-screen alerts follow your phone\'s notification settings for HOLO.')),
    h('h3', { class: 'section' }, 'Privacy'),
    h('div', { class: 'card' }, h('p', { class: 'card-label' }, 'Who can add me by nick'),
      seg('Who can add me by nick', [['everyone', 'Everyone'], ['invite', 'Only with my invite link']], account?.add_policy ?? 'everyone', async (v) => {
        const r = await api<{ add_policy: 'everyone' | 'invite' }>('/api/v2/me', { method: 'PATCH', json: { add_policy: v } })
        if (r.status !== 200) return failed(r)
        account = { ...account!, add_policy: r.body.add_policy }
        banner(v === 'invite' ? 'Only people with your invite link can add you now' : 'Anyone who knows your nick can send a request')
      }),
      h('p', { class: 'sub' }, 'Blocked people never see you either way. Your invite link is in Contacts.')),
    h('h3', { class: 'section' }, 'Language'),
    h('div', { class: 'card' }, h('p', { class: 'sub' }, `HOLO follows your phone's language (${new Intl.DisplayNames([lang], { type: 'language' }).of(lang.split('-')[0]) ?? lang}). Change it in the phone's settings.`)),
    h('p', { class: 'free-note center' }, 'HOLO Messenger · prototype')))
}

/** Transfer: the code big, as a QR, copy, a 10-minute countdown, cancel (rotates the code to an unknown one) */
async function transferScreen() {
  const r = await api<{ code: string; expires_in_s: number }>('/api/v2/me/transfer', { method: 'POST' })
  if (r.status !== 200) return failed(r)
  const code = r.body.code
  const until = Date.now() + r.body.expires_in_s * 1000
  const left = h('span', { class: 'countdown', 'aria-live': 'off' })
  const qr = h('img', { class: 'qr', alt: `QR code for ${code}` })
  void QRCode.toDataURL(code, { margin: 1, width: 220, color: { dark: '#0e1621', light: '#ffffff' } }).then((u: string) => { qr.src = u })
  const tickT = () => {
    const ms = until - Date.now()
    if (ms <= 0) { left.textContent = 'Expired'; clearInterval(iv); codeEl.classList.add('expired'); return }
    left.textContent = `Valid for ${mmss(ms)}`
  }
  const iv = window.setInterval(tickT, 500)
  const codeEl = h('p', { class: 'transfer-code', 'aria-label': code.split('').join(' ') }, `${code.slice(0, 5)} ${code.slice(5)}`)
  mount('other', top('Move to another phone', () => void profile()), h('div', { class: 'body narrow center-col' },
    h('p', { class: 'lead' }, 'On the new phone choose "I already have an account" and enter this code — or scan the QR.'),
    qr, codeEl, left,
    h('button', { type: 'button', class: 'primary wide', onClick: () => void copyText(code, 'Code copied') }, icon('copy'), 'Copy code'),
    h('button', { type: 'button', class: 'wide', onClick: () => void transferScreen() }, 'Get a new code'),
    h('button', { type: 'button', class: 'link', onClick: async () => { await api('/api/v2/me/transfer', { method: 'POST' }); banner('The code is cancelled'); void profile() } }, 'Cancel — keep the account on this phone'),
    h('p', { class: 'hint' }, 'After the move this phone will be signed out.')))
  leaveScreen = () => clearInterval(iv)
  tickT()
}

/** Deleting the account: what will be lost, and the nick typed by hand — no accidental taps */
function deleteScreen() {
  const nick = account?.nick ?? ''
  const input = h('input', { placeholder: nick, autocapitalize: 'off', autocomplete: 'off', spellcheck: false, 'aria-label': `Type ${nick} to confirm` })
  const btn = h('button', { type: 'button', class: 'danger-fill wide', disabled: true }, 'Delete my account')
  input.oninput = () => { btn.disabled = input.value.trim().replace(/^@/, '').toLowerCase() !== nick }
  btn.onclick = async () => {
    btn.disabled = true
    const r = await api('/api/v2/me', { method: 'DELETE', json: { confirm: true } })
    if (r.status !== 204) { btn.disabled = false; return failed(r) }
    localStorage.removeItem(K.token); localStorage.removeItem(K.account); token = null
    location.reload()
  }
  mount('other', top('Delete account', () => void profile()), h('div', { class: 'body narrow' },
    h('p', { class: 'lead' }, 'This cannot be undone. When you delete your account:'),
    h('ul', { class: 'consequences' },
      h('li', {}, 'your messages disappear from all chats'),
      h('li', {}, 'your holograms, voice and video messages are deleted'),
      h('li', {}, 'you leave all groups and friends lists'),
      h('li', {}, `the nick @${nick} becomes free for anyone`),
      h('li', {}, 'a subscription is cancelled in the App Store / Google Play, not here')),
    h('label', { class: 'confirm-label' }, `Type ${nick} to confirm`, input),
    btn))
}

// ---------------- store ----------------
/**
 * Display data for the catalog. Prices here are illustrative: the real app shows the store's localized prices; the free
 * trial is the store's introductory offer (StoreKit / Play Billing) — the server grants nothing without a transaction
 */
const SKU: Record<string, { name: string; tagline: string; price: string }> = {
  pro: { name: 'HOLO Pro', tagline: 'Every effect, the best quality and Ultra', price: '$4.99 / month' },
  'pro.year': { name: 'HOLO Pro · yearly', tagline: 'Every effect, the best quality and Ultra', price: '$39.99 / year' },
  'quality.high': { name: 'High quality', tagline: 'Sharper depth for volumetric holograms', price: '$1.99' },
  'quality.max': { name: 'Max quality', tagline: 'The most detailed depth, includes High', price: '$3.99' },
  'pack.fire': { name: 'Fire pack', tagline: 'Demon, smolder, burn and ash', price: '$2.99' },
  'pack.elements': { name: 'Elements pack', tagline: 'Ice, electricity and gold', price: '$2.99' },
  'pack.digital': { name: 'Digital pack', tagline: 'Digital and holo rain', price: '$1.99' },
}
/** How an effect moves, for its living swatch (CSS only — no WebGL per tile) */
const SWATCH_FX: Record<string, string> = { demon: 'ember', smolder: 'ember', burn: 'ember', ash: 'ash', ice: 'frost', electric: 'spark', gold: 'shine', digital: 'rain', holo_rain: 'rain', vhs: 'glitch', ghost: 'drift' }
/** A living swatch of an effect from its preset colors — a glimpse of the look without loading video */
function swatch(effectId: string): HTMLElement {
  const p = PRESETS[effectId as EffectId]
  const c = (v?: number[]) => (v ? `rgb(${v.map((x) => Math.round(x * 255)).join(',')})` : '#5ec8ff')
  return h('span', { class: `swatch fx-${SWATCH_FX[effectId] ?? 'scan'}`, title: t(`effect.${effectId}` as I18nKey), style: `--c1:${c(p?.tint)};--c2:${c(p?.tint2 ?? p?.tint)}` },
    h('span', { class: 'sw-fig', 'aria-hidden': 'true' }), h('span', { class: 'sw-fx', 'aria-hidden': 'true' }))
}
let proPeriod: 'pro' | 'pro.year' = 'pro.year'
async function store(focus?: string) {
  await loadRights()
  const owned = (p: Product) => p.features.every((f) => features.has(f))
  const proActive = !!proEnt()
  const bought = (p: Product) => ents.some((e) => e.sku === p.sku)
  const buy = async (p: Product, btn: HTMLButtonElement) => {
    btn.disabled = true
    // in the app — StoreKit 2 / Play Billing; here — a test receipt, the server verifies it (docs/mobile/06)
    const receipt = `fake:${uid()}${uid()}:${p.sku}`
    const r = await api('/api/v2/purchases', { method: 'POST', json: { store: 'apple', product_id: p.sku, receipt } })
    if (r.status !== 200) { btn.disabled = false; return failed(r) }
    put(K.receipts, [...get<{ sku: string; receipt: string }[]>(K.receipts, []), { sku: p.sku, receipt }])
    await loadRights()
    celebrate(p)
  }
  const restore = async () => {
    const list = get<{ sku: string; receipt: string }[]>(K.receipts, [])
    for (const x of list) await api('/api/v2/purchases', { method: 'POST', json: { store: 'apple', product_id: x.sku, receipt: x.receipt } })
    banner(list.length ? 'Purchases restored' : 'No purchases to restore'); void store()
  }
  const proM = catalog.products.find((p) => p.sku === 'pro')
  const proY = catalog.products.find((p) => p.sku === 'pro.year')
  const others = catalog.products.filter((p) => !PRO_SKUS.includes(p.sku))
  const target = focus ? (others.find((p) => p.features.includes(focus as never) && !owned(p)) ?? (focus === 'pro' ? proM : undefined) ?? proM) : undefined
  const buyBtn = (p: Product, cls = 'primary') => {
    if (bought(p)) return h('span', { class: 'owned' }, icon('check'), 'Owned')
    if (owned(p) && proActive) return h('span', { class: 'owned incl' }, icon('star'), 'Included in Pro')
    const b = h('button', { type: 'button', class: cls }, `Buy · ${SKU[p.sku]?.price ?? ''}`) as HTMLButtonElement
    b.onclick = () => void buy(p, b)
    return b
  }
  const effectsOf = (p: Product) => p.features.filter((f) => f.startsWith('effect:')).map((f) => f.slice(7))
  const productCard = (p: Product) => h('div', { class: `card product${target === p ? ' focus' : ''}`, 'data-sku': p.sku },
    effectsOf(p).length ? h('div', { class: 'swatches' }, effectsOf(p).map(swatch)) : h('div', { class: 'quality-art', 'aria-hidden': 'true' }, h('span', {}), h('span', {}), h('span', {})),
    h('h3', {}, SKU[p.sku]?.name ?? p.sku), h('p', { class: 'sub' }, SKU[p.sku]?.tagline ?? p.features.map(featureName).join(', ')),
    buyBtn(p))
  // the Pro hero: plan switch (yearly is the better deal and the default), the store's free trial as the main action
  const hero = (() => {
    if (!proM) return null
    const box = h('div', { class: `pro-hero${target === proM ? ' focus' : ''}`, 'data-sku': 'pro' })
    const render = () => {
      const pick = proY && proPeriod === 'pro.year' ? proY : proM
      const cta = h('button', { type: 'button', class: 'primary wide' }, 'Try 7 days free') as HTMLButtonElement
      cta.onclick = () => void buy(pick, cta)
      box.replaceChildren(
        h('div', { class: 'ph-art', 'aria-hidden': 'true' }, holoDemo()),
        h('h2', {}, 'HOLO Pro'),
        h('ul', { class: 'benefits' }, h('li', {}, icon('check'), 'All 14 effects'), h('li', {}, icon('check'), 'High, Max and Ultra quality'), h('li', {}, icon('check'), 'New effects first')),
        ...(proActive ? [h('p', { class: 'owned big' }, icon('check'), proLine(proEnt()!))] : [
          proY ? h('div', { class: 'plan-switch', role: 'radiogroup', 'aria-label': 'Billing' },
            ...([['pro.year', 'Yearly', '$3.33 / mo · save 33%'], ['pro', 'Monthly', '$4.99 / mo']] as const).map(([sku, label, sub]) =>
              h('button', { type: 'button', role: 'radio', 'aria-checked': String(proPeriod === sku), class: proPeriod === sku ? 'on' : '', onClick: () => { proPeriod = sku; render() } }, h('b', {}, label), h('small', {}, sub)))) : null,
          cta,
          h('p', { class: 'fine' }, `Free for 7 days, then ${SKU[pick.sku].price}. Cancel anytime in the App Store / Google Play.`)].filter((x): x is NonNullable<typeof x> => !!x)))
    }
    render()
    return box
  })()
  const packs = others.filter((p) => p.sku.startsWith('pack.'))
  const qualities = others.filter((p) => p.sku.startsWith('quality.'))
  mount('store', top('Store', () => void profile()), h('div', { class: 'body' },
    hero,
    h('h3', { class: 'section' }, 'Effect packs'),
    h('div', { class: 'product-grid' }, packs.map(productCard)),
    h('h3', { class: 'section' }, 'Quality'),
    h('div', { class: 'product-grid' }, qualities.map(productCard)),
    h('p', { class: 'free-note' }, `Free forever: ${catalog.free.map(featureName).join(', ')}`),
    h('button', { type: 'button', class: 'link', onClick: () => void restore() }, 'Restore purchases'),
    DEV ? h('p', { class: 'dev' }, catalog.test_purchases ? 'Test receipts (fake:…)' : 'Stores not configured on this server') : null))
  if (target) requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-sku="${target.sku}"]`)?.scrollIntoView({ block: 'center' }))
}
/** After a purchase: a moment of celebration, and the invitation to use it right away */
function celebrate(p: Product) {
  const isPro = PRO_SKUS.includes(p.sku)
  openOverlay(h('div', { class: 'dialog celebrate' },
    h('div', { class: 'cel-art', 'aria-hidden': 'true' }, holoDemo(), ...Array.from({ length: 14 }, (_, i) => h('i', { class: 'confetti', style: `--i:${i}` }))),
    h('h3', {}, isPro ? 'Welcome to HOLO Pro' : `${SKU[p.sku]?.name ?? p.sku} is yours`),
    h('p', {}, isPro ? 'Every effect and quality is unlocked.' : `${SKU[p.sku]?.tagline ?? ''} — ready in the studio.`),
    h('div', { class: 'dialog-actions' },
      h('button', { type: 'button', onClick: () => { closeOverlay(); void store() } }, 'Later'),
      h('button', { type: 'button', class: 'primary', onClick: () => { closeOverlay(); recordHolo(openChat ?? undefined) } }, 'Try it now'))), 'Purchase complete', () => void store())
}

void boot()
