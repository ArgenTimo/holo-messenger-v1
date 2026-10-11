// Social (docs/mobile/03-data-model.md): friends, chats (direct and groups), messages, chat media.
// Storage is JSON files, like accounts; the interface is narrow so that moving to Postgres (docs/mobile/02) changes only
// this file. The rules (who may write to whom) live here too; routes only translate them to HTTP (api-social.ts).
import { mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, existsSync, appendFileSync, rmSync, copyFileSync, linkSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'

export type FriendState = 'friends' | 'outgoing' | 'incoming' | 'blocked'
export interface FriendEdge { state: FriendState; since: string }

export interface Member {
  account: string; role: 'owner' | 'admin' | 'member'; joined_at: string; last_read?: string
  /** no pushes from this chat until this time ("forever" — a far date); events still arrive: the chat stays live on screen */
  muted_until?: string
  /**
   * Direct chat, this member blocked the other: their read mark as it was at that moment. The blocked person keeps
   * seeing exactly this (ticks frozen, as in WhatsApp) — reading the old messages later must not light up ✓✓.
   */
  read_snapshot?: string
}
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
  /** client retry key (Idempotency-Key): the same request a second time does not create a second message */
  client_id?: string
  /** a reply to this message of the same chat */
  reply_to?: string
  /**
   * Not shown to these accounts. A direct-chat message from someone who is blocked by the other side: the sender sees it
   * as sent (one tick), the blocker never gets it — not even after unblocking (WhatsApp policy: a block is not detectable).
   */
  hidden_for?: string[]
  /** forwarded: the original author's nick at forward time */
  forwarded_from?: string
  /** text edited by the author (within EDIT_WINDOW_MS) */
  edited_at?: string
  /** emoji → accounts that reacted with it (one reaction per person) */
  reactions?: Record<string, string[]>
  /** a holo opened by these recipients (first time); one-time holos use the server's own view record instead */
  opened?: Record<string, string>
}

export interface Media { id: string; owner: string; kind: 'voice' | 'video_note'; container: 'webm' | 'mp4'; duration_ms: number; size: number; created_at: string; conversation_id?: string }

export const LIMITS = { text: 4000, title: 64, groupMembers: 50, voiceS: 300, noteS: 60 }
/** The fixed reaction set: short, universal, the same on every platform */
export const REACTIONS = ['❤️', '😂', '😮', '😢', '👍', '🔥'] as const
/** Own text can be edited for 15 minutes — like Telegram's habit, but without rewriting old history */
export const EDIT_WINDOW_MS = 15 * 60_000

