// Social API (docs/mobile/04, "v2 — social"): friends by nick, chats (direct and groups), messages
// (text, voice, video note, holo), read receipts, long-poll events. Everything is done as an account (Bearer).
// Rules: only chat members may write; in a direct chat — only a friend; a blocked person neither writes nor finds you.
import express from 'express'
import multer from 'multer'
import { mkdirSync, rmSync, statSync, existsSync, readFileSync, renameSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Accounts, Account } from './accounts'
import type { Store, MessageRecord } from './store'
import { Social, LIMITS, REPORT_REASONS, REACTIONS, EDIT_WINDOW_MS, visible, type ChatMessage, type Conversation, type ReportReason } from './social'
import type { EventBus } from './events'
import { bearer } from './api-v2'
import { RateLimiter, clientAddress, isPrivateAddress, limitKey } from './limits'
import { timingSafeEqual } from 'node:crypto'
import { PUSH_TOKEN_RE, type Devices, type PushMessage, type PushSender } from './push'
import { tr } from './dict'
import type { Lang } from '../shared/locales'
import { sniffContainer, untrustedInput } from '../worker/sniff'
import { probeArgs, measureDuration, run } from '../worker/ffmpeg'
import { TILE_WIDTH, TILE_HEIGHT } from '../shared/manifest'

export interface SocialDeps {
  accounts: Accounts
  social: Social
  events: EventBus
  store: Store
  publicUrl: (token: string) => string
  maxMediaMb: number
  /** chat messages per account: per hour / per day */
  messagesLimit?: { hour: number; day: number }
  /** admin token (reports); empty — report review is off */
  adminToken: string
  /** account deletion: its holo messages and entitlements (they live outside social) */
  onDeleteAccount: (accountId: string) => void
  limitLan: boolean
  devices: Devices
  push: PushSender
}

/** Control characters go (except newline and tab), edges are trimmed */
const cleanText = (s: string) => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').trim()

