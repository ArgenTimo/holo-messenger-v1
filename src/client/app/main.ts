import '../net' // первым: заголовок для ngrok на всех запросах
// Прототип экранов мобильного приложения для эмулятора в браузере (docs/mobile/08). Не само приложение — его пишут
// отдельно (docs/mobile/02). Всё на настоящем API: аккаунт и ник, друзья, беседы и группы, текст, голосовые,
// видеокружки, голо-сообщения (запись — студия /?app=1, просмотр — /m/<токен>?app=1), once на каждого получателя,
// события долгим опросом, права, магазин (тестовые чеки), промокоды, рефералы.
// Профиль (?profile=a|b) — «телефон»: у каждого свой аккаунт, эмулятор показывает два рядом.
import { initTheme } from '../ui/prefs'
import { t, type I18nKey } from '../i18n'

initTheme()

// ---------------- хранилище устройства ----------------
const PROFILE = (new URLSearchParams(location.search).get('profile') ?? 'a').replace(/[^a-z0-9]/g, '').slice(0, 8) || 'a'
const K = { token: `holo.app.${PROFILE}.token`, account: `holo.app.${PROFILE}.account`, receipts: `holo.app.${PROFILE}.receipts` }
const get = <T>(k: string, d: T): T => { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v) as T } catch { return d } }
const put = (k: string, v: unknown) => { try { localStorage.setItem(k, JSON.stringify(v)) } catch { /* приватный режим */ } }

interface Account { account_id: string; nick: string | null; referral_code: string }
interface HoloView { id: string; token?: string; url?: string; status: string; progress?: number; lifetime?: string; once?: boolean; viewed_at?: string }
interface Message { id: string; conversation_id: string; author: string | null; kind: 'text' | 'voice' | 'video_note' | 'holo'; body?: string; media?: { id: string; duration_ms: number; url: string }; holo?: HoloView; created_at: string; deleted?: boolean }
interface Conv { id: string; kind: 'direct' | 'group'; title?: string; peer?: string; members: { nick: string | null; role: string }[]; last_message: Message | null; unread: number }
interface Friends { friends: { nick: string }[]; incoming: { nick: string }[]; outgoing: { nick: string }[]; blocked: { nick: string }[] }
interface Product { sku: string; features: string[]; kind: 'non_consumable' | 'subscription' }
interface Catalog { free: string[]; products: Product[]; enforced?: boolean; test_purchases?: boolean }
interface Ent { sku: string; source: string; granted_at: string; expires_at?: string }

let token: string | null = get<string | null>(K.token, null)
let account: Account | null = null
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
/** Медиа — только с токеном (видят участники беседы): в <audio>/<video> — через blob */
const mediaCache = new Map<string, Promise<string>>()
const mediaUrl = (url: string) => {
  if (!mediaCache.has(url)) mediaCache.set(url, fetch(url, { headers: { authorization: `Bearer ${token}` } }).then((r) => (r.ok ? r.blob() : Promise.reject(new Error(String(r.status))))).then((b) => URL.createObjectURL(b)))
  return mediaCache.get(url)!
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
type Screen = 'chats' | 'chat' | 'friends' | 'profile' | 'store' | 'other'
let screen: Screen = 'other'
let openChat: string | null = null
const mount = (s: Screen, ...kids: Child[]) => { stopRecording(); screen = s; if (s !== 'chat') openChat = null; root.replaceChildren(...kids.filter(Boolean) as Node[]) }
const top = (title: string, back?: () => void, ...right: Child[]) =>
  h('header', { class: 'top' }, back && h('button', { class: 'icon', ariaLabel: 'Назад', onClick: back }, '‹'), h('h2', {}, title), ...right)

let toastTimer = 0
function toast(text: string, action?: { label: string; run: () => void }) {
  const el = document.getElementById('toast')!
  el.replaceChildren(h('span', {}, text), ...(action ? [h('button', { onClick: () => { el.hidden = true; action.run() } }, action.label)] : []))
  el.hidden = false
  clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => { el.hidden = true }, 6000)
}
const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
const featureName = (f: string) => {
  const [k, id] = f.split(':')
  return k === 'quality' ? `${t(`quality.${id}` as I18nKey)} (качество)` : t(`effect.${id}` as I18nKey)
}
const SKU_NAME: Record<string, string> = {
  'quality.high': 'Качество «Высокое»', 'quality.max': 'Качество «Максимум»', 'pack.fire': 'Пакет «Огонь»',
  'pack.elements': 'Пакет «Стихии»', 'pack.digital': 'Пакет «Цифра»', pro: 'Pro — всё, включая «Ультру»',
}
const convTitle = (c: Conv) => (c.kind === 'group' ? c.title ?? 'Группа' : `@${c.peer}`)
async function copy(text: string) { try { await navigator.clipboard.writeText(text); toast('Скопировано') } catch { toast(text) } }
const referralLink = () => `${location.origin}/emu.html?ref=${account?.referral_code ?? ''}`