/** A report (moderation, docs/mobile/09 #4): on a person or a message; the content is a snapshot taken at report time */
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

  // ---------------- friends ----------------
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
  /** b blocked a or a blocked b: they neither see nor write to each other */
  blockedBetween(a: string, b: string) { return this.edge(a, b)?.state === 'blocked' || this.edge(b, a)?.state === 'blocked' }

  /** Request from a to b. If there is already one the other way — friends at once. */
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
  /** Decline a request, cancel your own or unfriend — the link disappears on both sides (a block is left as is) */
  unfriend(a: string, b: string): boolean {
    const s = this.edge(a, b)?.state
    if (!s || s === 'blocked') return false
    this.setEdge(a, b, undefined)
    if (this.edge(b, a)?.state !== 'blocked') this.setEdge(b, a, undefined)
    return true
  }
  /**
   * a blocks b. b's side stays as it was (WhatsApp policy): b still sees a among friends and can write — the messages just
   * never reach a (hidden_for). A pending request from b disappears (a must not keep getting it). a's read mark in their
   * direct chat freezes for b. Only a's own edge changes.
   */
  block(a: string, b: string) {
    this.setEdge(a, b, 'blocked')
    const theirs = this.edge(b, a)?.state
    if (theirs && theirs !== 'friends' && theirs !== 'blocked') this.setEdge(b, a, undefined)
    const c = this.directBetween(a, b)
    const mine = c && this.member(c, a)
    if (c && mine) { mine.read_snapshot = mine.last_read ?? ''; this.saveConv(c) }
  }
  /** Unblock: if the other side still counts them as a friend, the friendship simply resumes; otherwise nothing is left */
  unblock(a: string, b: string) {
    if (this.edge(a, b)?.state !== 'blocked') return
    this.setEdge(a, b, this.edge(b, a)?.state === 'friends' ? 'friends' : undefined)
    const c = this.directBetween(a, b)
    const mine = c && this.member(c, a)
    if (c && mine && mine.read_snapshot !== undefined) { delete mine.read_snapshot; this.saveConv(c) }
  }
  /** Friends right away (an invite link: holding someone's code is their consent) */
  befriend(a: string, b: string): boolean {
    if (a === b || this.blockedBetween(a, b)) return false
    this.setEdge(a, b, 'friends'); this.setEdge(b, a, 'friends')
    return true
  }
  directBetween(a: string, b: string): Conversation | undefined {
    const id = this.direct.get(directKey(a, b))
    return id ? this.convs.get(id) : undefined
  }

  // ---------------- chats ----------------
  private convPath(id: string) { return join(this.convDir, `${id}.json`) }
  private index(c: Conversation) {
    this.convs.set(c.id, c)
    for (const m of c.members) { if (!this.byMember.has(m.account)) this.byMember.set(m.account, new Set()); this.byMember.get(m.account)!.add(c.id) }
    if (c.kind === 'direct') this.direct.set(directKey(c.created_by, c.members.map((m) => m.account).find((x) => x !== c.created_by)!), c.id)
  }
  private saveConv(c: Conversation) {
    writeJson(this.convPath(c.id), c)
    // members may have left: rebuild their membership
    for (const set of this.byMember.values()) set.delete(c.id)
    this.index(c)
  }
  conversation(id: string): Conversation | undefined { return CONV_RE.test(id) ? this.convs.get(id) : undefined }
  member(c: Conversation, a: string) { return c.members.find((m) => m.account === a) }
  conversationsOf(a: string): Conversation[] { return [...(this.byMember.get(a) ?? [])].map((id) => this.convs.get(id)!).filter(Boolean) }

  /** A direct chat — one per pair: a second call returns the same one */
  directWith(a: string, b: string): Conversation {
    const id = this.direct.get(directKey(a, b))
    if (id) return this.convs.get(id)!
    const now = new Date().toISOString()
    const c: Conversation = { id: `c_${hex()}`, kind: 'direct', members: [a, b].map((account) => ({ account, role: 'member' as const, joined_at: now })), created_by: a, created_at: now }
    this.saveConv(c)
    return c
  }
  /** title — empty: an unnamed group, each member sees the others' nicks as its name (WhatsApp habit) */
  createGroup(owner: string, title: string | undefined, others: string[]): Conversation {
    const now = new Date().toISOString()
    const c: Conversation = {
      id: `c_${hex()}`, kind: 'group', ...(title ? { title } : {}), created_by: owner, created_at: now,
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
  /** If the owner leaves, the longest-standing member becomes owner; if everyone leaves, the chat stays without members */
  removeMember(c: Conversation, a: string) {
    const was = this.member(c, a)
    if (!was) return
    c.members = c.members.filter((m) => m.account !== a)
    if (was.role === 'owner' && c.members.length) c.members[0].role = 'owner'
    this.saveConv(c)
  }
  /** Mute for a while or for good; undefined — notifications back on */
  setMute(c: Conversation, a: string, until: string | undefined) {
    const m = this.member(c, a)
    if (!m) return
    if (until) m.muted_until = until; else delete m.muted_until
    this.saveConv(c)
  }
  muted(c: Conversation, a: string, now = Date.now()) {
    const u = this.member(c, a)?.muted_until
    return !!u && Date.parse(u) > now
  }

  markRead(c: Conversation, a: string, messageId: string) {
    const m = this.member(c, a)
    if (!m || (m.last_read && m.last_read >= messageId)) return
    m.last_read = messageId
    this.saveConv(c)
  }

  // ---------------- messages ----------------
  private msgPath(cid: string) { return join(this.msgDir, `${cid}.jsonl`) }
  /** Chat feed: the file is a log (messages and "deleted" marks), memory holds the folded result */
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
          if (x.deleted) { const m = byId.get(x.deleted); if (m) m.deleted_at = x.at }
          else if (x.edited) { const m = byId.get(x.edited); if (m) { m.body = x.body; m.edited_at = x.at } }
          else if (x.react) { const m = byId.get(x.react); if (m) applyReaction(m, x.by, x.emoji) }
          else if (x.opened) { const m = byId.get(x.opened); if (m) (m.opened ??= {})[x.by] ??= x.at }
          else { byId.set(x.id, x); list.push(x) }
        } catch { /* a truncated line after a crash */ }
      }
    }
    this.msgs.set(cid, list)
    return list
  }
  /** Monotonic id: time + counter — the feed is ordered by id, not by the client's clock */
  private nextId() {
    let id = `g${Date.now().toString(36).padStart(9, '0')}0000`
    if (id <= this.lastId) {
      const n = parseInt(this.lastId.slice(10), 36) + 1
      id = this.lastId.slice(0, 10) + n.toString(36).padStart(4, '0')
    }
    this.lastId = id
    return id
  }
  post(c: Conversation, author: string, m: Pick<ChatMessage, 'kind' | 'body' | 'media_id' | 'holo_id' | 'client_id' | 'reply_to' | 'hidden_for' | 'forwarded_from'>): { message: ChatMessage; repeated: boolean } {
    const list = this.messages(c.id)
    if (m.client_id) {
      const same = list.find((x) => x.author === author && x.client_id === m.client_id)
      if (same) return { message: same, repeated: true }
    }
    const message: ChatMessage = { id: this.nextId(), conversation_id: c.id, author, created_at: new Date().toISOString(), ...strip(m), kind: m.kind }
    appendFileSync(this.msgPath(c.id), JSON.stringify(message) + '\n')
    list.push(message)
    // a message hidden from someone does not move the chat up — the chat list must not betray it either
    if (!message.hidden_for?.length) c.last_message_at = message.created_at
    this.markRead(c, author, message.id) // your own message counts as read
    this.saveConv(c)
    return { message, repeated: false }
  }
  message(c: Conversation, id: string) { return this.messages(c.id).find((m) => m.id === id) }
  /** A message as this account sees it: hidden ones do not exist for it */
  visibleMessage(c: Conversation, id: string, viewer: string) {
    const m = this.message(c, id)
    return m && visible(m, viewer) ? m : undefined
  }
  /** The last message this account can see (chat list preview and order) */
  lastVisible(c: Conversation, viewer: string): ChatMessage | undefined {
    const list = this.messages(c.id)
    for (let i = list.length - 1; i >= 0; i--) if (visible(list[i], viewer)) return list[i]
    return undefined
  }
  /** Own text, not deleted, within the edit window */
  edit(c: Conversation, m: ChatMessage, body: string) {
    m.body = body
    m.edited_at = new Date().toISOString()
    appendFileSync(this.msgPath(c.id), JSON.stringify({ edited: m.id, body, at: m.edited_at }) + '\n')
  }
  /** One reaction per person: a new emoji replaces the old one; null removes it */
  react(c: Conversation, m: ChatMessage, by: string, emoji: string | null) {
    applyReaction(m, by, emoji)
    appendFileSync(this.msgPath(c.id), JSON.stringify({ react: m.id, by, emoji, at: new Date().toISOString() }) + '\n')
  }
  /** First open of a holo by a recipient (later opens change nothing) */
  markOpened(c: Conversation, m: ChatMessage, by: string): boolean {
    if (m.opened?.[by]) return false
    const at = new Date().toISOString()
    ;(m.opened ??= {})[by] = at
    appendFileSync(this.msgPath(c.id), JSON.stringify({ opened: m.id, by, at }) + '\n')
    return true
  }
  /** Delete for everyone: a mark in the feed, media removed physically */
  remove(c: Conversation, m: ChatMessage) {
    if (m.deleted_at) return
    m.deleted_at = new Date().toISOString()
    appendFileSync(this.msgPath(c.id), JSON.stringify({ deleted: m.id, at: m.deleted_at }) + '\n')
    if (m.media_id) this.removeMedia(m.media_id)
  }

  /**
   * Account deletion: friend links (on both sides, including other people's blocks), their messages — for everyone,
   * leaves groups, direct chats stay with the other person with "deleted" marks. → the chats they were in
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
    // uploaded but never sent
    for (const f of readdirSync(this.mediaDir)) {
      if (!f.endsWith('.json')) continue
      const m = this.media(f.slice(0, -5))
      if (m?.owner === a) this.removeMedia(m.id)
    }
    return convs
  }

  /** Cleanup: anything uploaded and not sent within a day goes (like studio drafts) */
  sweepMedia(now = Date.now()): number {
    let n = 0
    for (const f of readdirSync(this.mediaDir)) {
      if (!f.endsWith('.json')) continue
      const m = this.media(f.slice(0, -5))
      if (m && !m.conversation_id && now - Date.parse(m.created_at) > 24 * 3600_000) { this.removeMedia(m.id); n++ }
    }
    return n
  }

  // ---------------- reports ----------------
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
  /** A page of the feed going back: before `before` (exclusive), the last `limit` — ascending; only what `viewer` may see */
  page(cid: string, before: string | undefined, limit: number, viewer?: string): ChatMessage[] {
    const list = viewer ? this.messages(cid).filter((m) => visible(m, viewer)) : this.messages(cid)
    const end = before ? list.findIndex((m) => m.id >= before) : -1
    const upto = end < 0 ? list.length : end
    return list.slice(Math.max(0, upto - limit), upto)
  }
  unread(c: Conversation, a: string): number {
    const last = this.member(c, a)?.last_read ?? ''
    return this.messages(c.id).filter((m) => m.id > last && m.author !== a && !m.deleted_at && visible(m, a)).length
  }

  // ---------------- media ----------------
  mediaPath(id: string) { return join(this.mediaDir, `${id}.bin`) }
  private mediaMeta(id: string) { return join(this.mediaDir, `${id}.json`) }
  addMedia(m: Omit<Media, 'id' | 'created_at'>, file: string): Media {
    const media: Media = { id: `md_${hex()}`, created_at: new Date().toISOString(), ...m }
    renameSync(file, this.mediaPath(media.id))
    writeJson(this.mediaMeta(media.id), media)
    return media
  }
  media(id: string): Media | undefined { return MEDIA_RE.test(id) ? readJson<Media | undefined>(this.mediaMeta(id), undefined) : undefined }
  /** Forwarding: a copy of the file owned by the forwarder (each chat owns its media; deleting one leaves the other) */
  /**
   * Forwarding: a new media record over the SAME file — a hard link, not a copy. Forwarding is cheap for anyone
   * (up to the message limit), so a byte copy per forward would let one account fill the disk; with a link the file
   * exists once however often it is forwarded, and deleting one message leaves the other links intact.
   */
  copyMedia(m: Media, owner: string): Media {
    const media: Media = { ...m, id: `md_${hex()}`, owner, created_at: new Date().toISOString() }
    delete media.conversation_id
    try { linkSync(this.mediaPath(m.id), this.mediaPath(media.id)) } catch { copyFileSync(this.mediaPath(m.id), this.mediaPath(media.id)) }
    writeJson(this.mediaMeta(media.id), media)
    return media
  }
  /** Media is attached to one chat — from then on only its members see it */
  attachMedia(m: Media, cid: string) { writeJson(this.mediaMeta(m.id), { ...m, conversation_id: cid }) }
  removeMedia(id: string) { rmSync(this.mediaPath(id), { force: true }); rmSync(this.mediaMeta(id), { force: true }) }
}

const directKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`)
/** Hidden messages do not exist for the accounts they are hidden from */
export const visible = (m: ChatMessage, viewer: string) => !m.hidden_for?.includes(viewer)
function applyReaction(m: ChatMessage, by: string, emoji: string | null) {
  const r = m.reactions ?? {}
  for (const k of Object.keys(r)) { r[k] = r[k].filter((x) => x !== by); if (!r[k].length) delete r[k] }
  if (emoji) (r[emoji] ??= []).push(by)
  m.reactions = r
}
function strip<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>
}