export function registerSocial(app: express.Express, d: SocialDeps) {
  const { accounts, social, events, store } = d
  const json = express.json({ limit: '16kb' })
  const msgLimit = new RateLimiter(d.messagesLimit ?? { hour: 600, day: 5000 })
  const friendLimit = new RateLimiter({ hour: 60, day: 200 })
  const tmp = join(social.mediaDir, 'tmp')
  mkdirSync(tmp, { recursive: true })
  const upload = multer({ dest: tmp, limits: { fileSize: d.maxMediaMb * 1024 * 1024, files: 1, fields: 4 } })

  const err = (res: express.Response, status: number, code: string, error: string) => void res.status(status).json({ error, code })
  const me = (req: express.Request, res: express.Response): Account | undefined => {
    const a = accounts.byToken(bearer(req))
    if (!a) err(res, 401, 'unauthorized', 'account token required')
    return a
  }
  /** Social works by nick: without a nick you are invisible in friends and groups */
  const meWithNick = (req: express.Request, res: express.Response): Account | undefined => {
    const a = me(req, res)
    if (a && !a.nick) { err(res, 409, 'no_nick', 'choose a nick first'); return undefined }
    return a
  }
  const nickOf = (id: string) => accounts.read(id)?.nick ?? null
  /** A person by nick — if they exist and are not hidden by a block */
  const target = (viewer: Account, nick: unknown): Account | undefined => {
    const t = typeof nick === 'string' ? accounts.byNick(nick.trim()) : undefined
    return t?.nick && !t.banned_at && !social.blockedBetween(viewer.id, t.id) ? t : undefined
  }

  // ---------------- views ----------------
  /** Length of a ready holo (from its manifest), cached: the chat shows it on the poster */
  const durations = new Map<string, number>()
  const holoDuration = (r: MessageRecord): number | undefined => {
    if (r.status !== 'ready' || r.deleted_at) return undefined
    if (!durations.has(r.id)) {
      try { durations.set(r.id, Number(JSON.parse(readFileSync(join(store.bundleDir(r.id), 'manifest.json'), 'utf8')).duration_ms) || 0) } catch { return undefined }
    }
    return durations.get(r.id) || undefined
  }
  /**
   * Who opened the author's holo in this chat — for the author only ("Opened 08:31", "Opened by 2 of 3"). A one-time holo
   * counts the server's own view record (per recipient); a normal one — the recipients' open receipts.
   */
  const openedFor = (r: MessageRecord, m: ChatMessage | undefined) => {
    const c = m ? social.conversation(m.conversation_id) : undefined
    if (!m || !c) return undefined
    const recipients = c.members.map((x) => x.account).filter((x) => x !== r.author_account && visible(m, x))
    const times = r.lifetime === 'once' && r.audience
      ? Object.entries(r.viewers ?? {}).filter(([acc]) => r.audience!.includes(acc))
      : Object.entries(m.opened ?? {}).filter(([acc]) => acc !== r.author_account)
    const last = times.map(([, t]) => t).sort().pop()
    return { count: times.length, of: recipients.length, ...(last ? { at: last } : {}), by: times.map(([acc]) => nickOf(acc)).filter(Boolean) }
  }
  const holoView = (id: string, viewer?: string, m?: ChatMessage) => {
    const r: MessageRecord | undefined = store.read(id)
    if (!r) return { id, status: 'expired' }
    // a one-time message in a chat can't be opened by link — so no link is handed out; the app needs the token to open the viewer
    const link = r.lifetime === 'once' && r.audience ? {} : { url: d.publicUrl(r.token) }
    const mine = !!viewer && viewer === r.author_account
    return {
      id, token: r.token, ...link, status: r.deleted_at ? 'expired' : r.status, progress: r.progress,
      lifetime: r.lifetime, once: r.lifetime === 'once', mode: r.mode, effect: r.effect.id,
      ...(holoDuration(r) ? { duration_ms: holoDuration(r), ...(r.lifetime === 'once' ? {} : { poster: `/api/v2/holo/${r.id}/poster.jpg` }) } : {}),
      ...(viewer && r.viewers?.[viewer] ? { viewed_at: r.viewers[viewer] } : {}),
      ...(viewer && m?.opened?.[viewer] ? { opened_at: m.opened[viewer] } : {}),
      ...(mine ? { opened: openedFor(r, m) } : {}),
    }
  }
  const messageView = (m: ChatMessage, viewer?: string) => {
    const base = { id: m.id, conversation_id: m.conversation_id, author: nickOf(m.author), kind: m.kind, created_at: m.created_at }
    if (m.deleted_at) return { ...base, deleted: true }
    const media = m.media_id ? social.media(m.media_id) : undefined
    return {
      ...base,
      ...(m.body !== undefined ? { body: m.body } : {}),
      ...(media ? { media: { id: media.id, duration_ms: media.duration_ms, url: `/api/v2/media/${media.id}` } } : {}),
      ...(m.holo_id ? { holo: holoView(m.holo_id, viewer, m) } : {}),
      ...(m.reply_to ? { reply_to: replyView(m.conversation_id, m.reply_to) } : {}),
      ...(m.edited_at ? { edited_at: m.edited_at } : {}),
      ...(m.forwarded_from ? { forwarded_from: m.forwarded_from } : {}),
      ...(m.reactions && Object.keys(m.reactions).length ? { reactions: reactionsView(m) } : {}),
    }
  }
  /** Reactions: in the fixed order, with who reacted (nicks; the client marks its own) */
  const reactionsView = (m: ChatMessage) => REACTIONS.filter((e) => m.reactions?.[e]?.length)
    .map((emoji) => ({ emoji, count: m.reactions![emoji].length, nicks: m.reactions![emoji].map(nickOf).filter(Boolean) as string[] }))
  /** The quoted message inside a reply: who and a short excerpt (a deleted one stays "deleted") */
  function replyView(cid: string, id: string) {
    const c = social.conversation(cid)
    const q = c ? social.message(c, id) : undefined
    if (!q) return { id, deleted: true }
    if (q.deleted_at) return { id, author: nickOf(q.author), kind: q.kind, deleted: true }
    return { id, author: nickOf(q.author), kind: q.kind, ...(q.body ? { body: q.body.length > 140 ? `${q.body.slice(0, 140)}…` : q.body } : {}) }
  }
  /**
   * An unnamed group is called by its members — "You, @max, @kate" (WhatsApp): different for each member, never your own
   * nick, and never the same as the one-to-one chat with that person (hence "You" first)
   */
  const autoTitle = (c: Conversation, viewer: string) => {
    const others = c.members.filter((m) => m.account !== viewer).map((m) => nickOf(m.account)).filter(Boolean).map((n) => `@${n}`)
    if (!others.length) return 'Only you'
    return others.length <= 3 ? ['You', ...others].join(', ') : `You, ${others.slice(0, 2).join(', ')} +${others.length - 2}`
  }
  /**
   * Others' read marks — for ✓✓ on own messages. Only from those who may still reach the viewer (as the read event).
   * Someone who blocked the viewer: their mark as it was at the moment of the block (frozen, nothing to notice).
   */
  const readMarkFor = (c: Conversation, m: Conversation['members'][number], viewer: string) => {
    if (m.account === viewer) return undefined
    if (reach(c, m.account) === 'deliver') return m.last_read || undefined
    return c.kind === 'direct' && social.edge(m.account, viewer)?.state === 'blocked' ? m.read_snapshot || undefined : undefined
  }
  const convView = (c: Conversation, viewer: string) => {
    const last = social.lastVisible(c, viewer)
    return {
      id: c.id, kind: c.kind, created_at: c.created_at,
      ...(c.kind === 'group' ? { title: c.title ?? autoTitle(c, viewer), named: !!c.title } : { peer: nickOf(c.members.find((m) => m.account !== viewer)?.account ?? viewer) }),
      members: c.members.map((m) => { const lr = readMarkFor(c, m, viewer); return { nick: nickOf(m.account), role: m.role, ...(lr ? { last_read: lr } : {}) } }),
      last_message: last ? messageView(last, viewer) : null,
      unread: social.unread(c, viewer),
      last_read: social.member(c, viewer)?.last_read ?? null,
      muted_until: social.muted(c, viewer) ? social.member(c, viewer)!.muted_until : null,
    }
  }
  const memberIds = (c: Conversation) => c.members.map((m) => m.account)
  /** Who gets events about this message: the members it is not hidden from */
  const audienceOf = (c: Conversation, m: ChatMessage) => memberIds(c).filter((x) => visible(m, x))
  /**
   * Can a reach the other side of this chat — messages, typing, read receipts, reactions? One rule for every route.
   *   deliver — yes (groups always; a direct chat while both are friends);
   *   shadow  — a direct chat where the OTHER side blocked a: a notices nothing (friends list, sending, one tick), but
   *             nothing reaches the other side — messages are stored hidden from them, signals are dropped (WhatsApp);
   *   none    — a direct chat a can no longer write to (unfriended, or a blocked them): an honest "not friends".
   */
  const reach = (c: Conversation, a: string): 'deliver' | 'shadow' | 'none' => {
    if (c.kind !== 'direct') return 'deliver'
    const other = c.members.find((m) => m.account !== a)?.account
    if (!other || social.edge(a, other)?.state !== 'friends') return 'none'
    const theirs = social.edge(other, a)?.state
    return theirs === 'friends' ? 'deliver' : theirs === 'blocked' ? 'shadow' : 'none'
  }
  const mayReach = (c: Conversation, a: string) => reach(c, a) === 'deliver'
  /** In a direct chat — the other member */
  const otherOf = (c: Conversation, a: string) => c.members.find((m) => m.account !== a)?.account
  const convOf = (req: express.Request, res: express.Response, a: Account): Conversation | undefined => {
    const c = social.conversation(String(req.params.id))
    if (!c || !social.member(c, a.id)) { err(res, 404, 'not_found', 'chat not found'); return undefined }
    return c
  }

  // ---------------- friends ----------------
  // ---------------- push: only to those who are not online; who and what — never the text ----------------
  const notify = (to: string[], build: (lang: Lang) => PushMessage) => {
    for (const a of new Set(to)) {
      if (events.online(a)) continue
      for (const dev of d.devices.list(a)) {
        d.push.send(dev, build(dev.lang))
          .then((r) => { if (r === 'invalid') d.devices.remove(a, dev.token) })
          .catch((e) => console.error(`[push] ${(e as Error).message}`))
      }
    }
  }
  const PUSH_KIND: Record<string, string> = { text: 'push.message', voice: 'push.voice', video_note: 'push.video', holo: 'push.holo' }
  /** "Anna" / "Family · Anna: …" — the group title first, so the lock screen shows where it came from */
  const pushFor = (c: Conversation, author: Account, kind: string) => (lang: Lang): PushMessage => {
    const what = tr(lang, PUSH_KIND[kind] ?? 'push.message')
    return c.kind === 'group'
      ? { title: c.title ?? 'HOLO', body: `${author.nick}: ${what}`, data: { type: 'message', conversation_id: c.id } }
      : { title: author.nick ?? 'HOLO', body: what, data: { type: 'message', conversation_id: c.id } }
  }

  // who invites me: the app shows "@nick invites you — add?" before anything is sent (an invite link must not act on
  // its own — any page could link to ?ref=<code>). Only the nick; nothing for banned, blocked or one's own code
  const inviteLookups = new RateLimiter({ hour: 120, day: 500 })
  app.get('/api/v2/invites/:code', (req, res) => {
    const a = me(req, res)
    if (!a) return
    if (!inviteLookups.take(a.id).ok) return err(res, 429, 'rate_limited', 'too many requests')
    const t = accounts.byReferralCode(String(req.params.code).trim())
    if (!t?.nick || t.banned_at || t.id === a.id || social.blockedBetween(a.id, t.id)) return err(res, 404, 'not_found', 'not found')
    res.json({ nick: t.nick, friends: social.areFriends(a.id, t.id) })
  })

  app.get('/api/v2/friends', (req, res) => {
    const a = me(req, res)
    if (!a) return
    const out: Record<string, { nick: string; since: string }[]> = { friends: [], incoming: [], outgoing: [], blocked: [] }
    for (const [id, e] of Object.entries(social.edges(a.id))) {
      const nick = nickOf(id)
      if (nick) out[e.state === 'friends' ? 'friends' : e.state].push({ nick, since: e.since })
    }
    res.json(out)
  })

  app.post('/api/v2/friends', json, (req, res) => {
    const a = meWithNick(req, res)
    if (!a) return
    // an invite link (someone's referral code). The code is permanent and often posted publicly (a bio, a channel),
    // so holding it is consent to ASK, not to be added: friends right away only for the account created from that very
    // invitation (a real invite); anyone else sends a request — even to "invite only" people — which they may decline
    if (typeof req.body?.code === 'string') {
      const t = accounts.byReferralCode(req.body.code.trim())
      if (!t?.nick || t.banned_at || social.blockedBetween(a.id, t.id)) return err(res, 404, 'not_found', 'not found')
      if (t.id === a.id) return err(res, 422, 'self', 'that is you')
      if (social.areFriends(a.id, t.id)) return void res.json({ nick: t.nick, state: 'friends' })
      if (!friendLimit.take(a.id).ok) return err(res, 429, 'rate_limited', 'too many requests')
      if (a.referred_by === t.id) {
        social.befriend(a.id, t.id)
        events.emit([a.id, t.id], 'friend.accepted', { nicks: [a.nick, t.nick], by: a.nick })
        return void res.json({ nick: t.nick, state: 'friends' })
      }
      const r = social.request(a.id, t.id)
      if (r === 'blocked') return err(res, 404, 'not_found', 'not found')
      if (r === 'friends') events.emit([a.id, t.id], 'friend.accepted', { nicks: [a.nick, t.nick], by: a.nick })
      else {
        events.emit([t.id], 'friend.request', { nick: a.nick })
        notify([t.id], (lang) => ({ title: a.nick!, body: tr(lang, 'push.friend'), data: { type: 'friend.request', nick: a.nick! } }))
      }
      return void res.status(r === 'friends' ? 200 : 201).json({ nick: t.nick, state: r === 'self' ? 'friends' : r })
    }
    const t = target(a, req.body?.nick)
    if (!t) return err(res, 404, 'not_found', 'not found')
    if (t.id === a.id) return err(res, 422, 'self', 'that is you')
    // "only by invite link": a request by nick is refused — unless they asked first (then it is just an accept)
    if (t.add_policy === 'invite' && social.edge(a.id, t.id)?.state !== 'incoming' && !social.areFriends(a.id, t.id)) return err(res, 403, 'invite_only', 'accepts friends only by invite link')
    if (social.edge(a.id, t.id)?.state === undefined && !friendLimit.take(a.id).ok) return err(res, 429, 'rate_limited', 'too many requests')
    const r = social.request(a.id, t.id)
    if (r === 'blocked') return err(res, 404, 'not_found', 'not found')
    if (r === 'friends') events.emit([a.id, t.id], 'friend.accepted', { nicks: [a.nick, t.nick], by: a.nick })
    else {
      events.emit([t.id], 'friend.request', { nick: a.nick })
      notify([t.id], (lang) => ({ title: a.nick!, body: tr(lang, 'push.friend'), data: { type: 'friend.request', nick: a.nick! } }))
    }
    res.status(r === 'friends' ? 200 : 201).json({ nick: t.nick, state: r === 'self' ? 'friends' : r })
  })

  app.post('/api/v2/friends/:nick/accept', (req, res) => {
    const a = meWithNick(req, res)
    if (!a) return
    const t = target(a, req.params.nick)
    if (!t || !social.accept(a.id, t.id)) return err(res, 404, 'not_found', 'no such request')
    events.emit([a.id, t.id], 'friend.accepted', { nicks: [a.nick, t.nick], by: a.nick })
    res.json({ nick: t.nick, state: 'friends' })
  })

  // decline a request, cancel your own, unfriend — one "remove the link" action
  const unfriend = (req: express.Request, res: express.Response) => {
    const a = me(req, res)
    if (!a) return
    const t = typeof req.params.nick === 'string' ? accounts.byNick(req.params.nick) : undefined
    if (!t || !social.unfriend(a.id, t.id)) return err(res, 404, 'not_found', 'no such link')
    events.emit([a.id, t.id], 'friend.removed', { nicks: [a.nick, t.nick] })
    res.json({ ok: true })
  }
  app.post('/api/v2/friends/:nick/decline', unfriend)
  app.delete('/api/v2/friends/:nick', unfriend)

  app.post('/api/v2/friends/:nick/block', (req, res) => {
    const a = me(req, res)
    if (!a) return
    const t = accounts.byNick(String(req.params.nick))
    if (!t || t.id === a.id) return err(res, 404, 'not_found', 'not found')
    social.block(a.id, t.id)
    events.emit([a.id], 'friend.removed', { nicks: [a.nick, t.nick] }) // nothing for the blocked person: they must not find out
    res.json({ ok: true })
  })
  app.delete('/api/v2/friends/:nick/block', (req, res) => {
    const a = me(req, res)
    if (!a) return
    const t = accounts.byNick(String(req.params.nick))
    if (t) social.unblock(a.id, t.id)
    events.emit([a.id], 'friend.removed', { nicks: [a.nick, t?.nick ?? null] }) // own lists refresh (the friendship may resume)
    res.json({ ok: true, state: t && social.areFriends(a.id, t.id) ? 'friends' : 'none' })
  })

  // ---------------- chats ----------------
  app.post('/api/v2/conversations', json, (req, res) => {
    const a = meWithNick(req, res)
    if (!a) return
    const b = req.body ?? {}
    if (b.kind === 'direct') {
      const t = typeof b.nick === 'string' ? accounts.byNick(b.nick.trim()) : undefined
      if (!t?.nick || t.banned_at || t.id === a.id) return err(res, 404, 'not_found', 'not found')
      // a friend in YOUR list opens the chat even if they blocked you (nothing to notice); otherwise a block hides them
      if (!social.areFriends(a.id, t.id)) return social.blockedBetween(a.id, t.id) ? err(res, 404, 'not_found', 'not found') : err(res, 403, 'not_friends', 'you can only write to friends')
      return void res.json(convView(social.directWith(a.id, t.id), a.id))
    }
    if (b.kind === 'group') {
      // the title may be empty: an unnamed group shows the others' nicks to each member
      const title = typeof b.title === 'string' ? cleanText(b.title) : ''
      if (title.length > LIMITS.title) return err(res, 422, 'invalid', `title: up to ${LIMITS.title} characters`)
      const nicks = Array.isArray(b.nicks) ? b.nicks : []
      if (nicks.length + 1 > LIMITS.groupMembers) return err(res, 422, 'too_many', `a group holds at most ${LIMITS.groupMembers}`)
      const others: string[] = []
      for (const n of nicks) {
        const t = target(a, n)
        if (!t || !social.areFriends(a.id, t.id)) return err(res, 403, 'not_friends', `only friends can join a group: ${String(n).slice(0, 20)}`)
        others.push(t.id)
      }
      if (!others.length) return err(res, 422, 'invalid', 'a group needs at least one more person')
      const c = social.createGroup(a.id, title || undefined, others)
      events.emit(memberIds(c), 'conversation.updated', { conversation_id: c.id })
      return void res.status(201).json(convView(c, a.id))
    }
    err(res, 422, 'invalid', 'kind: direct | group')
  })

  app.get('/api/v2/conversations', (req, res) => {
    const a = me(req, res)
    if (!a) return
    // order by the last message the viewer can see: a hidden one must not move a chat up
    const at = (c: Conversation) => social.lastVisible(c, a.id)?.created_at ?? c.created_at
    const list = social.conversationsOf(a.id).sort((x, y) => at(y).localeCompare(at(x)))
    res.json({ conversations: list.map((c) => convView(c, a.id)) })
  })

  app.get('/api/v2/conversations/:id', (req, res) => {
    const a = me(req, res)
    const c = a && convOf(req, res, a)
    if (c) res.json(convView(c, a!.id))
  })

  app.patch('/api/v2/conversations/:id', json, (req, res) => {
    const a = me(req, res)
    const c = a && convOf(req, res, a)
    if (!c) return
    if (c.kind !== 'group' || social.member(c, a!.id)!.role === 'member') return err(res, 403, 'forbidden', 'only the group owner can change it')
    const title = typeof req.body?.title === 'string' ? cleanText(req.body.title) : ''
    if (!title || title.length > LIMITS.title) return err(res, 422, 'invalid', `title: 1–${LIMITS.title} characters`)
    social.rename(c, title)
    events.emit(memberIds(c), 'conversation.updated', { conversation_id: c.id })
    res.json(convView(c, a!.id))
  })

  // add to a group: any member may add their own friend
  app.post('/api/v2/conversations/:id/members', json, (req, res) => {
    const a = me(req, res)
    const c = a && convOf(req, res, a)
    if (!c) return
    if (c.kind !== 'group') return err(res, 403, 'forbidden', 'cannot add people to a direct chat')
    const t = target(a!, req.body?.nick)
    if (!t || !social.areFriends(a!.id, t.id)) return err(res, 403, 'not_friends', 'you can only add a friend')
    if (c.members.length >= LIMITS.groupMembers && !social.member(c, t.id)) return err(res, 422, 'too_many', `a group holds at most ${LIMITS.groupMembers}`)
    social.addMember(c, t.id)
    events.emit(memberIds(c), 'conversation.updated', { conversation_id: c.id })
    res.json(convView(c, a!.id))
  })

  // remove from a group: yourself — anyone (leave), someone else — owner or admin
  app.delete('/api/v2/conversations/:id/members/:nick', (req, res) => {
    const a = me(req, res)
    const c = a && convOf(req, res, a)
    if (!c) return
    if (c.kind !== 'group') return err(res, 403, 'forbidden', 'cannot leave a direct chat')
    const t = accounts.byNick(String(req.params.nick))
    if (!t || !social.member(c, t.id)) return err(res, 404, 'not_found', 'not a member')
    if (t.id !== a!.id && social.member(c, a!.id)!.role === 'member') return err(res, 403, 'forbidden', 'only the group owner can remove people')
    const before = memberIds(c)
    social.removeMember(c, t.id)
    events.emit(before, 'conversation.updated', { conversation_id: c.id })
    res.json({ ok: true })
  })

  // ---------------- messages ----------------
  app.get('/api/v2/conversations/:id/messages', (req, res) => {
    const a = me(req, res)
    const c = a && convOf(req, res, a)
    if (!c) return
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50))
    const before = typeof req.query.before === 'string' ? req.query.before : undefined
    res.json({ messages: social.page(c.id, before, limit, a!.id).map((m) => messageView(m, a!.id)) })
  })

  app.post('/api/v2/conversations/:id/messages', json, (req, res) => {
    const a = me(req, res)
    const c = a && convOf(req, res, a)
    if (!c) return
    const way = reach(c, a!.id)
    if (way === 'none') return err(res, 403, 'not_friends', 'you can only write to friends')
    // shadow: blocked by the other side — stored, shown to the sender as sent, hidden from the one who blocked
    const hidden_for = way === 'shadow' ? [otherOf(c, a!.id)!] : undefined
    const others = c.members.filter((m) => m.account !== a!.id && !hidden_for?.includes(m.account)).map((m) => m.account)
    const key = req.get('idempotency-key')
    if (key !== undefined && !/^[\w.-]{1,64}$/.test(key)) return err(res, 422, 'invalid', 'Idempotency-Key: up to 64 characters [A-Za-z0-9_.-]')
    if (key) {
      const same = social.messages(c.id).find((m) => m.author === a!.id && m.client_id === key)
      if (same) return void res.json(messageView(same, a!.id)) // a repeat returns the same message, not counted against the limit
    }
    const b = req.body ?? {}
    // a reply: to a message of this same chat (any kind, not deleted, one you can see)
    let reply_to: string | undefined
    if (b.reply_to !== undefined) {
      const q = typeof b.reply_to === 'string' ? social.visibleMessage(c, b.reply_to, a!.id) : undefined
      if (!q || q.deleted_at) return err(res, 422, 'invalid', 'reply_to: a message of this chat')
      reply_to = q.id
    }
    let draft: Pick<ChatMessage, 'kind' | 'body' | 'media_id' | 'holo_id' | 'forwarded_from'>
    let attach: (() => void) | undefined
    // forwarding: a copy of a message you can see in another chat of yours. Text — with "forwarded from"; voice and video
    // notes — a copy of the file (each chat owns its media); a holo — only your own (the hologram is you)
    if (b.forward !== undefined) {
      const src = b.forward && typeof b.forward.conversation_id === 'string' ? social.conversation(b.forward.conversation_id) : undefined
      const m = src && social.member(src, a!.id) && typeof b.forward.message_id === 'string' ? social.visibleMessage(src, b.forward.message_id, a!.id) : undefined
      if (!m || m.deleted_at) return err(res, 404, 'not_found', 'message to forward not found')
      const from = m.author === a!.id ? undefined : (m.forwarded_from ?? nickOf(m.author) ?? undefined)
      if (m.kind === 'text') draft = { kind: 'text', body: m.body!, ...(from ? { forwarded_from: from } : {}) }
      else if (m.kind === 'voice' || m.kind === 'video_note') {
        const media = m.media_id ? social.media(m.media_id) : undefined
        if (!media) return err(res, 404, 'not_found', 'media is gone')
        const copy = social.copyMedia(media, a!.id)
        draft = { kind: m.kind, media_id: copy.id, ...(from ? { forwarded_from: from } : {}) }
        attach = () => social.attachMedia(copy, c.id)
      } else {
        const r = m.holo_id ? store.read(m.holo_id) : undefined
        if (!r || r.author_account !== a!.id) return err(res, 403, 'forward_holo', 'only your own holograms can be forwarded')
        if (r.lifetime === 'once' || r.deleted_at) return err(res, 409, 'used', 'a one-time hologram cannot be forwarded')
        draft = { kind: 'holo', holo_id: r.id }
        const chats = [...new Set([...(r.chats ?? []), c.id])]
        attach = () => store.update(r.id, { chats })
      }
    } else if (b.kind === 'text') {
      const body = typeof b.body === 'string' ? cleanText(b.body) : ''
      if (!body || body.length > LIMITS.text) return err(res, 422, 'invalid', `text: 1–${LIMITS.text} characters`)
      draft = { kind: 'text', body }
    } else if (b.kind === 'voice' || b.kind === 'video_note') {
      const m = typeof b.media_id === 'string' ? social.media(b.media_id) : undefined
      if (!m || m.owner !== a!.id || m.kind !== b.kind) return err(res, 422, 'invalid', 'media_id: your own uploaded media of this kind')
      if (m.conversation_id) return err(res, 409, 'used', 'media already sent')
      draft = { kind: b.kind, media_id: m.id }
      attach = () => social.attachMedia(m, c.id)
    } else if (b.kind === 'holo') {
      const r = typeof b.holo_id === 'string' ? store.read(b.holo_id) : undefined
      if (!r || r.author_account !== a!.id || r.published === false || r.deleted_at) return err(res, 422, 'invalid', 'holo_id: your own sent holo message')
      if (r.lifetime === 'once' && r.audience) return err(res, 409, 'used', 'one-time message already sent')
      draft = { kind: 'holo', holo_id: r.id }
      // one-time — for these recipients: each views once, never by link without an account
      const chats = [...new Set([...(r.chats ?? []), c.id])]
      attach = () => store.update(r.id, { chats, ...(r.lifetime === 'once' ? { audience: others, audience_chat: c.id } : {}) })
    } else return err(res, 422, 'invalid', 'kind: text | voice | video_note | holo')
    const lim = msgLimit.take(a!.id)
    if (!lim.ok) return void res.status(429).set('Retry-After', String(lim.retryAfterS)).json({ error: 'too many messages', code: 'rate_limited', retry_after_s: lim.retryAfterS })
    attach?.()
    const { message } = social.post(c, a!.id, { ...draft, ...(key ? { client_id: key } : {}), ...(reply_to ? { reply_to } : {}), ...(hidden_for ? { hidden_for } : {}) })
    events.emit(audienceOf(c, message), 'message.new', { conversation_id: c.id, message: messageView(message) })
    // a holo still processing is announced when it is ready (holoFinished) — otherwise the push opens "processing…"
    const holoPending = message.holo_id && store.read(message.holo_id)?.status !== 'ready'
    if (!holoPending) notify(others.filter((x) => !social.muted(c, x)), pushFor(c, a!, message.kind))
    res.status(201).json(messageView(message, a!.id))
  })

  app.delete('/api/v2/conversations/:id/messages/:mid', (req, res) => {
    const a = me(req, res)
    const c = a && convOf(req, res, a)
    if (!c) return
    const m = social.message(c, String(req.params.mid))
    if (!m || m.author !== a!.id) return err(res, 404, 'not_found', 'no message of yours with this id')
    social.remove(c, m)
    events.emit(audienceOf(c, m), 'message.deleted', { conversation_id: c.id, message_id: m.id })
    res.json({ ok: true })
  })

  // edit own text within 15 minutes ("edited" is shown); the others get the new text as an event
  app.patch('/api/v2/conversations/:id/messages/:mid', json, (req, res) => {
    const a = me(req, res)
    const c = a && convOf(req, res, a)
    if (!c) return
    const m = social.message(c, String(req.params.mid))
    if (!m || m.author !== a!.id || m.deleted_at) return err(res, 404, 'not_found', 'no message of yours with this id')
    if (m.kind !== 'text') return err(res, 422, 'invalid', 'only text can be edited')
    if (Date.now() - Date.parse(m.created_at) > EDIT_WINDOW_MS) return err(res, 409, 'too_late', 'a message can be edited for 15 minutes')
    const way = reach(c, a!.id)
    if (way === 'none') return err(res, 403, 'not_friends', 'you can only write to friends')
    const body = typeof req.body?.body === 'string' ? cleanText(req.body.body) : ''
    if (!body || body.length > LIMITS.text) return err(res, 422, 'invalid', `text: 1–${LIMITS.text} characters`)
    // blocked by the other side and they can see this (older) message: nothing must change on their side — the sender
    // gets their own view back, nothing is stored
    if (way === 'shadow' && visible(m, otherOf(c, a!.id)!)) return void res.json({ ...messageView(m, a!.id), body, edited_at: new Date().toISOString() })
    if (body !== m.body) {
      social.edit(c, m, body)
      events.emit(audienceOf(c, m), 'message.edited', { conversation_id: c.id, message: messageView(m) })
    }
    res.json(messageView(m, a!.id))
  })

  // reactions: one per person per message, from a fixed set; POST sets (replaces), DELETE removes
  const reactionRoute = (set: boolean) => (req: express.Request, res: express.Response) => {
    const a = me(req, res)
    const c = a && convOf(req, res, a)
    if (!c) return
    const m = social.visibleMessage(c, String(req.params.mid), a!.id)
    if (!m || m.deleted_at) return err(res, 404, 'not_found', 'message not found')
    const emoji = set ? req.body?.emoji : null
    if (set && !(REACTIONS as readonly string[]).includes(emoji)) return err(res, 422, 'invalid', `emoji: ${REACTIONS.join(' ')}`)
    const way = reach(c, a!.id)
    if (way === 'none') return err(res, 403, 'not_friends', 'you can only write to friends')
    // shadow and the other side can see the message: the sender sees their reaction, nothing is stored or sent
    if (way === 'shadow' && visible(m, otherOf(c, a!.id)!)) {
      const echo: ChatMessage = { ...m, reactions: Object.fromEntries(Object.entries(m.reactions ?? {}).map(([k, v]) => [k, v.filter((x) => x !== a!.id)])) }
      if (emoji) (echo.reactions![emoji] ??= []).push(a!.id)
      return void res.json({ reactions: reactionsView(echo) })
    }
    social.react(c, m, a!.id, emoji)
    const reactions = reactionsView(m)
    events.emit(audienceOf(c, m), 'message.reaction', { conversation_id: c.id, message_id: m.id, reactions })
    res.json({ reactions })
  }
  app.post('/api/v2/conversations/:id/messages/:mid/reactions', json, reactionRoute(true))
  app.delete('/api/v2/conversations/:id/messages/:mid/reactions', reactionRoute(false))

  // "opened": a recipient opened a holo (first time). The author's card shows "Opened 08:31" / "Opened by 2 of 3". One-time
  // holos are counted by the server's own view record — the receipt only wakes the author's screen
  app.post('/api/v2/conversations/:id/messages/:mid/opened', (req, res) => {
    const a = me(req, res)
    const c = a && convOf(req, res, a)
    if (!c) return
    const m = social.visibleMessage(c, String(req.params.mid), a!.id)
    if (!m || m.deleted_at || m.kind !== 'holo') return err(res, 404, 'not_found', 'hologram not found')
    if (m.author === a!.id || !mayReach(c, a!.id)) return void res.status(204).end() // own, or the author is out of reach — nothing to say
    const r = m.holo_id ? store.read(m.holo_id) : undefined
    const fresh = r && !(r.lifetime === 'once' && r.audience) ? social.markOpened(c, m, a!.id) : true
    if (fresh) events.emit([m.author], 'holo.opened', { conversation_id: c.id, message_id: m.id })
    res.status(204).end()
  })

  app.post('/api/v2/conversations/:id/read', json, (req, res) => {
    const a = me(req, res)
    const c = a && convOf(req, res, a)
    if (!c) return
    const m = typeof req.body?.message_id === 'string' ? social.visibleMessage(c, req.body.message_id, a!.id) : undefined
    if (!m) return err(res, 422, 'invalid', 'message_id: a message in this chat')
    social.markRead(c, a!.id, m.id)
    // own other devices always learn it; the other side — only if a may still reach them
    events.emit(mayReach(c, a!.id) ? memberIds(c) : [a!.id], 'read', { conversation_id: c.id, nick: a!.nick, message_id: social.member(c, a!.id)!.last_read })
    res.json({ ok: true, unread: social.unread(c, a!.id) })
  })

  // ---------------- media: voice and video note ----------------
  app.post('/api/v2/media', (req, res, next) => {
    const a = me(req, res)
    if (!a) return
    upload.single('file')(req, res, async (e: unknown) => {
      const file = req.file?.path
      const drop = () => { if (file) rmSync(file, { force: true }) }
      try {
        if (e) { drop(); return err(res, 413, 'too_large', `file larger than ${d.maxMediaMb} MB`) }
        const kind = req.body?.kind
        if (!file || (kind !== 'voice' && kind !== 'video_note')) { drop(); return err(res, 422, 'invalid', 'file + kind: voice | video_note') }
        // type by content, as for video circles (docs/09)
        const container = sniffContainer(file)
        if (!container) { drop(); return err(res, 415, 'unsupported', 'webm or mp4 required') }
        const input = untrustedInput(file, container)
        const opts = { signal: AbortSignal.timeout(10_000) }
        const info = await probeArgs(input, opts).catch(() => undefined)
        if (!info?.audio || (kind === 'video_note' && !info.video)) { drop(); return err(res, 415, 'not_media', kind === 'voice' ? 'no audio' : 'video and audio required') }
        const dur = await measureDuration(input, info, opts).catch(() => 0)
        const max = kind === 'voice' ? LIMITS.voiceS : LIMITS.noteS
        if (!(dur > 0.3) || dur > max + 0.5) { drop(); return err(res, 422, 'duration', `duration up to ${max} s`) }
        const m = social.addMedia({ owner: a.id, kind, container, duration_ms: Math.round(dur * 1000), size: statSync(file).size }, file)
        res.status(201).json({ media_id: m.id, kind: m.kind, duration_ms: m.duration_ms })
      } catch (x) { drop(); next(x) }
    })
  })

  // ---------------- holo poster in the chat: the sender's frame, only for the author and members of chats it was sent to ----------------
  // A one-time holo never gets a poster (no face may linger in a chat list): 404 code "once", the app draws a generic one.
  const posterJobs = new Map<string, Promise<string>>()
  const renderPoster = (r: MessageRecord): Promise<string> => {
    const out = join(store.bundleDir(r.id), 'poster-v1.jpg')
    if (existsSync(out)) return Promise.resolve(out)
    if (!posterJobs.has(r.id)) {
      const tmp = `${out}.${process.pid}.tmp.jpg`
      const atlas = join(store.bundleDir(r.id), 'atlas.mp4')
      const job = run('ffmpeg', [
        '-ss', '0.5', '-i', atlas, '-f', 'lavfi', '-i', `color=c=0x07090d:s=${TILE_WIDTH}x${TILE_HEIGHT}`,
        // COLOR tile through the ALPHA tile onto a dark stage: the person without the room behind them
        '-filter_complex', `[0:v]crop=${TILE_WIDTH}:${TILE_HEIGHT}:0:0[c];[0:v]crop=${TILE_WIDTH}:${TILE_HEIGHT}:${TILE_WIDTH}:0,format=gray[a];[c][a]alphamerge[ca];[1:v][ca]overlay=format=auto,scale=360:-2`,
        '-frames:v', '1', '-q:v', '4', tmp,
      ], { signal: AbortSignal.timeout(20_000) }).then(() => { renameSync(tmp, out); return out })
        .finally(() => { rmSync(tmp, { force: true }); posterJobs.delete(r.id) })
      posterJobs.set(r.id, job)
    }
    return posterJobs.get(r.id)!
  }
  app.get('/api/v2/holo/:id/poster.jpg', async (req, res, next) => {
    try {
      const a = me(req, res)
      if (!a) return
      const r = store.read(String(req.params.id))
      const member = r && (r.author_account === a.id || (r.chats ?? []).some((cid) => { const c = social.conversation(cid); return !!c && !!social.member(c, a.id) }))
      if (!r || !member) return err(res, 404, 'not_found', 'not found')
      if (r.lifetime === 'once') return err(res, 404, 'once', 'a one-time hologram has no poster')
      if (r.status !== 'ready' || r.deleted_at || !store.hasBundle(r.id)) return err(res, 409, 'not_ready', 'not ready')
      const file = await renderPoster(r)
      res.sendFile(resolve(file), { dotfiles: 'allow', headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=3600' } })
    } catch (e) { next(e) }
  })

  app.get('/api/v2/media/:id', (req, res) => {
    const a = me(req, res)
    if (!a) return
    const m = social.media(String(req.params.id))
    const c = m?.conversation_id ? social.conversation(m.conversation_id) : undefined
    const allowed = m && (m.owner === a.id || (c && social.member(c, a.id)))
    if (!allowed) return err(res, 404, 'not_found', 'not found')
    const type = `${m.kind === 'voice' ? 'audio' : 'video'}/${m.container}`
    res.sendFile(resolve(social.mediaPath(m.id)), { dotfiles: 'allow', headers: { 'Content-Type': type, 'Cache-Control': 'private, max-age=86400' } })
  })

  // ---------------- events ----------------
  app.get('/api/v2/events', async (req, res) => {
    const a = me(req, res)
    if (!a) return
    events.touch(a.id)
    const after = typeof req.query.after === 'string' ? req.query.after : undefined
    if (!after) return void res.json({ cursor: events.cursor(), events: [], reset: false })
    let r = events.since(a.id, after)
    if (!r.reset && !r.events.length) {
      const wait = Math.min(25, Math.max(0, Number(req.query.wait ?? 25))) * 1000
      const gone = new AbortController()
      res.on('close', () => gone.abort())
      await events.wait(a.id, wait, gone.signal)
      if (gone.signal.aborted) return
      r = events.since(a.id, after)
    }
    const last = r.events[r.events.length - 1]
    res.set('Cache-Control', 'no-store').json({ cursor: r.reset ? events.cursor() : last ? events.cursor(last.seq) : after, events: r.events, reset: r.reset })
  })


  // ---------------- devices for pushes ----------------
  app.post('/api/v2/devices', json, (req, res) => {
    const a = me(req, res)
    if (!a) return
    const { platform, push_token, lang } = req.body ?? {}
    if ((platform !== 'ios' && platform !== 'android') || typeof push_token !== 'string' || !PUSH_TOKEN_RE.test(push_token)) {
      return err(res, 422, 'invalid', 'platform: ios | android, push_token')
    }
    d.devices.add(a.id, push_token, platform, lang)
    res.status(201).json({ ok: true })
  })
  // sign-out on the phone: forget its token
  app.delete('/api/v2/devices', json, (req, res) => {
    const a = me(req, res)
    if (!a) return
    if (typeof req.body?.push_token === 'string') d.devices.remove(a.id, req.body.push_token)
    res.status(204).end()
  })

  // ---------------- mute: no pushes from this chat (for a while or for good) ----------------
  const MUTE_FOR: Record<string, number> = { '1h': 3600_000, '8h': 8 * 3600_000, '1w': 7 * 86400_000 }
  app.put('/api/v2/conversations/:id/mute', json, (req, res) => {
    const a = me(req, res)
    const c = a && convOf(req, res, a)
    if (!c) return
    const f = req.body?.for
    if (f !== 'off' && f !== 'forever' && !(typeof f === 'string' && Object.hasOwn(MUTE_FOR, f))) return err(res, 422, 'invalid', 'for: 1h | 8h | 1w | forever | off')
    const until = f === 'off' ? undefined : f === 'forever' ? '9999-12-31T00:00:00.000Z' : new Date(Date.now() + MUTE_FOR[f]).toISOString()
    social.setMute(c, a!.id, until)
    events.emit([a!.id], 'conversation.updated', { conversation_id: c.id }) // own other devices
    res.json({ muted_until: until ?? null })
  })

  // ---------------- typing ----------------
  const typingAt = new Map<string, number>()
  app.post('/api/v2/conversations/:id/typing', (req, res) => {
    const a = me(req, res)
    const c = a && convOf(req, res, a)
    if (!c) return
    const way = reach(c, a!.id)
    if (way === 'none') return err(res, 403, 'not_friends', 'you can only write to friends')
    if (way === 'shadow') return void res.status(204).end() // blocked by the other side: accepted, never delivered
    // at most once per 2 s per person and chat: the app may call it on every key press
    const key = `${a!.id}|${c.id}`, now = Date.now()
    if (now - (typingAt.get(key) ?? 0) >= 2000) {
      typingAt.set(key, now)
      if (typingAt.size > 10_000) typingAt.clear()
      events.emit(memberIds(c).filter((x) => x !== a!.id), 'typing', { conversation_id: c.id, nick: a!.nick })
    }
    res.status(204).end()
  })

  // ---------------- account: moving to a new phone, deletion ----------------
  const claimLimit = new RateLimiter({ hour: 10, day: 30 })
  // old phone: a one-time code for 10 minutes (shown on screen / read out)
  app.post('/api/v2/me/transfer', (req, res) => {
    const a = me(req, res)
    if (a) res.json({ code: accounts.startTransfer(a.id), expires_in_s: 600 })
  })
  // new phone: code → new token; the old phone is signed out
  app.post('/api/v2/accounts/claim', json, (req, res) => {
    const ip = clientAddress(req.socket.remoteAddress, req.get('x-forwarded-for'))
    if (d.limitLan || !isPrivateAddress(ip)) {
      const r = claimLimit.take(limitKey(ip))
      if (!r.ok) return void res.status(429).set('Retry-After', String(r.retryAfterS)).json({ error: 'too many attempts', code: 'rate_limited', retry_after_s: r.retryAfterS })
    }
    const got = accounts.claimTransfer(String(req.body?.code ?? ''))
    if (got) d.devices.removeAll(got.account.id) // the old phone signed out — no more pushes to it
    if (!got) return err(res, 404, 'not_found', 'code did not match or has expired')
    res.json({ account_id: got.account.id, token: got.token, nick: got.account.nick ?? null, referral_code: got.account.referral_code })
  })
  // account deletion (App Store 5.1.1(v)): links, messages for everyone, media, holos, entitlements; the nick is freed
  app.delete('/api/v2/me', json, (req, res) => {
    const a = me(req, res)
    if (!a) return
    if (req.body?.confirm !== true) return err(res, 422, 'confirm', '{"confirm": true} required')
    const convs = social.removeAccount(a.id)
    d.devices.removeAll(a.id)
    d.onDeleteAccount(a.id)
    accounts.remove(a.id)
    for (const c of convs) events.emit(memberIds(c), 'conversation.updated', { conversation_id: c.id })
    res.status(204).end()
  })

  // ---------------- reports ----------------
  const reportLimit = new RateLimiter({ hour: 10, day: 30 })
  app.post('/api/v2/reports', json, (req, res) => {
    const a = me(req, res)
    if (!a) return
    const b = req.body ?? {}
    const reason = b.reason as ReportReason
    if (!REPORT_REASONS.includes(reason)) return err(res, 422, 'invalid', `reason: ${REPORT_REASONS.join(' | ')}`)
    const comment = typeof b.comment === 'string' ? cleanText(b.comment).slice(0, 500) : undefined
    let target: string | undefined
    let message: ChatMessage | undefined
    let conversation_id: string | undefined
    if (typeof b.message_id === 'string') {
      // a message report only from your own chat: other feeds are invisible, so there is nothing to report
      const c = typeof b.conversation_id === 'string' ? social.conversation(b.conversation_id) : undefined
      message = c && social.member(c, a.id) ? social.visibleMessage(c, b.message_id, a.id) : undefined
      if (!message) return err(res, 404, 'not_found', 'message not found')
      target = message.author
      conversation_id = c!.id
    } else if (typeof b.nick === 'string') {
      target = accounts.byNick(b.nick)?.id
      if (!target) return err(res, 404, 'not_found', 'not found')
    } else return err(res, 422, 'invalid', 'nick or conversation_id + message_id')
    if (target === a.id) return err(res, 422, 'self', 'cannot report yourself')
    if (!reportLimit.take(a.id).ok) return err(res, 429, 'rate_limited', 'too many reports')
    const r = social.addReport({
      reporter: a.id, target: target!, reason, ...(comment ? { comment } : {}), ...(conversation_id ? { conversation_id } : {}),
      ...(message ? { message: { id: message.id, kind: message.kind, body: message.body, media_id: message.media_id, holo_id: message.holo_id, created_at: message.created_at } } : {}),
    })
    res.status(201).json({ id: r.id, status: r.status })
  })

  const admin = (req: express.Request, res: express.Response) => {
    const t = bearer(req) ?? ''
    const ok = d.adminToken.length >= 16 && t.length === d.adminToken.length && timingSafeEqual(Buffer.from(t), Buffer.from(d.adminToken))
    if (!ok) err(res, 401, 'unauthorized', 'admin token required')
    return ok
  }
  app.get('/api/v2/admin/reports', (req, res) => {
    if (!admin(req, res)) return
    const status = typeof req.query.status === 'string' ? req.query.status : 'open'
    res.json({ reports: social.reports().filter((r) => status === 'all' || r.status === status).map((r) => ({ ...r, reporter_nick: nickOf(r.reporter), target_nick: nickOf(r.target) })) })
  })
  // decision: dismiss — keep; remove — delete the message for everyone; ban — delete and ban the account
  app.post('/api/v2/admin/reports/:id', json, (req, res) => {
    if (!admin(req, res)) return
    const action = req.body?.action
    if (!['dismiss', 'remove', 'ban'].includes(action)) return err(res, 422, 'invalid', 'action: dismiss | remove | ban')
    const r = social.reports().find((x) => x.id === String(req.params.id))
    if (!r) return err(res, 404, 'not_found', 'no such report')
    if (action !== 'dismiss' && r.message && r.conversation_id) {
      const c = social.conversation(r.conversation_id)
      const m = c && social.message(c, r.message.id)
      if (c && m) { social.remove(c, m); events.emit(memberIds(c), 'message.deleted', { conversation_id: c.id, message_id: m.id }) }
    }
    if (action === 'ban') accounts.ban(r.target)
    res.json(social.resolveReport(r.id, action === 'dismiss' ? 'dismissed' : action === 'remove' ? 'removed' : 'banned'))
  })

  // ---------------- holo ready: an event for members of the chats it was sent to ----------------
  return {
    holoFinished(id: string, status: 'ready' | 'failed') {
      const r = store.read(id)
      for (const cid of r?.chats ?? []) {
        const c = social.conversation(cid)
        if (!c) continue
        // only those who see a message with this holo (one hidden by a block must not announce itself)
        const msgs = social.messages(c.id).filter((m) => m.holo_id === id && !m.deleted_at)
        const who = memberIds(c).filter((x) => msgs.some((m) => visible(m, x)))
        events.emit(who, status === 'ready' ? 'holo.ready' : 'holo.failed', { conversation_id: c.id, holo_id: id })
        const author = r?.author_account ? accounts.read(r.author_account) : undefined
        if (status === 'ready' && author) notify(who.filter((x) => x !== author.id && !social.muted(c, x)), pushFor(c, author, 'holo'))
      }
    },
  }
}