// ---------------- первый запуск: аккаунт без вопросов, потом ник ----------------
async function boot() {
  if (!token) {
    mount('other', top('holo'), h('div', { class: 'body' }, h('p', { class: 'empty' }, 'Создаём аккаунт на этом устройстве…')))
    const ref = new URLSearchParams(location.search).get('ref') ?? undefined
    let r = await api<{ token: string; error?: string }>('/api/v2/accounts', { method: 'POST', json: ref ? { referral_code: ref } : {} })
    if (r.status === 422 && ref) { toast('Реферальный код не найден — аккаунт создан без него'); r = await api('/api/v2/accounts', { method: 'POST', json: {} }) }
    if (r.status !== 201) {
      mount('other', top('holo'), h('div', { class: 'body' }, h('p', { class: 'error' }, r.body.error ?? `ошибка ${r.status}`), h('button', { onClick: () => void boot() }, 'Повторить')))
      return
    }
    token = r.body.token
    put(K.token, token)
  }
  const me = await api<Account>('/api/v2/me')
  if (me.status === 401) { localStorage.removeItem(K.token); token = null; return void boot() } // сервер забыл аккаунт (другое хранилище)
  account = me.body
  put(K.account, account)
  await loadRights()
  if (!account.nick) return nickScreen()
  void listen()
  void chats()
}

function nickScreen() {
  const input = h('input', { placeholder: 'ник: латиница, цифры, _ и .', autocapitalize: 'off', autocomplete: 'off', maxLength: 20 })
  const err = h('p', { class: 'error' })
  const save = async () => {
    const r = await api<{ nick?: string; error?: string }>('/api/v2/me', { method: 'PATCH', json: { nick: input.value.trim().toLowerCase() } })
    if (r.status !== 200) { err.textContent = r.body.error ?? `ошибка ${r.status}`; return }
    account!.nick = r.body.nick!
    put(K.account, account)
    void listen()
    void chats()
  }
  input.onkeydown = (e) => { if (e.key === 'Enter') void save() }
  const code = h('input', { placeholder: 'код со старого телефона', autocapitalize: 'off', autocomplete: 'off', maxLength: 10 })
  const claim = async () => {
    const r = await api<{ token?: string; error?: string }>('/api/v2/accounts/claim', { method: 'POST', json: { code: code.value.trim() } })
    if (r.status !== 200) return toast(r.body.error ?? `ошибка ${r.status}`)
    // этот аккаунт-«пустышка» без ника не нужен: удаляем, переходим на перенесённый
    await api('/api/v2/me', { method: 'DELETE', json: { confirm: true } })
    token = r.body.token!
    put(K.token, token)
    void boot()
  }
  mount('other', top('Ваш ник'), h('div', { class: 'body' },
    h('p', { class: 'hint' }, 'По нику вас находят друзья. Больше ничего не спрашиваем: аккаунт уже создан на этом устройстве.'),
    h('div', { class: 'field' }, input, h('button', { class: 'primary', onClick: () => void save() }, 'Готово')), err,
    h('div', { class: 'card' }, h('h3', {}, 'Уже есть аккаунт?'), h('p', { class: 'sub' }, 'На старом телефоне: Профиль → «Перенести на другой телефон». Введите код:'),
      h('div', { class: 'field' }, code, h('button', { onClick: () => void claim() }, 'Войти')))))
  input.focus()
}

// ---------------- события: долгий опрос ----------------
let listening = false
let incomingCount = 0
async function listen() {
  if (listening) return
  listening = true
  let cursor = (await api<{ cursor: string }>('/api/v2/events')).body.cursor
  for (;;) {
    const r = await api<{ cursor: string; events: { type: string; data: any }[]; reset: boolean }>(`/api/v2/events?after=${encodeURIComponent(cursor)}`).catch(() => undefined)
    if (!r || r.status !== 200) { await new Promise((res) => setTimeout(res, 3000)); continue }
    cursor = r.body.cursor
    if (r.body.reset) { refresh(); continue }
    for (const e of r.body.events) onEvent(e.type, e.data)
  }
}
function onEvent(type: string, d: any) {
  if (type === 'message.new') {
    const m = d.message as Message
    if ((screen === 'chat' && openChat === d.conversation_id) || loading?.id === d.conversation_id) { appendMessage(m); return }
    if (m.author !== account?.nick) toast(`${m.author}: ${preview(m)}`, { label: 'Открыть', run: () => void chat(d.conversation_id) })
    if (screen === 'chats') void chats()
  } else if (type === 'message.deleted') {
    if (screen === 'chat' && openChat === d.conversation_id) void chat(d.conversation_id, true)
    else if (screen === 'chats') void chats()
  } else if (type === 'read') {
    if (screen === 'chats') void chats() // в открытой беседе «прочитано» ничего не меняет на экране
  } else if (type === 'conversation.updated') {
    if (screen === 'chats') void chats()
    else if (screen === 'chat' && openChat === d.conversation_id) void chat(d.conversation_id, true)
  } else if (type === 'holo.ready' || type === 'holo.failed') {
    // голо готово — не ждём опроса: перерисовать пузырь (лента пересоберётся с новым статусом)
    if (screen === 'chat' && openChat === d.conversation_id) void chat(d.conversation_id, true)
    else if (screen === 'chats') void chats()
  } else if (type === 'friend.request') {
    toast(`@${d.nick} хочет дружить`, { label: 'Друзья', run: () => void friends() })
    if (screen === 'friends') void friends(); else updateBadge()
  } else if (type === 'friend.accepted' || type === 'friend.removed') {
    if (screen === 'friends') void friends(); else updateBadge()
  }
}
function refresh() {
  if (screen === 'chats') void chats()
  else if (screen === 'chat' && openChat) void chat(openChat, true)
  else if (screen === 'friends') void friends()
}
async function updateBadge() {
  const f = await api<Friends>('/api/v2/friends')
  incomingCount = f.body.incoming?.length ?? 0
  const b = document.querySelector<HTMLElement>('.tabs [data-tab=friends]')
  if (b) b.textContent = incomingCount ? `Друзья · ${incomingCount}` : 'Друзья'
}

