import '../net' // первым: заголовок для ngrok на всех запросах
// Прототип экранов мобильного приложения для эмулятора в браузере (docs/mobile/08). Не само приложение — его пишут
// отдельно (docs/mobile/02). Здесь видно, как экраны ложатся на API:
//   настоящее — аккаунт и ник (/api/v2/accounts, /me), права и замки, магазин (тестовые чеки), промокоды, рефералы,
//               запись голо (студия /?app=1) и просмотр (/m/<токен>?app=1), once и «автор не считается»;
//   макет     — друзья, чаты, текст, голосовые и видеокружки: API спроектировано (docs/mobile/04), не сделано;
//               хранится в этом браузере (localStorage), медиа — до перезагрузки.
import { initTheme } from '../ui/prefs'
import { t, type I18nKey } from '../i18n'

initTheme()

// ---------------- хранилище устройства ----------------
const K = { token: 'holo.app.token', account: 'holo.app.account' }
const get = <T>(k: string, d: T): T => { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v) as T } catch { return d } }
const put = (k: string, v: unknown) => { try { localStorage.setItem(k, JSON.stringify(v)) } catch { /* приватный режим */ } }

interface Account { account_id: string; nick: string | null; referral_code: string }
interface Holo { id: string; token: string; url: string; delete_key: string; lifetime: string; status: 'processing' | 'ready' | 'failed'; effect?: string; mode?: string }
interface Msg { id: string; from: string; at: number; kind: 'text' | 'voice' | 'video_note' | 'holo'; body?: string; media?: string; holo?: Holo }
interface Chat { id: string; kind: 'direct' | 'group'; title: string; members: string[]; msgs: Msg[] }
interface Mock { friends: { nick: string; since: number }[]; chats: Chat[] }
interface Product { sku: string; features: string[]; kind: 'non_consumable' | 'subscription' }
interface Catalog { free: string[]; products: Product[]; enforced?: boolean; test_purchases?: boolean }
interface Ent { sku: string; source: string; granted_at: string; expires_at?: string }

let token: string | null = get<string | null>(K.token, null)
let account: Account | null = get<Account | null>(K.account, null)
const mockKey = () => `holo.app.mock.${account?.account_id}`
const receiptsKey = () => `holo.app.receipts.${account?.account_id}`
let mock: Mock = { friends: [], chats: [] }
const saveMock = () => {
  // медиа (blob:) живут до перезагрузки — в хранилище не пишем
  put(mockKey(), { ...mock, chats: mock.chats.map((c) => ({ ...c, msgs: c.msgs.map((m) => (m.media ? { ...m, media: undefined } : m)) })) })
}
const uid = () => Math.random().toString(36).slice(2, 10)

// ---------------- запросы ----------------
async function api<T = any>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<{ status: number; body: T }> {
  const headers = new Headers(init.headers)
  if (token) headers.set('authorization', `Bearer ${token}`)
  if (init.json !== undefined) headers.set('content-type', 'application/json')
  const res = await fetch(path, { ...init, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body })
  return { status: res.status, body: await res.json().catch(() => ({})) as T }
}
let catalog: Catalog = { free: [], products: [] }
let features = new Set<string>()
let ents: Ent[] = []
async function loadRights() {
  const [c, e] = await Promise.all([api<Catalog>('/api/v2/catalog'), api<{ features: string[]; entitlements: Ent[] }>('/api/v2/me/entitlements')])
  if (c.status === 200) catalog = c.body
  if (e.status === 200) { features = new Set(e.body.features); ents = e.body.entitlements }
}

// ---------------- разметка ----------------
type Child = Node | string | null | undefined | false
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, any> = {}, ...kids: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue
    if (k.startsWith('on')) (el as any)[k.toLowerCase()] = v
    else if (k === 'class') el.className = v
    else (el as any)[k] = v
  }
  for (const c of kids) if (c) el.append(c)
  return el
}
const root = document.getElementById('app')!
const mount = (...kids: Child[]) => { stopRecording(); root.replaceChildren(...kids.filter(Boolean) as Node[]) }
const top = (title: string, back?: () => void, ...right: Child[]) =>
  h('header', { class: 'top' }, back && h('button', { class: 'icon', ariaLabel: 'Назад', onClick: back }, '‹'), h('h2', {}, title), ...right)
