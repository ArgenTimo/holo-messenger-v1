// API общения (docs/mobile/04, «v2 — общение»): друзья по нику, беседы (личные и группы), сообщения
// (текст, голос, видеокружок, голо), прочитано, события долгим опросом. Всё — от аккаунта (Bearer).
// Правила: писать можно только участникам беседы; в личной — только другу; заблокированный не пишет и не находит.
import express from 'express'
import multer from 'multer'
import { mkdirSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Accounts, Account } from './accounts'
import type { Store, MessageRecord } from './store'
import { Social, LIMITS, type ChatMessage, type Conversation } from './social'
import type { EventBus } from './events'
import { bearer } from './api-v2'
import { RateLimiter } from './limits'
import { sniffContainer, untrustedInput } from '../worker/sniff'
import { probeArgs, measureDuration } from '../worker/ffmpeg'

export interface SocialDeps {
  accounts: Accounts
  social: Social
  events: EventBus
  store: Store
  publicUrl: (token: string) => string
  maxMediaMb: number
  /** сообщений в чаты с аккаунта: в час / в сутки */
  messagesLimit?: { hour: number; day: number }
}

/** Управляющие символы — прочь (кроме перевода строки и табуляции), края — без пробелов */
const cleanText = (s: string) => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/g, '').trim()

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
    if (!a) err(res, 401, 'unauthorized', 'нужен токен аккаунта')
    return a
  }
  /** Общение — по нику: без ника тебя не видно в друзьях и группах */
  const meWithNick = (req: express.Request, res: express.Response): Account | undefined => {
    const a = me(req, res)
    if (a && !a.nick) { err(res, 409, 'no_nick', 'сначала выберите ник'); return undefined }
    return a
  }
  const nickOf = (id: string) => accounts.read(id)?.nick ?? null
  /** Человек по нику — если он есть и не скрыт блокировкой */
  const target = (viewer: Account, nick: unknown): Account | undefined => {
    const t = typeof nick === 'string' ? accounts.byNick(nick.trim()) : undefined
    return t?.nick && !social.blockedBetween(viewer.id, t.id) ? t : undefined
  }

  // ---------------- представления ----------------
  const holoView = (id: string, viewer?: string) => {
    const r: MessageRecord | undefined = store.read(id)
    if (!r) return { id, status: 'expired' }
    // одноразовое в беседе по ссылке не открыть — ссылку не раздаём; токен нужен приложению, чтобы открыть просмотр
    const link = r.lifetime === 'once' && r.audience ? {} : { url: d.publicUrl(r.token) }
    return {
      id, token: r.token, ...link, status: r.deleted_at ? 'expired' : r.status, progress: r.progress,
      lifetime: r.lifetime, once: r.lifetime === 'once', mode: r.mode, effect: r.effect.id,
      ...(viewer && r.viewers?.[viewer] ? { viewed_at: r.viewers[viewer] } : {}),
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
      ...(m.holo_id ? { holo: holoView(m.holo_id, viewer) } : {}),
    }
  }
  const convView = (c: Conversation, viewer: string) => {
    const list = social.messages(c.id)
    const last = list[list.length - 1]
    return {
      id: c.id, kind: c.kind, created_at: c.created_at,
      ...(c.kind === 'group' ? { title: c.title } : { peer: nickOf(c.members.find((m) => m.account !== viewer)?.account ?? viewer) }),
      members: c.members.map((m) => ({ nick: nickOf(m.account), role: m.role })),
      last_message: last ? messageView(last, viewer) : null,
      unread: social.unread(c, viewer),
      last_read: social.member(c, viewer)?.last_read ?? null,
    }
  }
  const memberIds = (c: Conversation) => c.members.map((m) => m.account)
  const convOf = (req: express.Request, res: express.Response, a: Account): Conversation | undefined => {
    const c = social.conversation(String(req.params.id))
    if (!c || !social.member(c, a.id)) { err(res, 404, 'not_found', 'беседа не найдена'); return undefined }
    return c
  }

  // ---------------- друзья ----------------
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
    const t = target(a, req.body?.nick)
    if (!t) return err(res, 404, 'not_found', 'не найдено')
    if (t.id === a.id) return err(res, 422, 'self', 'это вы')
    if (social.edge(a.id, t.id)?.state === undefined && !friendLimit.take(a.id).ok) return err(res, 429, 'rate_limited', 'слишком много заявок')
    const r = social.request(a.id, t.id)
    if (r === 'blocked') return err(res, 404, 'not_found', 'не найдено')
    if (r === 'friends') events.emit([a.id, t.id], 'friend.accepted', { nicks: [a.nick, t.nick] })
    else events.emit([t.id], 'friend.request', { nick: a.nick })
    res.status(r === 'friends' ? 200 : 201).json({ nick: t.nick, state: r === 'self' ? 'friends' : r })
  })

  app.post('/api/v2/friends/:nick/accept', (req, res) => {
    const a = meWithNick(req, res)
    if (!a) return
    const t = target(a, req.params.nick)
    if (!t || !social.accept(a.id, t.id)) return err(res, 404, 'not_found', 'заявки нет')
    events.emit([a.id, t.id], 'friend.accepted', { nicks: [a.nick, t.nick] })
    res.json({ nick: t.nick, state: 'friends' })
  })

  // отклонить заявку, отменить свою, удалить из друзей — одно действие «убрать связь»
  const unfriend = (req: express.Request, res: express.Response) => {
    const a = me(req, res)
    if (!a) return
    const t = typeof req.params.nick === 'string' ? accounts.byNick(req.params.nick) : undefined
    if (!t || !social.unfriend(a.id, t.id)) return err(res, 404, 'not_found', 'связи нет')
    events.emit([a.id, t.id], 'friend.removed', { nicks: [a.nick, t.nick] })
    res.json({ ok: true })
  }
  app.post('/api/v2/friends/:nick/decline', unfriend)
  app.delete('/api/v2/friends/:nick', unfriend)

  app.post('/api/v2/friends/:nick/block', (req, res) => {
    const a = me(req, res)
    if (!a) return
    const t = accounts.byNick(String(req.params.nick))
    if (!t || t.id === a.id) return err(res, 404, 'not_found', 'не найдено')
    social.block(a.id, t.id)
    events.emit([a.id], 'friend.removed', { nicks: [a.nick, t.nick] }) // заблокированному — ничего: он не должен узнать
    res.json({ ok: true })
  })
  app.delete('/api/v2/friends/:nick/block', (req, res) => {
    const a = me(req, res)
    if (!a) return
    const t = accounts.byNick(String(req.params.nick))
    if (t) social.unblock(a.id, t.id)
    res.json({ ok: true })
  })

  // ---------------- беседы ----------------
  app.post('/api/v2/conversations', json, (req, res) => {
    const a = meWithNick(req, res)
    if (!a) return
    const b = req.body ?? {}
    if (b.kind === 'direct') {
      const t = target(a, b.nick)
      if (!t || t.id === a.id) return err(res, 404, 'not_found', 'не найдено')
      if (!social.areFriends(a.id, t.id)) return err(res, 403, 'not_friends', 'писать можно только друзьям')
      return void res.json(convView(social.directWith(a.id, t.id), a.id))
    }
    if (b.kind === 'group') {
      const title = typeof b.title === 'string' ? cleanText(b.title) : ''
      if (!title || title.length > LIMITS.title) return err(res, 422, 'invalid', `название: 1–${LIMITS.title} символов`)
      const nicks = Array.isArray(b.nicks) ? b.nicks : []
      if (nicks.length + 1 > LIMITS.groupMembers) return err(res, 422, 'too_many', `в группе не больше ${LIMITS.groupMembers}`)
      const others: string[] = []
      for (const n of nicks) {
        const t = target(a, n)
        if (!t || !social.areFriends(a.id, t.id)) return err(res, 403, 'not_friends', `в группу — только друзей: ${String(n).slice(0, 20)}`)
        others.push(t.id)
      }
      const c = social.createGroup(a.id, title, others)
      events.emit(memberIds(c), 'conversation.updated', { conversation_id: c.id })
      return void res.status(201).json(convView(c, a.id))
    }
    err(res, 422, 'invalid', 'kind: direct | group')
  })

  app.get('/api/v2/conversations', (req, res) => {
    const a = me(req, res)
    if (!a) return
    const list = social.conversationsOf(a.id)
      .sort((x, y) => (y.last_message_at ?? y.created_at).localeCompare(x.last_message_at ?? x.created_at))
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
    if (c.kind !== 'group' || social.member(c, a!.id)!.role === 'member') return err(res, 403, 'forbidden', 'менять может владелец группы')
    const title = typeof req.body?.title === 'string' ? cleanText(req.body.title) : ''
    if (!title || title.length > LIMITS.title) return err(res, 422, 'invalid', `название: 1–${LIMITS.title} символов`)
    social.rename(c, title)
    events.emit(memberIds(c), 'conversation.updated', { conversation_id: c.id })
    res.json(convView(c, a!.id))
  })

  // добавить в группу: любой участник — своего друга
  app.post('/api/v2/conversations/:id/members', json, (req, res) => {
    const a = me(req, res)
    const c = a && convOf(req, res, a)
    if (!c) return
    if (c.kind !== 'group') return err(res, 403, 'forbidden', 'в личную беседу не добавить')
    const t = target(a!, req.body?.nick)
    if (!t || !social.areFriends(a!.id, t.id)) return err(res, 403, 'not_friends', 'добавить можно только друга')
    if (c.members.length >= LIMITS.groupMembers && !social.member(c, t.id)) return err(res, 422, 'too_many', `в группе не больше ${LIMITS.groupMembers}`)
    social.addMember(c, t.id)
    events.emit(memberIds(c), 'conversation.updated', { conversation_id: c.id })
    res.json(convView(c, a!.id))
  })

  // убрать из группы: себя — любой (выйти), другого — владелец или админ
  app.delete('/api/v2/conversations/:id/members/:nick', (req, res) => {
    const a = me(req, res)
    const c = a && convOf(req, res, a)
    if (!c) return
    if (c.kind !== 'group') return err(res, 403, 'forbidden', 'из личной беседы не выйти')
    const t = accounts.byNick(String(req.params.nick))
    if (!t || !social.member(c, t.id)) return err(res, 404, 'not_found', 'не участник')
    if (t.id !== a!.id && social.member(c, a!.id)!.role === 'member') return err(res, 403, 'forbidden', 'убирать может владелец группы')
    const before = memberIds(c)
    social.removeMember(c, t.id)
    events.emit(before, 'conversation.updated', { conversation_id: c.id })
    res.json({ ok: true })
  })

  // ---------------- сообщения ----------------
  app.get('/api/v2/conversations/:id/messages', (req, res) => {
    const a = me(req, res)
    const c = a && convOf(req, res, a)
    if (!c) return
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50))
    const before = typeof req.query.before === 'string' ? req.query.before : undefined
    res.json({ messages: social.page(c.id, before, limit).map((m) => messageView(m, a!.id)) })
  })

  app.post('/api/v2/conversations/:id/messages', json, (req, res) => {
    const a = me(req, res)
    const c = a && convOf(req, res, a)
    if (!c) return
    const others = c.members.filter((m) => m.account !== a!.id).map((m) => m.account)
    if (c.kind === 'direct' && (!others.length || !social.areFriends(a!.id, others[0]))) return err(res, 403, 'not_friends', 'писать можно только друзьям')
    const key = req.get('idempotency-key')
    if (key !== undefined && !/^[\w.-]{1,64}$/.test(key)) return err(res, 422, 'invalid', 'Idempotency-Key: до 64 символов [A-Za-z0-9_.-]')
    if (key) {
      const same = social.messages(c.id).find((m) => m.author === a!.id && m.client_id === key)
      if (same) return void res.json(messageView(same, a!.id)) // повтор — то же сообщение, без лимита
    }
    const b = req.body ?? {}
    let draft: Pick<ChatMessage, 'kind' | 'body' | 'media_id' | 'holo_id'>
    let attach: (() => void) | undefined
    if (b.kind === 'text') {
      const body = typeof b.body === 'string' ? cleanText(b.body) : ''
      if (!body || body.length > LIMITS.text) return err(res, 422, 'invalid', `текст: 1–${LIMITS.text} символов`)
      draft = { kind: 'text', body }
    } else if (b.kind === 'voice' || b.kind === 'video_note') {
      const m = typeof b.media_id === 'string' ? social.media(b.media_id) : undefined
      if (!m || m.owner !== a!.id || m.kind !== b.kind) return err(res, 422, 'invalid', 'media_id: своё загруженное медиа этого вида')
      if (m.conversation_id) return err(res, 409, 'used', 'медиа уже отправлено')
      draft = { kind: b.kind, media_id: m.id }
      attach = () => social.attachMedia(m, c.id)
    } else if (b.kind === 'holo') {
      const r = typeof b.holo_id === 'string' ? store.read(b.holo_id) : undefined
      if (!r || r.author_account !== a!.id || r.published === false || r.deleted_at) return err(res, 422, 'invalid', 'holo_id: своё отправленное голо-сообщение')
      if (r.lifetime === 'once' && r.audience) return err(res, 409, 'used', 'одноразовое уже отправлено')
      draft = { kind: 'holo', holo_id: r.id }
      // одноразовое — для этих получателей: каждый смотрит один раз, по ссылке без аккаунта — нельзя
      if (r.lifetime === 'once') attach = () => store.update(r.id, { audience: others, audience_chat: c.id })
    } else return err(res, 422, 'invalid', 'kind: text | voice | video_note | holo')
    const lim = msgLimit.take(a!.id)
    if (!lim.ok) return void res.status(429).set('Retry-After', String(lim.retryAfterS)).json({ error: 'слишком много сообщений', code: 'rate_limited', retry_after_s: lim.retryAfterS })
    attach?.()
    const { message } = social.post(c, a!.id, { ...draft, ...(key ? { client_id: key } : {}) })
    events.emit(memberIds(c), 'message.new', { conversation_id: c.id, message: messageView(message) })
    res.status(201).json(messageView(message, a!.id))
  })

  app.delete('/api/v2/conversations/:id/messages/:mid', (req, res) => {
    const a = me(req, res)
    const c = a && convOf(req, res, a)
    if (!c) return
    const m = social.message(c, String(req.params.mid))
    if (!m || m.author !== a!.id) return err(res, 404, 'not_found', 'своего сообщения с таким id нет')
    social.remove(c, m)
    events.emit(memberIds(c), 'message.deleted', { conversation_id: c.id, message_id: m.id })
    res.json({ ok: true })
  })

  app.post('/api/v2/conversations/:id/read', json, (req, res) => {
    const a = me(req, res)
    const c = a && convOf(req, res, a)
    if (!c) return
    const m = typeof req.body?.message_id === 'string' ? social.message(c, req.body.message_id) : undefined
    if (!m) return err(res, 422, 'invalid', 'message_id: сообщение этой беседы')
    social.markRead(c, a!.id, m.id)
    events.emit(memberIds(c), 'read', { conversation_id: c.id, nick: a!.nick, message_id: social.member(c, a!.id)!.last_read })
    res.json({ ok: true, unread: social.unread(c, a!.id) })
  })

  // ---------------- медиа: голос и видеокружок ----------------
  app.post('/api/v2/media', (req, res, next) => {
    const a = me(req, res)
    if (!a) return
    upload.single('file')(req, res, async (e: unknown) => {
      const file = req.file?.path
      const drop = () => { if (file) rmSync(file, { force: true }) }
      try {
        if (e) { drop(); return err(res, 413, 'too_large', `файл больше ${d.maxMediaMb} МБ`) }
        const kind = req.body?.kind
        if (!file || (kind !== 'voice' && kind !== 'video_note')) { drop(); return err(res, 422, 'invalid', 'file + kind: voice | video_note') }
        // тип — по содержимому, как у кружков (docs/09)
        const container = sniffContainer(file)
        if (!container) { drop(); return err(res, 415, 'unsupported', 'нужен webm или mp4') }
        const input = untrustedInput(file, container)
        const opts = { signal: AbortSignal.timeout(10_000) }
        const info = await probeArgs(input, opts).catch(() => undefined)
        if (!info?.audio || (kind === 'video_note' && !info.video)) { drop(); return err(res, 415, 'not_media', kind === 'voice' ? 'нет звука' : 'нужны видео и звук') }
        const dur = await measureDuration(input, info, opts).catch(() => 0)
        const max = kind === 'voice' ? LIMITS.voiceS : LIMITS.noteS
        if (!(dur > 0.3) || dur > max + 0.5) { drop(); return err(res, 422, 'duration', `длительность до ${max} с`) }
        const m = social.addMedia({ owner: a.id, kind, container, duration_ms: Math.round(dur * 1000), size: statSync(file).size }, file)
        res.status(201).json({ media_id: m.id, kind: m.kind, duration_ms: m.duration_ms })
      } catch (x) { drop(); next(x) }
    })
  })

  app.get('/api/v2/media/:id', (req, res) => {
    const a = me(req, res)
    if (!a) return
    const m = social.media(String(req.params.id))
    const c = m?.conversation_id ? social.conversation(m.conversation_id) : undefined
    const allowed = m && (m.owner === a.id || (c && social.member(c, a.id)))
    if (!allowed) return err(res, 404, 'not_found', 'не найдено')
    const type = `${m.kind === 'voice' ? 'audio' : 'video'}/${m.container}`
    res.sendFile(resolve(social.mediaPath(m.id)), { dotfiles: 'allow', headers: { 'Content-Type': type, 'Cache-Control': 'private, max-age=86400' } })
  })

  // ---------------- события ----------------
  app.get('/api/v2/events', async (req, res) => {
    const a = me(req, res)
    if (!a) return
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

}