// ---------------- вкладки ----------------
type Tab = 'chats' | 'friends' | 'profile'
const tabsEl = (on: Tab) => h('nav', { class: 'tabs' },
  ...([['chats', 'Чаты', chats], ['friends', incomingCount ? `Друзья · ${incomingCount}` : 'Друзья', friends], ['profile', 'Профиль', profile]] as const)
    .map(([id, label, go]) => { const b = h('button', { class: id === on ? 'on' : '', onClick: () => void go() }, label); b.dataset.tab = id; return b }))

const preview = (m: Message) => m.deleted ? 'сообщение удалено' : m.kind === 'text' ? m.body! : m.kind === 'voice' ? '🎤 голосовое' : m.kind === 'video_note' ? '⏺ видеосообщение' : '◉ голограмма'

async function chats() {
  const r = await api<{ conversations: Conv[] }>('/api/v2/conversations')
  const list = r.body.conversations ?? []
  const items = list.length
    ? list.map((c) => h('button', { class: 'item', onClick: () => void chat(c.id) },
      h('span', { class: 'ava' }, c.kind === 'group' ? '👥' : (c.peer ?? '?')[0].toUpperCase()),
      h('span', { class: 'main' }, h('div', { class: 'name' }, convTitle(c)),
        h('div', { class: 'sub' }, c.last_message ? `${c.last_message.author === account?.nick ? 'Вы' : c.last_message.author}: ${preview(c.last_message)}` : 'нет сообщений')),
      c.unread ? h('span', { class: 'badge' }, String(c.unread)) : null))
    : [h('p', { class: 'empty' }, 'Чатов пока нет. Добавьте друга по нику во вкладке «Друзья» — или запишите голограмму кнопкой ◉ и выберите, кому.')]
  mount('chats',
    top('Чаты', undefined, h('button', { class: 'icon', ariaLabel: 'Новая группа', onClick: () => void newGroup() }, '👥+')),
    h('div', { class: 'screen-wrap' },
      h('div', { class: 'body' }, ...items),
      h('button', { class: 'fab', ariaLabel: 'Записать голограмму', onClick: () => recordHolo() }, '◉')),
    tabsEl('chats'))
  void updateBadge()
}

async function friends() {
  const r = await api<Friends>('/api/v2/friends')
  const f = r.body
  incomingCount = f.incoming?.length ?? 0
  const input = h('input', { placeholder: 'ник друга', autocapitalize: 'off', autocomplete: 'off' })
  const err = h('p', { class: 'error' })
  const add = async () => {
    const nick = input.value.trim().toLowerCase()
    if (!nick) return
    const x = await api<{ state?: string; error?: string; code?: string }>('/api/v2/friends', { method: 'POST', json: { nick } })
    if (x.status >= 400) { err.textContent = x.body.code === 'self' ? 'Это вы' : x.body.code === 'not_found' ? 'Такого ника нет' : x.body.error ?? `ошибка ${x.status}`; return }
    toast(x.body.state === 'friends' ? `@${nick} теперь друг` : `Заявка отправлена @${nick}`)
    void friends()
  }
  input.onkeydown = (e) => { if (e.key === 'Enter') void add() }
  const act = (label: string, run: () => Promise<unknown>) => h('button', { onClick: async (e: Event) => { e.stopPropagation(); await run(); void friends() } }, label)
  const person = (nick: string, sub: string, ...actions: Child[]) => h('div', { class: 'item' },
    h('span', { class: 'ava' }, nick[0].toUpperCase()), h('span', { class: 'main' }, h('div', { class: 'name' }, `@${nick}`), h('div', { class: 'sub' }, sub)), ...actions)
  const section = (title: string, list: HTMLElement[]) => list.length ? [h('h3', { class: 'section' }, title), ...list] : []
  mount('friends', top('Друзья'), h('div', { class: 'body' },
    h('div', { class: 'field' }, input, h('button', { class: 'primary', onClick: () => void add() }, 'Добавить')), err,
    ...section('Хотят дружить', f.incoming.map((x) => person(x.nick, 'заявка',
      act('Принять', () => api(`/api/v2/friends/${x.nick}/accept`, { method: 'POST' })),
      act('✕', () => api(`/api/v2/friends/${x.nick}/decline`, { method: 'POST' }))))),
    ...section('Друзья', f.friends.map((x) => {
      const el = person(x.nick, 'написать', act('…', async () => { personMenu(x.nick) }))
      el.onclick = () => void openDirect(x.nick)
      el.style.cursor = 'pointer'
      return el
    })),
    ...section('Ждут ответа', f.outgoing.map((x) => person(x.nick, 'заявка отправлена', act('Отменить', () => api(`/api/v2/friends/${x.nick}`, { method: 'DELETE' }))))),
    ...section('Заблокированы', f.blocked.map((x) => person(x.nick, 'не видит вас и не пишет', act('Разблокировать', () => api(`/api/v2/friends/${x.nick}/block`, { method: 'DELETE' }))))),
    !f.friends.length && !f.incoming.length && !f.outgoing.length ? h('p', { class: 'empty' }, 'Пока никого') : null,
    h('div', { class: 'card' }, h('h3', {}, 'Пригласить'), h('p', { class: 'sub' }, 'Когда приглашённый отправит первое голо-сообщение, вы оба получите бонус (по умолчанию — Pro на 7 дней).'),
      h('div', { class: 'field' }, h('input', { readOnly: true, value: referralLink() }), h('button', { onClick: () => void copy(referralLink()) }, 'Копировать')))),
  tabsEl('friends'))
}
/** Человек: убрать из друзей, заблокировать, пожаловаться */
function personMenu(nick: string) {
  mount('other', top(`@${nick}`, () => void friends()), h('div', { class: 'body' },
    h('button', { onClick: () => void openDirect(nick) }, 'Написать'),
    h('button', { onClick: async (e: Event) => { if (!confirmInline(e.currentTarget as HTMLElement, `Убрать @${nick} из друзей?`)) return; await api(`/api/v2/friends/${nick}`, { method: 'DELETE' }); void friends() } }, 'Убрать из друзей'),
    h('button', { onClick: async (e: Event) => { if (!confirmInline(e.currentTarget as HTMLElement, `Заблокировать @${nick}? Он не узнает`)) return; await api(`/api/v2/friends/${nick}/block`, { method: 'POST' }); void friends() } }, 'Заблокировать'),
    h('button', { onClick: () => reportSheet({ nick }, `@${nick}`) }, 'Пожаловаться')))
}