const mockNote = (what: string) => h('p', { class: 'mock' }, h('b', {}, 'Макет: '), what)

let toastTimer = 0
function toast(text: string, action?: { label: string; run: () => void }) {
  const el = document.getElementById('toast')!
  el.replaceChildren(h('span', {}, text), ...(action ? [h('button', { onClick: () => { el.hidden = true; action.run() } }, action.label)] : []))
  el.hidden = false
  clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => { el.hidden = true }, 6000)
}
const fmtTime = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
const featureName = (f: string) => {
  const [k, id] = f.split(':')
  return k === 'quality' ? `${t(`quality.${id}` as I18nKey)} (качество)` : t(`effect.${id}` as I18nKey)
}
const SKU_NAME: Record<string, string> = {
  'quality.high': 'Качество «Высокое»', 'quality.max': 'Качество «Максимум»', 'pack.fire': 'Пакет «Огонь»',
  'pack.elements': 'Пакет «Стихии»', 'pack.digital': 'Пакет «Цифра»', pro: 'Pro — всё, включая «Ультру»',
}

// ---------------- первый запуск: аккаунт без вопросов, потом ник ----------------
async function boot() {
  if (!token) {
    mount(top('holo'), h('div', { class: 'body' }, h('p', { class: 'empty' }, 'Создаём аккаунт на этом устройстве…')))
    const ref = new URLSearchParams(location.search).get('ref') ?? undefined
    let r = await api<{ account_id: string; token: string; referral_code: string; error?: string }>('/api/v2/accounts', { method: 'POST', json: ref ? { referral_code: ref } : {} })
    if (r.status === 422 && ref) { toast('Реферальный код не найден — аккаунт создан без него'); r = await api('/api/v2/accounts', { method: 'POST', json: {} }) }
    if (r.status !== 201) {
      mount(top('holo'), h('div', { class: 'body' }, h('p', { class: 'error' }, r.body.error ?? `ошибка ${r.status}`), h('button', { onClick: () => void boot() }, 'Повторить')))
      return
    }
    token = r.body.token
    put(K.token, token)
  }
  const me = await api<Account>('/api/v2/me')
  if (me.status === 401) { localStorage.removeItem(K.token); token = null; return void boot() } // сервер забыл аккаунт (другое хранилище)
  account = me.body
  put(K.account, account)
  mock = get<Mock>(mockKey(), { friends: [], chats: [] })
  await loadRights()
  if (!account.nick) return nickScreen()
  chats()
}

function nickScreen() {
  const input = h('input', { placeholder: 'ник: латиница, цифры, _ и .', autocapitalize: 'off', autocomplete: 'off', maxLength: 20 })
  const err = h('p', { class: 'error' })
  const save = async () => {
    const r = await api<{ nick?: string; error?: string }>('/api/v2/me', { method: 'PATCH', json: { nick: input.value.trim().toLowerCase() } })
    if (r.status !== 200) { err.textContent = r.body.error ?? `ошибка ${r.status}`; return }
    account!.nick = r.body.nick!
    put(K.account, account)
    chats()
  }
  input.onkeydown = (e) => { if (e.key === 'Enter') void save() }
  mount(top('Ваш ник'), h('div', { class: 'body' },
    h('p', { class: 'hint' }, 'По нику вас находят друзья. Больше ничего не спрашиваем: аккаунт уже создан на этом устройстве.'),
    h('div', { class: 'field' }, input, h('button', { class: 'primary', onClick: () => void save() }, 'Готово')), err))
  input.focus()
}

