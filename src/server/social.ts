// Общение (docs/mobile/03-data-model.md): друзья, беседы (личные и группы), сообщения, медиа чата.
// Хранилище — JSON-файлы, как у аккаунтов; интерфейс узкий, чтобы переезд на Postgres (docs/mobile/02) менял только
// этот файл. Правила (кто кому пишет) — здесь же, маршруты только переводят их в HTTP (api-social.ts).
import { mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, existsSync, appendFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'

export type FriendState = 'friends' | 'outgoing' | 'incoming' | 'blocked'
export interface FriendEdge { state: FriendState; since: string }

export interface Member { account: string; role: 'owner' | 'admin' | 'member'; joined_at: string; last_read?: string }
export interface Conversation {
  id: string
  kind: 'direct' | 'group'
  title?: string
  members: Member[]
  created_by: string
  created_at: string
  last_message_at?: string
}

export type ChatKind = 'text' | 'voice' | 'video_note' | 'holo'
export interface ChatMessage {
  id: string
  conversation_id: string
  author: string
  kind: ChatKind
  body?: string
  media_id?: string
  holo_id?: string
  created_at: string
  deleted_at?: string
  /** ключ повтора от клиента (Idempotency-Key): тот же запрос второй раз не создаёт второе сообщение */
  client_id?: string
}

export interface Media { id: string; owner: string; kind: 'voice' | 'video_note'; container: 'webm' | 'mp4'; duration_ms: number; size: number; created_at: string; conversation_id?: string }

export const LIMITS = { text: 4000, title: 64, groupMembers: 50, voiceS: 300, noteS: 60 }

/** Жалоба (модерация, docs/mobile/09 №4): на человека или сообщение; содержимое — снимок на момент жалобы */
export type ReportReason = 'spam' | 'abuse' | 'nudity' | 'violence' | 'other'
export const REPORT_REASONS: ReportReason[] = ['spam', 'abuse', 'nudity', 'violence', 'other']
export interface Report {
  id: string
  reporter: string
  target: string
  reason: ReportReason
  comment?: string
  conversation_id?: string
  message?: Pick<ChatMessage, 'id' | 'kind' | 'body' | 'media_id' | 'holo_id' | 'created_at'>
  created_at: string
  status: 'open' | 'dismissed' | 'removed' | 'banned'
  resolved_at?: string
}

const CONV_RE = /^c_[0-9a-f]{16}$/
const MEDIA_RE = /^md_[0-9a-f]{16}$/
const hex = () => randomBytes(8).toString('hex')

function readJson<T>(path: string, fallback: T): T {
  try { return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : fallback } catch { return fallback }
}
function writeJson(path: string, v: unknown) {
  const tmp = `${path}.tmp`
  writeFileSync(tmp, JSON.stringify(v, null, 2))
  renameSync(tmp, path)
}

export class Social {
  private friendsDir: string
  private convDir: string
  private msgDir: string
  readonly mediaDir: string
  private convs = new Map<string, Conversation>()
  private byMember = new Map<string, Set<string>>()
  private direct = new Map<string, string>()
  private msgs = new Map<string, ChatMessage[]>()
  private lastId = ''

  constructor(root: string) {
    const base = join(root, 'social')
    this.friendsDir = join(base, 'friends')
    this.convDir = join(base, 'conversations')
    this.msgDir = join(base, 'messages')
    this.mediaDir = join(base, 'media')
    for (const d of [this.friendsDir, this.convDir, this.msgDir, this.mediaDir]) mkdirSync(d, { recursive: true })
    for (const f of readdirSync(this.convDir)) {
      if (!f.endsWith('.json')) continue
      const c = readJson<Conversation | null>(join(this.convDir, f), null)
      if (c) this.index(c)
    }
  }

  // ---------------- друзья ----------------
  private edgesPath(a: string) { return join(this.friendsDir, `${a}.json`) }
  edges(a: string): Record<string, FriendEdge> { return readJson(this.edgesPath(a), {}) }
  edge(a: string, b: string): FriendEdge | undefined { return this.edges(a)[b] }
  private setEdge(a: string, b: string, state: FriendState | undefined) {
    const e = this.edges(a)
    if (state) e[b] = { state, since: e[b]?.state === state ? e[b].since : new Date().toISOString() }
    else delete e[b]
    writeJson(this.edgesPath(a), e)
  }
  areFriends(a: string, b: string) { return this.edge(a, b)?.state === 'friends' }
  /** b заблокировал a или a — b: друг друга не видят и не пишут */
  blockedBetween(a: string, b: string) { return this.edge(a, b)?.state === 'blocked' || this.edge(b, a)?.state === 'blocked' }

  /** Заявка от a к b. Встречная уже есть — сразу друзья. */
  request(a: string, b: string): 'outgoing' | 'friends' | 'blocked' | 'self' {
    if (a === b) return 'self'
    if (this.blockedBetween(a, b)) return 'blocked'
    const mine = this.edge(a, b)?.state
    if (mine === 'friends') return 'friends'
    if (this.edge(b, a)?.state === 'outgoing' || mine === 'incoming') { this.setEdge(a, b, 'friends'); this.setEdge(b, a, 'friends'); return 'friends' }
    this.setEdge(a, b, 'outgoing')
    this.setEdge(b, a, 'incoming')
    return 'outgoing'
  }
  accept(a: string, b: string): boolean {
    if (this.edge(a, b)?.state !== 'incoming') return false
    this.setEdge(a, b, 'friends'); this.setEdge(b, a, 'friends')
    return true
  }
  /** Отклонить заявку, отменить свою или удалить из друзей — связь исчезает с обеих сторон (блокировку не трогает) */
  unfriend(a: string, b: string): boolean {
    const s = this.edge(a, b)?.state
    if (!s || s === 'blocked') return false
    this.setEdge(a, b, undefined)
    if (this.edge(b, a)?.state !== 'blocked') this.setEdge(b, a, undefined)
    return true
  }
  block(a: string, b: string) {
    this.setEdge(a, b, 'blocked')
    if (this.edge(b, a)?.state !== 'blocked') this.setEdge(b, a, undefined)
  }
  unblock(a: string, b: string) { if (this.edge(a, b)?.state === 'blocked') this.setEdge(a, b, undefined) }

  // ---------------- беседы ----------------
  private convPath(id: string) { return join(this.convDir, `${id}.json`) }
  private index(c: Conversation) {
    this.convs.set(c.id, c)
    for (const m of c.members) { if (!this.byMember.has(m.account)) this.byMember.set(m.account, new Set()); this.byMember.get(m.account)!.add(c.id) }
    if (c.kind === 'direct') this.direct.set(directKey(c.created_by, c.members.map((m) => m.account).find((x) => x !== c.created_by)!), c.id)
  }
  private saveConv(c: Conversation) {
    writeJson(this.convPath(c.id), c)
    // участники могли уйти: пересобираем их принадлежность
    for (const set of this.byMember.values()) set.delete(c.id)
    this.index(c)
  }
  conversation(id: string): Conversation | undefined { return CONV_RE.test(id) ? this.convs.get(id) : undefined }
  member(c: Conversation, a: string) { return c.members.find((m) => m.account === a) }
  conversationsOf(a: string): Conversation[] { return [...(this.byMember.get(a) ?? [])].map((id) => this.convs.get(id)!).filter(Boolean) }

  /** Личная беседа — одна на пару: второй вызов вернёт ту же */
  directWith(a: string, b: string): Conversation {
    const id = this.direct.get(directKey(a, b))
    if (id) return this.convs.get(id)!
    const now = new Date().toISOString()
    const c: Conversation = { id: `c_${hex()}`, kind: 'direct', members: [a, b].map((account) => ({ account, role: 'member' as const, joined_at: now })), created_by: a, created_at: now }
    this.saveConv(c)
    return c
  }
  createGroup(owner: string, title: string, others: string[]): Conversation {
    const now = new Date().toISOString()
    const c: Conversation = {
      id: `c_${hex()}`, kind: 'group', title, created_by: owner, created_at: now,
      members: [{ account: owner, role: 'owner', joined_at: now }, ...[...new Set(others)].filter((x) => x !== owner).map((account) => ({ account, role: 'member' as const, joined_at: now }))],
    }
    this.saveConv(c)
    return c
  }
  rename(c: Conversation, title: string) { c.title = title; this.saveConv(c) }
  addMember(c: Conversation, a: string) {
    if (this.member(c, a)) return
    c.members.push({ account: a, role: 'member', joined_at: new Date().toISOString() })
    this.saveConv(c)
  }
  /** Ушёл владелец — владельцем становится самый давний участник; ушли все — беседа остаётся без участников */
  removeMember(c: Conversation, a: string) {
    const was = this.member(c, a)
    if (!was) return
    c.members = c.members.filter((m) => m.account !== a)
    if (was.role === 'owner' && c.members.length) c.members[0].role = 'owner'
    this.saveConv(c)
  }
  markRead(c: Conversation, a: string, messageId: string) {
    const m = this.member(c, a)
    if (!m || (m.last_read && m.last_read >= messageId)) return
    m.last_read = messageId
    this.saveConv(c)
  }

  // ---------------- сообщения ----------------
  private msgPath(cid: string) { return join(this.msgDir, `${cid}.jsonl`) }
  /** Лента беседы: файл — журнал (сообщения и пометки «удалено»), в памяти — свёртка */
  messages(cid: string): ChatMessage[] {
    let list = this.msgs.get(cid)
    if (list) return list
    list = []
    const byId = new Map<string, ChatMessage>()
    if (existsSync(this.msgPath(cid))) {
      for (const line of readFileSync(this.msgPath(cid), 'utf8').split('\n')) {
        if (!line) continue
        try {
          const x = JSON.parse(line)
          if (x.deleted) { const m = byId.get(x.deleted); if (m) m.deleted_at = x.at } else { byId.set(x.id, x); list.push(x) }
        } catch { /* оборванная строка после сбоя */ }
      }
    }
    this.msgs.set(cid, list)
    return list
  }
  /** Монотонный id: время + счётчик — порядок ленты по id, а не по часам клиента */
  private nextId() {
    let id = `g${Date.now().toString(36).padStart(9, '0')}0000`
    if (id <= this.lastId) {
      const n = parseInt(this.lastId.slice(10), 36) + 1
      id = this.lastId.slice(0, 10) + n.toString(36).padStart(4, '0')
    }
    this.lastId = id
    return id
  }
  post(c: Conversation, author: string, m: Pick<ChatMessage, 'kind' | 'body' | 'media_id' | 'holo_id' | 'client_id'>): { message: ChatMessage; repeated: boolean } {
    const list = this.messages(c.id)
    if (m.client_id) {
      const same = list.find((x) => x.author === author && x.client_id === m.client_id)
      if (same) return { message: same, repeated: true }
    }
    const message: ChatMessage = { id: this.nextId(), conversation_id: c.id, author, created_at: new Date().toISOString(), ...strip(m), kind: m.kind }
    appendFileSync(this.msgPath(c.id), JSON.stringify(message) + '\n')
    list.push(message)
    c.last_message_at = message.created_at
    this.markRead(c, author, message.id) // своё — прочитано
    this.saveConv(c)
    return { message, repeated: false }
  }
  message(c: Conversation, id: string) { return this.messages(c.id).find((m) => m.id === id) }
  /** Удалить у всех: в ленте — пометка, медиа — физически */
  remove(c: Conversation, m: ChatMessage) {
    if (m.deleted_at) return
    m.deleted_at = new Date().toISOString()
    appendFileSync(this.msgPath(c.id), JSON.stringify({ deleted: m.id, at: m.deleted_at }) + '\n')
    if (m.media_id) this.removeMedia(m.media_id)
  }

  /**
   * Удаление аккаунта: связи с друзьями (у обеих сторон, включая чужие блокировки), его сообщения — у всех,
   * из групп — выходит, личные беседы остаются собеседнику с пометками «удалено». → беседы, где он был
   */
  removeAccount(a: string): Conversation[] {
    for (const f of readdirSync(this.friendsDir)) {
      if (!f.endsWith('.json')) continue
      const other = f.slice(0, -5)
      if (other === a) continue
      if (this.edges(other)[a]) this.setEdge(other, a, undefined)
    }
    rmSync(this.edgesPath(a), { force: true })
    const convs = this.conversationsOf(a)
    for (const c of convs) {
      for (const m of this.messages(c.id)) if (m.author === a) this.remove(c, m)
      this.removeMember(c, a)
    }
    // загруженное, но не отправленное
    for (const f of readdirSync(this.mediaDir)) {
      if (!f.endsWith('.json')) continue
      const m = this.media(f.slice(0, -5))
      if (m?.owner === a) this.removeMedia(m.id)
    }
    return convs
  }

  /** Уборка: загруженное и не отправленное за сутки — прочь (как черновики студии) */
  sweepMedia(now = Date.now()): number {
    let n = 0
    for (const f of readdirSync(this.mediaDir)) {
      if (!f.endsWith('.json')) continue
      const m = this.media(f.slice(0, -5))
      if (m && !m.conversation_id && now - Date.parse(m.created_at) > 24 * 3600_000) { this.removeMedia(m.id); n++ }
    }
    return n
  }

  // ---------------- жалобы ----------------
  private reportsPath() { return join(this.friendsDir, '..', 'reports.json') }
  reports(): Report[] { return readJson<Report[]>(this.reportsPath(), []) }
  addReport(r: Omit<Report, 'id' | 'created_at' | 'status'>): Report {
    const report: Report = { id: `r_${hex()}`, created_at: new Date().toISOString(), status: 'open', ...r }
    writeJson(this.reportsPath(), [...this.reports(), report])
    return report
  }
  resolveReport(id: string, status: Report['status']): Report | undefined {
    const list = this.reports()
    const r = list.find((x) => x.id === id)
    if (!r) return undefined
    r.status = status
    r.resolved_at = new Date().toISOString()
    writeJson(this.reportsPath(), list)
    return r
  }
  /** Страница ленты назад: до before (не включая), последние limit — по возрастанию */
  page(cid: string, before: string | undefined, limit: number): ChatMessage[] {
    const list = this.messages(cid)
    const end = before ? list.findIndex((m) => m.id >= before) : -1
    const upto = end < 0 ? list.length : end
    return list.slice(Math.max(0, upto - limit), upto)
  }
  unread(c: Conversation, a: string): number {
    const last = this.member(c, a)?.last_read ?? ''
    return this.messages(c.id).filter((m) => m.id > last && m.author !== a && !m.deleted_at).length
  }

  // ---------------- медиа ----------------
  mediaPath(id: string) { return join(this.mediaDir, `${id}.bin`) }
  private mediaMeta(id: string) { return join(this.mediaDir, `${id}.json`) }
  addMedia(m: Omit<Media, 'id' | 'created_at'>, file: string): Media {
    const media: Media = { id: `md_${hex()}`, created_at: new Date().toISOString(), ...m }
    renameSync(file, this.mediaPath(media.id))
    writeJson(this.mediaMeta(media.id), media)
    return media
  }
  media(id: string): Media | undefined { return MEDIA_RE.test(id) ? readJson<Media | undefined>(this.mediaMeta(id), undefined) : undefined }
  /** Медиа прикрепляется к одной беседе — дальше его видят только её участники */
  attachMedia(m: Media, cid: string) { writeJson(this.mediaMeta(m.id), { ...m, conversation_id: cid }) }
  removeMedia(id: string) { rmSync(this.mediaPath(id), { force: true }); rmSync(this.mediaMeta(id), { force: true }) }
}

const directKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`)
function strip<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>
}