const REASONS: [string, string][] = [['spam', 'Спам'], ['abuse', 'Оскорбления, травля'], ['nudity', 'Обнажённое'], ['violence', 'Насилие'], ['other', 'Другое']]
function reportSheet(target: { nick?: string; conversation_id?: string; message_id?: string }, label: string) {
  const back = openChat ? (() => { const id = openChat!; return () => void chat(id) })() : () => void friends()
  const comment = h('input', { placeholder: 'что не так (необязательно)', maxLength: 500 })
  mount('other', top('Жалоба', back), h('div', { class: 'body' },
    h('p', { class: 'hint' }, `На ${label}. Жалобу разбирает модератор; человек о ней не узнаёт.`),
    h('div', { class: 'field' }, comment),
    ...REASONS.map(([reason, text]) => h('button', { onClick: async () => {
      const r = await api<{ error?: string }>('/api/v2/reports', { method: 'POST', json: { ...target, reason, ...(comment.value.trim() ? { comment: comment.value.trim() } : {}) } })
      toast(r.status === 201 ? 'Жалоба отправлена — спасибо' : r.body.error ?? `ошибка ${r.status}`)
      back()
    } }, text))))
}

/** Подтверждение без системного окна (оно блокирует автоматизацию браузера): второе касание — да */
const armed = new WeakSet<HTMLElement>()
function confirmInline(el: HTMLElement, text: string) {
  if (armed.has(el)) return true
  armed.add(el)
  toast(`${text} Нажмите ещё раз`)
  setTimeout(() => armed.delete(el), 4000)
  return false
}

async function openDirect(nick: string) {
  const r = await api<Conv & { error?: string }>('/api/v2/conversations', { method: 'POST', json: { kind: 'direct', nick } })
  if (r.status !== 200) return toast(r.body.error ?? `ошибка ${r.status}`)
  void chat(r.body.id)
}

async function newGroup() {
  const f = (await api<Friends>('/api/v2/friends')).body
  if (!f.friends.length) return toast('Сначала добавьте друзей', { label: 'Друзья', run: () => void friends() })
  const title = h('input', { placeholder: 'название группы', maxLength: 64 })
  const boxes = f.friends.map((x) => h('input', { type: 'checkbox', value: x.nick }))
  mount('other', top('Новая группа', () => void chats()), h('div', { class: 'body' }, h('div', { class: 'field' }, title),
    h('div', { class: 'pick' }, ...boxes.map((b) => h('label', {}, b, `@${b.value}`))),
    h('button', { class: 'primary', onClick: async () => {
      const nicks = boxes.filter((b) => b.checked).map((b) => b.value)
      if (!nicks.length) return toast('Выберите участников')
      const r = await api<Conv & { error?: string }>('/api/v2/conversations', { method: 'POST', json: { kind: 'group', title: title.value.trim() || nicks.map((m) => `@${m}`).join(', ').slice(0, 64), nicks } })
      if (r.status !== 201) return toast(r.body.error ?? `ошибка ${r.status}`)
      void chat(r.body.id)
    } }, 'Создать'),
    h('p', { class: 'hint' }, 'В группе одноразовая голограмма — один просмотр на каждого участника.')))
}