// ---------------- вкладки ----------------
type Tab = 'chats' | 'friends' | 'profile'
const tabs = (on: Tab) => h('nav', { class: 'tabs' },
  ...([['chats', 'Чаты', chats], ['friends', 'Друзья', friends], ['profile', 'Профиль', profile]] as const)
    .map(([id, label, go]) => h('button', { class: id === on ? 'on' : '', onClick: () => go() }, label)))

function chats() {
  const list = mock.chats.length
    ? mock.chats.map((c) => {
      const last = c.msgs[c.msgs.length - 1]
      const unseen = c.msgs.filter((m) => m.kind === 'holo' && m.from !== 'me').length
      return h('button', { class: 'item', onClick: () => chat(c.id) },
        h('span', { class: 'ava' }, c.kind === 'group' ? '👥' : c.title[0]?.toUpperCase()),
        h('span', { class: 'main' }, h('div', { class: 'name' }, c.title), h('div', { class: 'sub' }, last ? preview(last) : 'нет сообщений')),
        unseen ? h('span', { class: 'badge' }, `◉ ${unseen}`) : null)
    })
    : [h('p', { class: 'empty' }, 'Чатов пока нет. Добавьте друга по нику во вкладке «Друзья» — или запишите голограмму кнопкой ◉ и выберите, кому.')]
  mount(
    top('Чаты', undefined, h('button', { class: 'icon', ariaLabel: 'Новая группа', onClick: newGroup }, '👥+')),
    h('div', { class: 'screen-wrap' },
      h('div', { class: 'body' }, mockNote('чаты и сообщения хранятся в этом браузере — API общения спроектировано (docs/mobile/04)'), ...list),
      h('button', { class: 'fab', ariaLabel: 'Записать голограмму', onClick: () => recordHolo() }, '◉')),
    tabs('chats'))
}
const preview = (m: Msg) => (m.from === 'me' ? 'Вы: ' : `${m.from}: `) + (m.kind === 'text' ? m.body : m.kind === 'voice' ? '🎤 голосовое' : m.kind === 'video_note' ? '⏺ видеосообщение' : '◉ голограмма')

function friends() {
  const input = h('input', { placeholder: 'ник друга', autocapitalize: 'off', autocomplete: 'off' })
  const err = h('p', { class: 'error' })
  const add = async () => {
    const nick = input.value.trim().toLowerCase()
    if (!nick) return
    if (nick === account?.nick) { err.textContent = 'Это вы'; return }
    const r = await api<{ nick?: string }>(`/api/v2/users/${encodeURIComponent(nick)}`) // настоящее: есть ли такой ник
    if (r.status !== 200) { err.textContent = 'Такого ника нет'; return }
    if (!mock.friends.some((f) => f.nick === nick)) mock.friends.push({ nick, since: Date.now() })
    saveMock()
    friends()
  }
  input.onkeydown = (e) => { if (e.key === 'Enter') void add() }
  mount(top('Друзья'), h('div', { class: 'body' },
    h('div', { class: 'field' }, input, h('button', { class: 'primary', onClick: () => void add() }, 'Добавить')), err,
    mockNote('ник проверяется на сервере (GET /api/v2/users/:nick); заявка и принятие — макет: друг добавляется сразу'),
    ...(mock.friends.length ? mock.friends.map((f) => h('button', { class: 'item', onClick: () => chat(directWith(f.nick).id) },
      h('span', { class: 'ava' }, f.nick[0].toUpperCase()), h('span', { class: 'main' }, h('div', { class: 'name' }, `@${f.nick}`), h('div', { class: 'sub' }, 'написать')))) : [h('p', { class: 'empty' }, 'Пока никого')]),
    h('div', { class: 'card' }, h('h3', {}, 'Пригласить'), h('p', { class: 'sub' }, 'Когда приглашённый отправит первое сообщение, вы оба получите бонус (по умолчанию — Pro на 7 дней).'),
      h('div', { class: 'field' }, h('input', { readOnly: true, value: referralLink() }), h('button', { onClick: () => void copy(referralLink()) }, 'Копировать')))),
  tabs('friends'))
}
const referralLink = () => `${location.origin}/emu.html?ref=${account?.referral_code ?? ''}`
async function copy(text: string) { try { await navigator.clipboard.writeText(text); toast('Скопировано') } catch { toast(text) } }