// ---------------- беседа ----------------
let feedEl: HTMLElement | null = null
let lastSeen: string | null = null
/** Пока лента беседы грузится, новые сообщения из событий копятся здесь — иначе попали бы в старую ленту и пропали */
let loading: { id: string; msgs: Message[] } | null = null
async function chat(id: string, keepScroll = false) {
  const pending = { id, msgs: [] as Message[] }
  loading = pending
  const [c, m] = await Promise.all([api<Conv>(`/api/v2/conversations/${id}`), api<{ messages: Message[] }>(`/api/v2/conversations/${id}/messages?limit=100`)])
  if (loading === pending) loading = null
  else return // пока грузилось, открыли другое (или эту же заново) — рисует последний вызов
  if (c.status !== 200) return void chats()
  const conv = c.body
  const prevScroll = keepScroll && feedEl && openChat === id ? feedEl.scrollTop : null
  const feed = h('div', { class: 'feed' }, ...m.body.messages.map(bubble))
  const input = h('input', { placeholder: 'Сообщение', enterKeyHint: 'send', maxLength: 4000 })
  const send = async () => {
    const body = input.value.trim()
    if (!body) return
    input.value = ''
    const r = await api<Message & { error?: string }>(`/api/v2/conversations/${id}/messages`, { method: 'POST', json: { kind: 'text', body }, headers: { 'Idempotency-Key': uid() } })
    if (r.status !== 201) { input.value = body; toast(r.body.error ?? `ошибка ${r.status}`) } // ответ придёт и событием — дубль отсечётся по id
    else appendMessage(r.body)
  }
  input.onkeydown = (e) => { if (e.key === 'Enter') void send() }
  const voice = h('button', { ariaLabel: 'Голосовое', onClick: () => void toggleRecording(id, 'voice', voice) }, '🎤')
  const note = h('button', { ariaLabel: 'Видеосообщение', onClick: () => void toggleRecording(id, 'video_note', note) }, '⏺')
  const members = conv.kind === 'group' ? h('button', { class: 'icon', ariaLabel: 'Участники', onClick: () => void groupInfo(conv) }, '👥') : null
  mount('chat', top(convTitle(conv), () => void chats(), members), feed,
    h('div', { class: 'compose' }, input, voice, note, h('button', { class: 'holo-btn', ariaLabel: 'Голограмма', onClick: () => recordHolo(id) }, '◉')))
  openChat = id
  feedEl = feed
  feed.scrollTop = prevScroll ?? feed.scrollHeight
  markRead(id, m.body.messages)
  for (const x of pending.msgs) appendMessage(x)
}
function markRead(cid: string, list: Message[]) {
  const last = list[list.length - 1]
  if (!last || last.id === lastSeen) return
  lastSeen = last.id
  void api(`/api/v2/conversations/${cid}/read`, { method: 'POST', json: { message_id: last.id } })
}
function appendMessage(m: Message) {
  if (loading?.id === m.conversation_id) { loading.msgs.push(m); return }
  if (!feedEl || openChat !== m.conversation_id || feedEl.querySelector(`[data-id="${m.id}"]`)) return
  const near = feedEl.scrollHeight - feedEl.scrollTop - feedEl.clientHeight < 80
  feedEl.append(bubble(m))
  if (near || m.author === account?.nick) feedEl.scrollTop = feedEl.scrollHeight
  markRead(m.conversation_id, [m])
}

async function groupInfo(c: Conv) {
  const f = (await api<Friends>('/api/v2/friends')).body
  const inGroup = new Set(c.members.map((m) => m.nick))
  const pick = h('select', {}, ...f.friends.filter((x) => !inGroup.has(x.nick)).map((x) => h('option', { value: x.nick }, `@${x.nick}`)))
  mount('other', top(c.title ?? 'Группа', () => void chat(c.id)), h('div', { class: 'body' },
    ...c.members.map((m) => h('div', { class: 'item' }, h('span', { class: 'ava' }, (m.nick ?? '?')[0].toUpperCase()),
      h('span', { class: 'main' }, h('div', { class: 'name' }, `@${m.nick}${m.nick === account?.nick ? ' (вы)' : ''}`), h('div', { class: 'sub' }, m.role === 'owner' ? 'владелец' : m.role === 'admin' ? 'админ' : 'участник')))),
    pick.options.length ? h('div', { class: 'field' }, pick, h('button', { onClick: async () => {
      const r = await api<{ error?: string }>(`/api/v2/conversations/${c.id}/members`, { method: 'POST', json: { nick: pick.value } })
      if (r.status !== 200) return toast(r.body.error ?? `ошибка ${r.status}`)
      void chat(c.id)
    } }, 'Добавить')) : h('p', { class: 'hint' }, 'Добавить можно только своих друзей'),
    h('button', { onClick: async (e: Event) => {
      if (!confirmInline(e.currentTarget as HTMLElement, 'Выйти из группы?')) return
      await api(`/api/v2/conversations/${c.id}/members/${account!.nick}`, { method: 'DELETE' })
      void chats()
    } }, 'Выйти из группы')))
}

function bubble(m: Message): HTMLElement {
  const mine = m.author === account?.nick
  const who = !mine ? h('div', { class: 'who' }, m.author ?? '—') : null
  const at = h('div', { class: 'at' }, fmtTime(m.created_at))
  const del = mine && !m.deleted ? h('button', { class: 'del', ariaLabel: 'Удалить', onClick: async (e: Event) => {
    e.stopPropagation()
    if (!confirmInline(e.currentTarget as HTMLElement, 'Удалить у всех?')) return
    await api(`/api/v2/conversations/${m.conversation_id}/messages/${m.id}`, { method: 'DELETE' })
    void chat(m.conversation_id, true)
  } }, '🗑') : null
  const report = !mine && !m.deleted ? h('button', { class: 'del', ariaLabel: 'Пожаловаться', onClick: (e: Event) => { e.stopPropagation(); reportSheet({ conversation_id: m.conversation_id, message_id: m.id }, `сообщение от ${m.author}`) } }, '⚑') : null
  const wrap = (cls: string, ...kids: Child[]) => { const el = h('div', { class: `msg${mine ? ' me' : ''}${cls}` }, who, ...kids, h('div', { class: 'meta' }, at, del, report)); el.dataset.id = m.id; return el }
  if (m.deleted) return wrap(' deleted', h('i', {}, 'сообщение удалено'))
  if (m.kind === 'text') return wrap('', m.body)
  if (m.kind === 'voice' || m.kind === 'video_note') {
    const media = m.kind === 'voice' ? h('audio', { controls: true }) : h('video', { class: 'note', playsInline: true, onClick: (e: Event) => { const v = e.target as HTMLVideoElement; v.paused ? void v.play() : v.pause() } })
    if (m.media) void mediaUrl(m.media.url).then((u) => { media.src = u }).catch(() => media.replaceWith(h('span', { class: 'hint' }, 'медиа недоступно')))
    return wrap('', media)
  }
  const hl = m.holo!
  const img = h('img', { alt: '' })
  const ready = hl.status === 'ready'
  const used = !mine && hl.once && hl.viewed_at && Date.now() - Date.parse(hl.viewed_at) > 3600_000
  if (ready && hl.token && !hl.once) void fetch(`/api/v1/bundles/${hl.token}/card.png`).then((r) => (r.ok ? r.blob() : Promise.reject())).then((b) => { img.src = URL.createObjectURL(b) }).catch(() => {})
  const state = used ? 'Просмотрено' : ready ? 'Голограмма' : hl.status === 'failed' ? 'Не удалось обработать' : hl.status === 'expired' ? 'Истекло' : `Готовится… ${Math.round((hl.progress ?? 0) * 100)}%`
  const el = wrap(' holo', img,
    h('div', { class: 'cap' }, h('b', {}, `◉ ${state}`), hl.once ? h('span', { class: 'hint' }, mine ? 'одноразовое' : 'одноразовое — смотрите один раз') : null,
      hl.url && mine && !hl.once ? h('button', { onClick: (e: Event) => { e.stopPropagation(); void copy(hl.url!) } }, 'ссылка') : null))
  if (ready && !used) el.onclick = () => view(hl)
  if (hl.status === 'queued' || hl.status === 'processing') void pollHolo(m)
  return el
}