function directWith(nick: string): Chat {
  let c = mock.chats.find((x) => x.kind === 'direct' && x.members.includes(nick))
  if (!c) { c = { id: uid(), kind: 'direct', title: `@${nick}`, members: [nick], msgs: [] }; mock.chats.unshift(c); saveMock() }
  return c
}

function newGroup() {
  if (!mock.friends.length) return toast('Сначала добавьте друзей', { label: 'Друзья', run: friends })
  const title = h('input', { placeholder: 'название группы', maxLength: 40 })
  const boxes = mock.friends.map((f) => h('input', { type: 'checkbox', value: f.nick }))
  mount(top('Новая группа', chats), h('div', { class: 'body' }, h('div', { class: 'field' }, title),
    h('div', { class: 'pick' }, ...boxes.map((b) => h('label', {}, b, `@${b.value}`))),
    h('button', { class: 'primary', onClick: () => {
      const members = boxes.filter((b) => b.checked).map((b) => b.value)
      if (!members.length) return toast('Выберите участников')
      const c: Chat = { id: uid(), kind: 'group', title: title.value.trim() || members.map((m) => `@${m}`).join(', '), members, msgs: [] }
      mock.chats.unshift(c); saveMock(); chat(c.id)
    } }, 'Создать'),
    mockNote('группы — макет; в группе once — один просмотр на каждого участника (docs/mobile/01)')))
}

// ---------------- чат ----------------
let openChat: string | null = null
function chat(id: string) {
  const c = mock.chats.find((x) => x.id === id)
  if (!c) return chats()
  openChat = id
  const feed = h('div', { class: 'feed' }, mockNote('лента и текст/голос/видео — макет; голо-сообщения — настоящие (сервер)'), ...c.msgs.map(bubble))
  const input = h('input', { placeholder: 'Сообщение', enterKeyHint: 'send' })
  const send = () => { const body = input.value.trim(); if (!body) return; input.value = ''; push(c, { kind: 'text', body }) }
  input.onkeydown = (e) => { if (e.key === 'Enter') send() }
  const voice = h('button', { ariaLabel: 'Голосовое', onClick: () => void toggleRecording(c, 'voice', voice) }, '🎤')
  const note = h('button', { ariaLabel: 'Видеосообщение', onClick: () => void toggleRecording(c, 'video_note', note) }, '⏺')
  mount(top(c.title, () => { openChat = null; chats() }), feed,
    h('div', { class: 'compose' }, input, voice, note, h('button', { class: 'holo-btn', ariaLabel: 'Голограмма', onClick: () => recordHolo(c.id) }, '◉')))
  feed.scrollTop = feed.scrollHeight
  // недоготовые голо — догоняем статус у сервера (после перезагрузки)
  for (const m of c.msgs) if (m.holo?.status === 'processing') void pollHolo(m.holo)
}
function push(c: Chat, m: Omit<Msg, 'id' | 'from' | 'at'>) {
  c.msgs.push({ id: uid(), from: 'me', at: Date.now(), ...m })
  mock.chats = [c, ...mock.chats.filter((x) => x !== c)]
  saveMock()
  if (openChat === c.id) chat(c.id)
}