// ---------------- голос и видеокружок: запись → POST /api/v2/media → сообщение ----------------
let rec: { mr: MediaRecorder; stream: MediaStream; chunks: Blob[]; kind: 'voice' | 'video_note'; cid: string; preview?: HTMLVideoElement } | null = null
function stopRecording(save = false) {
  if (!rec) return
  const r = rec
  rec = null
  r.mr.onstop = () => {
    r.stream.getTracks().forEach((tr) => tr.stop())
    r.preview?.remove()
    if (save && r.chunks.length) void sendMedia(r.cid, r.kind, new Blob(r.chunks, { type: r.mr.mimeType }))
    else if (save && openChat) void chat(openChat, true) // кнопка записи — снова обычная
  }
  if (r.mr.state !== 'inactive') r.mr.stop(); else r.mr.onstop(new Event('stop'))
}
async function sendMedia(cid: string, kind: 'voice' | 'video_note', blob: Blob) {
  const form = new FormData()
  form.append('kind', kind)
  form.append('file', blob, `${kind}.${blob.type.includes('mp4') ? 'mp4' : 'webm'}`)
  const up = await api<{ media_id?: string; error?: string }>('/api/v2/media', { method: 'POST', body: form })
  if (up.status !== 201) { toast(up.body.error ?? `ошибка ${up.status}`); if (openChat) void chat(openChat, true); return }
  const r = await api<Message & { error?: string }>(`/api/v2/conversations/${cid}/messages`, { method: 'POST', json: { kind, media_id: up.body.media_id }, headers: { 'Idempotency-Key': uid() } })
  if (r.status !== 201) toast(r.body.error ?? `ошибка ${r.status}`)
  if (openChat === cid) void chat(cid)
}
async function toggleRecording(cid: string, kind: 'voice' | 'video_note', btn: HTMLButtonElement) {
  if (rec) { const same = rec.kind === kind; stopRecording(true); if (same) return }
  let stream: MediaStream
  try { stream = await navigator.mediaDevices.getUserMedia(kind === 'voice' ? { audio: true } : { audio: true, video: { facingMode: 'user', width: 480, height: 480 } }) }
  catch { return toast('Нет доступа к микрофону или камере') }
  const mr = new MediaRecorder(stream)
  rec = { mr, stream, chunks: [], kind, cid }
  mr.ondataavailable = (e) => { if (e.data.size) rec?.chunks.push(e.data) }
  mr.start(250)
  btn.classList.add('rec')
  if (kind === 'video_note') {
    const v = h('video', { class: 'note-preview', muted: true, playsInline: true, autoplay: true })
    v.srcObject = stream
    document.body.append(v)
    rec.preview = v
  }
  // пределы — как на сервере (social.ts LIMITS): голос 5 мин, кружок 60 с
  const mine = rec
  setTimeout(() => { if (rec === mine) stopRecording(true) }, kind === 'voice' ? 299_000 : 59_000)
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
function closeSheet() { sheet.hidden = true; frame.src = 'about:blank'; if (openChat) void chat(openChat, true) }
document.getElementById('sheet-close')!.onclick = closeSheet

let holoTarget: string | null = null
function recordHolo(cid?: string) {
  holoTarget = cid ?? null
  openSheet('Голограмма', `/?app=1&profile=${PROFILE}`)
}
/** С токеном аккаунта: автор смотрит сколько угодно, получатель одноразового — свой один раз */
function view(hl: HoloView) { openSheet('Просмотр', `/m/${hl.token}?app=1&profile=${PROFILE}`) }

async function attachHolo(cid: string, holoId: string) {
  const r = await api<Message & { error?: string }>(`/api/v2/conversations/${cid}/messages`, { method: 'POST', json: { kind: 'holo', holo_id: holoId }, headers: { 'Idempotency-Key': `holo-${holoId}` } })
  if (r.status !== 201) toast(r.body.error ?? `ошибка ${r.status}`)
  return r.status === 201
}

window.addEventListener('message', (e) => {
  if (e.origin !== location.origin || e.source !== frame.contentWindow) return
  const d = e.data as { type?: string } & Record<string, any>
  if (d.type === 'holo:sent') {
    // в приложении сообщение в чате появляется сразу — «готовится…»; экран записи можно закрыть
    if (holoTarget) {
      const cid = holoTarget
      void attachHolo(cid, d.id).then((ok) => { if (ok) setTimeout(() => { if (!sheet.hidden) { closeSheet(); toast('Голограмма отправлена — готовится в чате') } }, 1200) })
    } else void pickRecipient(d.id, d.url)
  } else if (d.type === 'holo:locked') {
    toast(`Закрыто: ${(d.features as string[]).map(featureName).join(', ')}`, { label: 'Магазин', run: () => { closeSheet(); void store() } })
  }
})

async function pickRecipient(holoId: string, url: string) {
  closeSheet()
  const [c, f] = await Promise.all([api<{ conversations: Conv[] }>('/api/v2/conversations'), api<Friends>('/api/v2/friends')])
  const convs = c.body.conversations ?? []
  const withDirect = new Set(convs.filter((x) => x.kind === 'direct').map((x) => x.peer))
  const send = async (cid: string) => { if (await attachHolo(cid, holoId)) void chat(cid) }
  const targets = [
    ...convs.map((x) => ({ label: convTitle(x), go: () => send(x.id) })),
    ...f.body.friends.filter((x) => !withDirect.has(x.nick)).map((x) => ({ label: `@${x.nick}`, go: async () => {
      const r = await api<Conv>('/api/v2/conversations', { method: 'POST', json: { kind: 'direct', nick: x.nick } })
      if (r.status === 200) await send(r.body.id)
    } })),
  ]
  mount('other', top('Кому отправить?'), h('div', { class: 'body' },
    ...(targets.length ? targets.map((x) => h('button', { class: 'item', onClick: () => void x.go() }, h('span', { class: 'main' }, h('div', { class: 'name' }, x.label))))
      : [h('p', { class: 'empty' }, 'Некому — добавьте друга. Ссылка на голограмму работает и без приложения:')]),
    h('div', { class: 'field' }, h('input', { readOnly: true, value: url }), h('button', { onClick: () => void copy(url) }, 'Копировать')),
    h('button', { onClick: () => void chats() }, 'Позже')))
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
      const el = feedEl?.querySelector<HTMLElement>(`[data-id="${m.id}"]`)
      if (s === 'ready' || s === 'failed') {
        if (el) el.replaceWith(bubble({ ...m, holo: { ...hl, status: s, progress: 1 } }))
        return
      }
      const b = el?.querySelector('.cap b')
      if (b) b.textContent = `◉ Готовится… ${Math.round((r.body.progress ?? 0) * 100)}%`
    }
  } finally { polling.delete(hl.id) }
}