function bubble(m: Msg): HTMLElement {
  const mine = m.from === 'me'
  const who = !mine ? h('div', { class: 'who' }, m.from) : null
  const at = h('div', { class: 'at' }, fmtTime(m.at))
  if (m.kind === 'text') return h('div', { class: `msg${mine ? ' me' : ''}` }, who, m.body, at)
  if (m.kind === 'voice' || m.kind === 'video_note') {
    const media = !m.media ? h('span', { class: 'hint' }, '(медиа макета живёт до перезагрузки)')
      : m.kind === 'voice' ? h('audio', { controls: true, src: m.media }) : h('video', { class: 'note', src: m.media, playsInline: true, onClick: (e: Event) => { const v = e.target as HTMLVideoElement; v.paused ? void v.play() : v.pause() } })
    return h('div', { class: `msg${mine ? ' me' : ''}` }, who, media, at)
  }
  const hl = m.holo!
  const img = h('img', { alt: '' })
  if (hl.status === 'ready') void fetch(`/api/v1/bundles/${hl.token}/card.png`).then((r) => (r.ok ? r.blob() : Promise.reject())).then((b) => { img.src = URL.createObjectURL(b) }).catch(() => {})
  const state = hl.status === 'ready' ? 'Голограмма' : hl.status === 'failed' ? 'Не удалось обработать' : 'Готовится…'
  return h('div', { class: `msg holo${mine ? ' me' : ''}`, onClick: () => hl.status === 'ready' && view(hl, true) },
    img,
    h('div', { class: 'cap' }, h('b', {}, `◉ ${state}`), hl.lifetime === 'once' ? h('span', { class: 'hint' }, 'одноразовое') : null,
      hl.status === 'ready' ? h('button', { onClick: (e: Event) => { e.stopPropagation(); view(hl, false) } }, 'как получатель') : null,
      h('button', { onClick: (e: Event) => { e.stopPropagation(); void copy(hl.url) } }, 'ссылка')),
    h('div', { class: 'at', style: 'padding: 0 12px 6px' }, fmtTime(m.at)))
}

// ---------------- голос и видеокружок (макет: запись настоящая, отправка — в этот браузер) ----------------
let rec: { mr: MediaRecorder; stream: MediaStream; chunks: Blob[]; kind: 'voice' | 'video_note'; chat: Chat; preview?: HTMLVideoElement } | null = null
function stopRecording(save = false) {
  if (!rec) return
  const r = rec
  rec = null
  r.mr.onstop = () => {
    r.stream.getTracks().forEach((tr) => tr.stop())
    r.preview?.remove()
    if (save && r.chunks.length) push(r.chat, { kind: r.kind, media: URL.createObjectURL(new Blob(r.chunks, { type: r.mr.mimeType })) })
    else if (save && openChat) chat(openChat) // кнопка записи — снова обычная
  }
  if (r.mr.state !== 'inactive') r.mr.stop(); else r.mr.onstop(new Event('stop'))
}
async function toggleRecording(c: Chat, kind: 'voice' | 'video_note', btn: HTMLButtonElement) {
  if (rec) { const same = rec.kind === kind; stopRecording(true); if (same) return }
  let stream: MediaStream
  try { stream = await navigator.mediaDevices.getUserMedia(kind === 'voice' ? { audio: true } : { audio: true, video: { facingMode: 'user', width: 480, height: 480 } }) }
  catch { return toast('Нет доступа к микрофону или камере') }
  const mr = new MediaRecorder(stream)
  rec = { mr, stream, chunks: [], kind, chat: c }
  mr.ondataavailable = (e) => { if (e.data.size) rec?.chunks.push(e.data) }
  mr.start(250)
  btn.classList.add('rec')
  if (kind === 'video_note') {
    const v = h('video', { class: 'note-preview', muted: true, playsInline: true, autoplay: true })
    v.srcObject = stream
    document.body.append(v)
    rec.preview = v
  }
  // предел — как в docs/mobile/03: голос 5 мин, кружок 60 с
  const limit = kind === 'voice' ? 300_000 : 60_000
  const mine = rec
  setTimeout(() => { if (rec === mine) { stopRecording(true) } }, limit)
}

// ---------------- голо: запись — настоящая студия, просмотр — настоящий просмотрщик ----------------
const sheet = document.getElementById('sheet')!
const frame = document.getElementById('sheet-frame') as HTMLIFrameElement
function openSheet(title: string, src: string) {
  stopRecording()
  document.getElementById('sheet-title')!.textContent = title
  frame.src = src
  sheet.hidden = false
}
function closeSheet() { sheet.hidden = true; frame.src = 'about:blank'; if (openChat) chat(openChat) }
document.getElementById('sheet-close')!.onclick = closeSheet