// ---------------- профиль, права, магазин ----------------
async function profile() {
  await loadRights()
  const promo = h('input', { placeholder: 'промокод', autocapitalize: 'characters' })
  const redeem = async () => {
    const r = await api<{ error?: string }>('/api/v2/promo/redeem', { method: 'POST', json: { code: promo.value.trim() } })
    if (r.status !== 200) return toast(r.body.error ?? `ошибка ${r.status}`)
    toast('Промокод применён'); void profile()
  }
  mount('profile', top('Профиль'), h('div', { class: 'body' },
    h('div', { class: 'card' }, h('h3', {}, `@${account?.nick}`), h('p', { class: 'sub' }, `аккаунт ${account?.account_id} · только на этом устройстве (docs/mobile/09)`)),
    h('div', { class: 'card' }, h('h3', {}, 'Мои права'),
      h('p', { class: 'sub' }, catalog.enforced ? 'Сервер проверяет права при отправке (402 locked).' : 'Сервер сейчас ничего не закрывает (HOLO_MONETIZATION не on) — замков не будет.'),
      ...(ents.length ? ents.map((e) => h('p', { class: 'sub' }, `${SKU_NAME[e.sku] ?? e.sku} — ${({ purchase: 'покупка', grant: 'выдача', promo: 'промокод', referral: 'за приглашение' } as Record<string, string>)[e.source] ?? e.source}${e.expires_at ? `, до ${new Date(e.expires_at).toLocaleDateString()}` : ', навсегда'}`)) : [h('p', { class: 'sub' }, 'Только бесплатное')]),
      h('div', { class: 'row' }, h('button', { class: 'primary', onClick: () => void store() }, 'Магазин'))),
    h('div', { class: 'card' }, h('h3', {}, 'Промокод'), h('div', { class: 'field' }, promo, h('button', { onClick: () => void redeem() }, 'Применить'))),
    h('div', { class: 'card' }, h('h3', {}, 'Пригласить друга'), h('div', { class: 'field' }, h('input', { readOnly: true, value: referralLink() }), h('button', { onClick: () => void copy(referralLink()) }, 'Копировать'))),
    h('div', { class: 'card' }, h('h3', {}, 'Новый телефон'), h('p', { class: 'sub' }, 'Код действует 10 минут; на новом телефоне — «Уже есть аккаунт?». Этот телефон выйдет из аккаунта.'),
      h('div', { class: 'row' }, h('button', { onClick: async (e: Event) => {
        const btn = e.currentTarget as HTMLElement // после await currentTarget уже пуст
        const r = await api<{ code: string }>('/api/v2/me/transfer', { method: 'POST' })
        btn.replaceWith(h('p', { class: 'transfer-code' }, r.body.code))
      } }, 'Перенести на другой телефон'))),
    h('div', { class: 'card' }, h('h3', {}, 'Удалить аккаунт'), h('p', { class: 'sub' }, 'Навсегда: ваши сообщения исчезнут у всех, голограммы и медиа — удалятся, ник освободится. Подписку отмените в магазине.'),
      h('div', { class: 'row' }, h('button', { class: 'danger', onClick: async (e: Event) => {
        if (!confirmInline(e.currentTarget as HTMLElement, 'Удалить аккаунт навсегда?')) return
        await api('/api/v2/me', { method: 'DELETE', json: { confirm: true } })
        localStorage.removeItem(K.token); localStorage.removeItem(K.account); token = null
        location.reload()
      } }, 'Удалить аккаунт')))),
  tabsEl('profile'))
}

async function store() {
  await loadRights()
  const owned = (p: Product) => p.features.every((f) => features.has(f))
  const buy = async (p: Product) => {
    // в приложении — StoreKit 2 / Play Billing; здесь — тестовый чек, проверку делает сервер (docs/mobile/06)
    const receipt = `fake:${uid()}${uid()}:${p.sku}`
    const r = await api<{ error?: string; code?: string }>('/api/v2/purchases', { method: 'POST', json: { store: 'apple', product_id: p.sku, receipt } })
    if (r.status !== 200) return toast(r.body.code === 'not_configured' ? 'Магазины не настроены. Для теста — сервер с HOLO_STORE_VERIFIER=fake (npm run emu)' : r.body.error ?? `ошибка ${r.status}`)
    put(K.receipts, [...get<{ sku: string; receipt: string }[]>(K.receipts, []), { sku: p.sku, receipt }])
    toast('Куплено'); void store()
  }
  const restore = async () => {
    const list = get<{ sku: string; receipt: string }[]>(K.receipts, [])
    for (const x of list) await api('/api/v2/purchases', { method: 'POST', json: { store: 'apple', product_id: x.sku, receipt: x.receipt } })
    toast(list.length ? `Восстановлено: ${list.length}` : 'Покупок нет'); void store()
  }
  mount('store', top('Магазин', () => void profile()), h('div', { class: 'body' },
    h('p', { class: 'mock' }, h('b', {}, catalog.test_purchases ? 'Тест: ' : 'Магазины не настроены: '),
      catalog.test_purchases ? 'покупки — тестовые чеки fake:…; в приложении здесь системное окно App Store / Google Play' : '«Купить» ответит not_configured. Запуск для теста — npm run emu'),
    h('div', { class: 'card' }, h('h3', {}, 'Бесплатно'), h('p', { class: 'sub' }, catalog.free.map(featureName).join(', '))),
    ...catalog.products.map((p) => h('div', { class: 'card' },
      h('h3', {}, `${owned(p) ? '' : '🔒 '}${SKU_NAME[p.sku] ?? p.sku}`),
      h('p', { class: 'sub' }, p.features.map(featureName).join(', ')),
      h('div', { class: 'row' }, owned(p) ? h('span', { class: 'hint' }, 'есть') : h('button', { class: 'primary', onClick: () => void buy(p) }, p.kind === 'subscription' ? 'Подписаться' : 'Купить')))),
    h('button', { onClick: () => void restore() }, 'Восстановить покупки')))
}

void boot()