let holoTarget: string | null = null
function recordHolo(chatId?: string) {
  holoTarget = chatId ?? null
  openSheet('Голограмма', '/?app=1')
}
/** Автор смотрит — просмотр не считается (Bearer автора). «Как получатель» — без аккаунта: once сработает. */
function view(hl: Holo, asAuthor: boolean) {
  openSheet(asAuthor ? 'Просмотр' : 'Просмотр как получатель', `/m/${hl.token}${asAuthor ? '?app=1' : ''}`)
}

window.addEventListener('message', (e) => {
  if (e.origin !== location.origin || e.source !== frame.contentWindow) return
  const d = e.data as { type?: string } & Record<string, any>
  if (d.type === 'holo:sent') {
    const hl: Holo = { id: d.id, token: d.token, url: d.url, delete_key: d.delete_key, lifetime: d.lifetime, status: 'processing', effect: d.effect, mode: d.mode }
    const target = holoTarget ? mock.chats.find((c) => c.id === holoTarget) : undefined
    if (target) {
      push(target, { kind: 'holo', holo: hl })
      // в приложении сообщение в чате появляется сразу, «готовится…» — экран записи можно закрыть
      setTimeout(() => { if (!sheet.hidden) { closeSheet(); toast('Голограмма отправлена — готовится в чате') } }, 1200)
    } else pickRecipient(hl)
    void pollHolo(hl)
  } else if (d.type === 'holo:locked') {
    toast(`Закрыто: ${(d.features as string[]).map(featureName).join(', ')}`, { label: 'Магазин', run: () => { closeSheet(); store() } })
  }
})

function pickRecipient(hl: Holo) {
  closeSheet()
  const targets = [...mock.chats.map((c) => ({ label: c.title, chat: () => c })), ...mock.friends.filter((f) => !mock.chats.some((c) => c.kind === 'direct' && c.members.includes(f.nick))).map((f) => ({ label: `@${f.nick}`, chat: () => directWith(f.nick) }))]
  mount(top('Кому отправить?'), h('div', { class: 'body' },
    ...(targets.length ? targets.map((x) => h('button', { class: 'item', onClick: () => { const c = x.chat(); push(c, { kind: 'holo', holo: hl }); chat(c.id) } }, h('span', { class: 'main' }, h('div', { class: 'name' }, x.label)))) : [h('p', { class: 'empty' }, 'Некому — добавьте друга. Ссылка на голограмму работает и без приложения:')]),
    h('div', { class: 'field' }, h('input', { readOnly: true, value: hl.url }), h('button', { onClick: () => void copy(hl.url) }, 'Копировать')),
    h('button', { onClick: chats }, 'Позже')))
}

const polling = new Set<string>()
async function pollHolo(hl: Holo) {
  if (polling.has(hl.id)) return
  polling.add(hl.id)
  try {
    for (let delay = 2000; ; delay = Math.min(10_000, delay * 1.3)) {
      const r = await api<{ status: string }>(`/api/v1/messages/${hl.id}/status`)
      const s = r.status === 404 ? 'failed' : r.body.status
      if (s === 'ready' || s === 'failed') {
        for (const c of mock.chats) for (const m of c.msgs) if (m.holo?.id === hl.id) m.holo.status = s
        hl.status = s
        saveMock()
        if (openChat && sheet.hidden) chat(openChat)
        return
      }
      await new Promise((res) => setTimeout(res, delay))
    }
  } finally { polling.delete(hl.id) }
}

// ---------------- профиль, права, магазин ----------------
function profile() {
  const promo = h('input', { placeholder: 'промокод', autocapitalize: 'characters' })
  const redeem = async () => {
    const r = await api<{ error?: string }>('/api/v2/promo/redeem', { method: 'POST', json: { code: promo.value.trim() } })
    if (r.status !== 200) return toast(r.body.error ?? `ошибка ${r.status}`)
    await loadRights(); toast('Промокод применён'); profile()
  }
  mount(top('Профиль'), h('div', { class: 'body' },
    h('div', { class: 'card' }, h('h3', {}, `@${account?.nick}`), h('p', { class: 'sub' }, `аккаунт ${account?.account_id} · только на этом устройстве (docs/mobile/09)`)),
    h('div', { class: 'card' }, h('h3', {}, 'Мои права'),
      h('p', { class: 'sub' }, catalog.enforced ? 'Сервер проверяет права при отправке (402 locked).' : 'Сервер сейчас ничего не закрывает (HOLO_MONETIZATION не on) — замков не будет.'),
      ...(ents.length ? ents.map((e) => h('p', { class: 'sub' }, `${SKU_NAME[e.sku] ?? e.sku} — ${({ purchase: 'покупка', grant: 'выдача', promo: 'промокод', referral: 'за приглашение' } as Record<string, string>)[e.source] ?? e.source}${e.expires_at ? `, до ${new Date(e.expires_at).toLocaleDateString()}` : ', навсегда'}`)) : [h('p', { class: 'sub' }, 'Только бесплатное')]),
      h('div', { class: 'row' }, h('button', { class: 'primary', onClick: store }, 'Магазин'))),
    h('div', { class: 'card' }, h('h3', {}, 'Промокод'), h('div', { class: 'field' }, promo, h('button', { onClick: () => void redeem() }, 'Применить'))),
    h('div', { class: 'card' }, h('h3', {}, 'Пригласить друга'), h('div', { class: 'field' }, h('input', { readOnly: true, value: referralLink() }), h('button', { onClick: () => void copy(referralLink()) }, 'Копировать')))),
  tabs('profile'))
}

function store() {
  const owned = (p: Product) => p.features.every((f) => features.has(f))
  const buy = async (p: Product) => {
    // в приложении — StoreKit 2 / Play Billing; здесь — тестовый чек, проверку делает сервер (docs/mobile/06)
    const receipt = `fake:${uid()}${uid()}:${p.sku}`
    const r = await api<{ error?: string; code?: string }>('/api/v2/purchases', { method: 'POST', json: { store: 'apple', product_id: p.sku, receipt } })
    if (r.status !== 200) return toast(r.body.code === 'not_configured' ? 'Магазины не настроены. Для теста — сервер с HOLO_STORE_VERIFIER=fake (npm run emu)' : r.body.error ?? `ошибка ${r.status}`)
    put(receiptsKey(), [...get<{ sku: string; receipt: string }[]>(receiptsKey(), []), { sku: p.sku, receipt }])
    await loadRights(); toast('Куплено'); store()
  }
  const restore = async () => {
    const list = get<{ sku: string; receipt: string }[]>(receiptsKey(), [])
    for (const x of list) await api('/api/v2/purchases', { method: 'POST', json: { store: 'apple', product_id: x.sku, receipt: x.receipt } })
    await loadRights(); toast(list.length ? `Восстановлено: ${list.length}` : 'Покупок нет'); store()
  }
  mount(top('Магазин', profile), h('div', { class: 'body' },
    !catalog.test_purchases ? mockNote('сервер без тестовых покупок: «Купить» ответит not_configured. Запуск для теста — npm run emu') : mockNote('покупки — тестовые чеки fake:…; в приложении здесь системное окно App Store / Google Play'),
    h('div', { class: 'card' }, h('h3', {}, 'Бесплатно'), h('p', { class: 'sub' }, catalog.free.map(featureName).join(', '))),
    ...catalog.products.map((p) => h('div', { class: 'card' },
      h('h3', {}, `${owned(p) ? '' : '🔒 '}${SKU_NAME[p.sku] ?? p.sku}`),
      h('p', { class: 'sub' }, p.features.map(featureName).join(', ')),
      h('div', { class: 'row' }, owned(p) ? h('span', { class: 'hint' }, 'есть') : h('button', { class: 'primary', onClick: () => void buy(p) }, p.kind === 'subscription' ? 'Подписаться' : 'Купить')))),
    h('button', { onClick: () => void restore() }, 'Восстановить покупки')))
}

void boot()
