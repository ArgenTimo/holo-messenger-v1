import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import de from '../src/client/i18n/locales/de.json'
import { startServer, waitStatus, type RunningServer } from './helpers/server'
import { api, upload, account } from './helpers/api'
import { PRESETS } from '../src/shared/effects'
import { expiresAt, LIFE } from '../src/server/lifecycle'
import type { MessageRecord } from '../src/server/store'

// Social (docs/mobile/04): friends by nick, chats, messages, one-time "per recipient", events.
// One server for the whole file: each test uses its own accounts.
const ADMIN = 'admin-token-for-tests-1234567'

describe('social', () => {
  let s: RunningServer
  let n = 0
  const nick = (p: string) => `${p}_${Date.now().toString(36).slice(-5)}${n++}`
  beforeAll(async () => { s = await startServer({ HOLO_ADMIN_TOKEN: ADMIN, HOLO_PUSH: 'log' }) }, 60000)
  afterAll(async () => { await s?.stop() })

  const friends = async (a: string, b: string, nb: string, na: string) => {
    expect((await api(s.base, 'POST', '/api/v2/friends', { nick: nb }, a)).json.state).toBe('outgoing')
    expect((await api(s.base, 'POST', `/api/v2/friends/${na}/accept`, undefined, b)).status).toBe(200)
  }
  const holo = async (token: string, lifetime = 'days_7') => {
    const r = await upload(`${s.base}/api/v1/messages`, { mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime },
      { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') }, token)
    expect(r.status).toBe(202)
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready')
    return r.json as { id: string; token: string }
  }

  it('friends: request → incoming for the other → accept; direct messages only to a friend', async () => {
    const [na, nb] = [nick('ann'), nick('bob')]
    const [a, b] = [await account(s.base, na), await account(s.base, nb)]
    expect((await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)).json.code, 'not friends').toBe('not_friends')
    expect((await api(s.base, 'POST', '/api/v2/friends', { nick: nb }, a)).status).toBe(201)
    expect((await api(s.base, 'GET', '/api/v2/friends', undefined, b)).json.incoming.map((x: any) => x.nick)).toEqual([na])
    expect((await api(s.base, 'POST', `/api/v2/friends/${na}/accept`, undefined, b)).json.state).toBe('friends')
    expect((await api(s.base, 'GET', '/api/v2/friends', undefined, a)).json.friends.map((x: any) => x.nick)).toEqual([nb])
    const c1 = await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)
    const c2 = await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: na }, b)
    expect(c1.status).toBe(200)
    expect(c2.json.id, 'one direct chat per pair').toBe(c1.json.id)
    expect(c2.json.peer).toBe(na)
    // a mutual request = friends right away
    const [nc, nd] = [nick('cat'), nick('dan')]
    const [c, d] = [await account(s.base, nc), await account(s.base, nd)]
    await api(s.base, 'POST', '/api/v2/friends', { nick: nd }, c)
    expect((await api(s.base, 'POST', '/api/v2/friends', { nick: nc }, d)).json.state).toBe('friends')
    // cannot add friends without a nick
    const anon = (await api(s.base, 'POST', '/api/v2/accounts', {})).json.token
    expect((await api(s.base, 'POST', '/api/v2/friends', { nick: na }, anon)).json.code).toBe('no_nick')
  })

  it('messages: text, Idempotency-Key repeat, feed, unread, read, delete; invisible to outsiders', async () => {
    const [na, nb] = [nick('ann'), nick('bob')]
    const [a, b] = [await account(s.base, na), await account(s.base, nb)]
    await friends(a, b, nb, na)
    const cid = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)).json.id
    const m1 = await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: '  he\u200bl\u200elo\u202e\ufeff ' }, a, { 'idempotency-key': 'k1' })
    expect(m1.status).toBe(201)
    expect(m1.json.body, 'control, zero-width and direction characters and surrounding spaces removed').toBe('hello')
    const again = await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'hello' }, a, { 'idempotency-key': 'k1' })
    expect(again.json.id, 'a repeat returns the same message').toBe(m1.json.id)
    const m2 = await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'how are you?' }, b)
    expect(m2.json.id > m1.json.id, 'ids increase').toBe(true)
    expect((await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: '' }, a)).status).toBe(422)
    expect((await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'x'.repeat(4001) }, a)).status).toBe(422)

    const list = await api(s.base, 'GET', `/api/v2/conversations/${cid}/messages`, undefined, a)
    expect(list.json.messages.map((m: any) => [m.author, m.body])).toEqual([[na, 'hello'], [nb, 'how are you?']])
    expect((await api(s.base, 'GET', `/api/v2/conversations/${cid}/messages?before=${m2.json.id}`, undefined, a)).json.messages).toHaveLength(1)
    let convs = (await api(s.base, 'GET', '/api/v2/conversations', undefined, a)).json.conversations
    expect(convs[0].unread).toBe(1)
    expect(convs[0].last_message.body).toBe('how are you?')
    expect((await api(s.base, 'POST', `/api/v2/conversations/${cid}/read`, { message_id: m2.json.id }, a)).json.unread).toBe(0)

    expect((await api(s.base, 'DELETE', `/api/v2/conversations/${cid}/messages/${m2.json.id}`, undefined, a)).status, 'cannot delete another person\u2019s message').toBe(404)
    expect((await api(s.base, 'DELETE', `/api/v2/conversations/${cid}/messages/${m1.json.id}`, undefined, a)).status).toBe(200)
    const after = (await api(s.base, 'GET', `/api/v2/conversations/${cid}/messages`, undefined, b)).json.messages
    expect(after[0]).toMatchObject({ id: m1.json.id, deleted: true })
    expect(after[0].body).toBeUndefined()

    const stranger = await account(s.base, nick('eve'))
    expect((await api(s.base, 'GET', `/api/v2/conversations/${cid}/messages`, undefined, stranger)).status).toBe(404)
    expect((await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'x' }, stranger)).status).toBe(404)
  })

  it('blocking (WhatsApp policy): the blocked person notices nothing — still a friend, sending "works" — but nothing reaches the one who blocked', async () => {
    const [na, nb] = [nick('ann'), nick('bob')]
    const [a, b] = [await account(s.base, na), await account(s.base, nb)]
    await friends(a, b, nb, na)
    const cid = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)).json.id
    const before = (await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'before the block' }, a)).json
    await api(s.base, 'POST', `/api/v2/conversations/${cid}/read`, { message_id: before.id }, b)
    expect((await api(s.base, 'POST', `/api/v2/friends/${nb}/block`, undefined, a)).status).toBe(200)
    expect((await api(s.base, 'GET', '/api/v2/friends', undefined, a)).json.blocked.map((x: any) => x.nick)).toEqual([nb])
    // the blocker: honest — cannot write until unblocking
    expect((await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'x' }, a)).json.code).toBe('not_friends')
    // the blocked person: the nick is not found by search, but the friend list and the chat look as before
    expect((await api(s.base, 'GET', `/api/v2/users/${na}`, undefined, b)).status).toBe(404)
    expect((await api(s.base, 'GET', `/api/v2/users/${na}`)).status, 'visible to everyone else').toBe(200)
    expect((await api(s.base, 'GET', '/api/v2/friends', undefined, b)).json.friends.map((x: any) => x.nick)).toEqual([na])
    expect((await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: na }, b)).json.id, 'the chat still opens').toBe(cid)
    const ca = (await api(s.base, 'GET', '/api/v2/events', undefined, a)).json.cursor
    const sent = await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'hey, are you there?' }, b)
    expect(sent.status, 'accepted as usual').toBe(201)
    expect((await api(s.base, 'POST', `/api/v2/conversations/${cid}/typing`, undefined, b)).status).toBe(204)
    expect((await api(s.base, 'POST', `/api/v2/conversations/${cid}/read`, { message_id: before.id }, b)).status).toBe(200)
    expect((await api(s.base, 'GET', `/api/v2/events?after=${ca}&wait=0`, undefined, a)).json.events, 'nothing reaches the blocker').toEqual([])
    const aFeed = (await api(s.base, 'GET', `/api/v2/conversations/${cid}/messages`, undefined, a)).json.messages
    expect(aFeed.map((m: any) => m.body)).toEqual(['before the block'])
    const aView = (await api(s.base, 'GET', `/api/v2/conversations/${cid}`, undefined, a)).json
    expect(aView.unread).toBe(0)
    expect(aView.last_message.body).toBe('before the block')
    // the sender's own feed shows it; the blocker's read mark stays frozen (one tick on the new message, ✓✓ on the old)
    const bFeed = (await api(s.base, 'GET', `/api/v2/conversations/${cid}/messages`, undefined, b)).json.messages
    expect(bFeed.map((m: any) => m.body)).toEqual(['before the block', 'hey, are you there?'])
    const ann = (await api(s.base, 'GET', `/api/v2/conversations/${cid}`, undefined, b)).json.members.find((x: any) => x.nick === na)
    expect(ann.last_read, 'frozen at the block').toBe(before.id)
    expect(ann.last_read < sent.json.id).toBe(true)
    // a reply, a reaction, a report on the hidden message — the blocker cannot reach it
    expect((await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages/${sent.json.id}/reactions`, { emoji: '👍' }, a)).status).toBe(404)
    // unblocking: the friendship resumes; what was sent during the block never arrives
    expect((await api(s.base, 'DELETE', `/api/v2/friends/${nb}/block`, undefined, a)).json.state).toBe('friends')
    expect((await api(s.base, 'GET', `/api/v2/conversations/${cid}/messages`, undefined, a)).json.messages.map((m: any) => m.body)).toEqual(['before the block'])
    expect((await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'after unblock' }, b)).status).toBe(201)
    expect((await api(s.base, 'GET', `/api/v2/conversations/${cid}/messages`, undefined, a)).json.messages.map((m: any) => m.body)).toEqual(['before the block', 'after unblock'])
  })

  it('group: friends only; add, rename, leave — ownership passes on', async () => {
    const [na, nb, nc] = [nick('ann'), nick('bob'), nick('cat')]
    const [a, b, c] = [await account(s.base, na), await account(s.base, nb), await account(s.base, nc)]
    await friends(a, b, nb, na)
    expect((await api(s.base, 'POST', '/api/v2/conversations', { kind: 'group', title: 'Family', nicks: [nb, nc] }, a)).json.code).toBe('not_friends')
    const g = await api(s.base, 'POST', '/api/v2/conversations', { kind: 'group', title: 'Family', nicks: [nb] }, a)
    expect(g.status).toBe(201)
    expect((await api(s.base, 'POST', `/api/v2/conversations/${g.json.id}/members`, { nick: nc }, b)).json.code, 'cat is not a friend of bob').toBe('not_friends')
    await friends(b, c, nc, nb)
    expect((await api(s.base, 'POST', `/api/v2/conversations/${g.json.id}/members`, { nick: nc }, b)).json.members).toHaveLength(3)
    expect((await api(s.base, 'PATCH', `/api/v2/conversations/${g.json.id}`, { title: 'X' }, c)).status, 'a member cannot rename').toBe(403)
    expect((await api(s.base, 'PATCH', `/api/v2/conversations/${g.json.id}`, { title: 'Family 2' }, a)).json.title).toBe('Family 2')
    expect((await api(s.base, 'DELETE', `/api/v2/conversations/${g.json.id}/members/${na}`, undefined, c)).status, 'a member cannot remove others').toBe(403)
    expect((await api(s.base, 'DELETE', `/api/v2/conversations/${g.json.id}/members/${na}`, undefined, a)).status, 'leave yourself').toBe(200)
    const left = await api(s.base, 'GET', `/api/v2/conversations/${g.json.id}`, undefined, b)
    expect(left.json.members.find((m: any) => m.nick === nb).role).toBe('owner')
    expect((await api(s.base, 'GET', `/api/v2/conversations/${g.json.id}`, undefined, a)).status).toBe(404)
  })

  it('holo in a chat: only your own; one-time — each recipient once, not without an account or for outsiders, the author unlimited', async () => {
    const [na, nb, nc] = [nick('ann'), nick('bob'), nick('cat')]
    const [a, b, c] = [await account(s.base, na), await account(s.base, nb), await account(s.base, nc)]
    await friends(a, b, nb, na)
    await friends(a, c, nc, na)
    const g = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'group', title: 'G', nicks: [nb, nc] }, a)).json.id
    const h = await holo(a, 'once')
    expect((await api(s.base, 'POST', `/api/v2/conversations/${g}/messages`, { kind: 'holo', holo_id: h.id }, b)).status, 'another person\u2019s holo').toBe(422)
    const m = await api(s.base, 'POST', `/api/v2/conversations/${g}/messages`, { kind: 'holo', holo_id: h.id }, a)
    expect(m.status).toBe(201)
    expect(m.json.holo).toMatchObject({ id: h.id, token: h.token, status: 'ready', once: true })
    expect((await api(s.base, 'POST', `/api/v2/conversations/${g}/messages`, { kind: 'holo', holo_id: h.id }, a)).json.code, 'one-time can be sent once').toBe('used')

    expect(m.json.holo.url, 'no link is handed out for a one-time chat holo').toBeUndefined()
    const manifest = (t?: string) => api(s.base, 'GET', `/api/v1/bundles/${h.token}/manifest.json`, undefined, t)
    const atlas = (t?: string) => api(s.base, 'GET', `/api/v1/bundles/${h.token}/atlas.mp4`, undefined, t)
    expect((await manifest()).json.code, 'by link without an account').toBe('members_only')
    expect((await atlas()).json.code, 'atlas bypassing the manifest without an account').toBe('members_only')
    expect((await manifest(await account(s.base, nick('eve')))).json.code, 'not a member').toBe('members_only')
    expect((await atlas(b)).json.code, 'atlas before viewing').toBe('not_opened')
    expect((await manifest(b)).status).toBe(200)
    expect((await atlas(b)).status, 'atlas for the viewer').toBe(200)
    expect((await manifest(b)).status, 'an hour for reloads').toBe(200)
    expect((await manifest(c)).status, 'each has their own view').toBe(200)
    // left the chat — can no longer view, even within their hour
    expect((await api(s.base, 'DELETE', `/api/v2/conversations/${g}/members/${nc}`, undefined, c)).status).toBe(200)
    expect((await manifest(c)).json.code, 'left').toBe('members_only')
    expect((await atlas(c)).json.code, 'left — atlas').toBe('members_only')
    for (let i = 0; i < 3; i++) expect((await manifest(a)).status, 'author').toBe(200)
    const seen = (await api(s.base, 'GET', `/api/v2/conversations/${g}/messages`, undefined, b)).json.messages[0].holo
    expect(seen.viewed_at).toBeTruthy()
  }, 120000)

  it('media: voice and video note — upload is validated, only chat members can see it', async () => {
    const [na, nb] = [nick('ann'), nick('bob')]
    const [a, b] = [await account(s.base, na), await account(s.base, nb)]
    await friends(a, b, nb, na)
    const cid = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)).json.id
    const file = { name: 'file', filename: 'n.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') }
    expect((await upload(`${s.base}/api/v2/media`, { kind: 'video_note' }, { ...file, data: Buffer.from('not a video') }, a)).status).toBe(415)
    const up = await upload(`${s.base}/api/v2/media`, { kind: 'video_note' }, file, a)
    expect(up.status).toBe(201)
    expect(up.json.duration_ms).toBeGreaterThan(500)
    const id = up.json.media_id
    expect((await api(s.base, 'GET', `/api/v2/media/${id}`, undefined, b)).status, 'before sending — owner only').toBe(404)
    expect((await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'voice', media_id: id }, a)).status, 'wrong kind').toBe(422)
    const m = await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'video_note', media_id: id }, a)
    expect(m.json.media).toMatchObject({ id, url: `/api/v2/media/${id}` })
    const got = await api(s.base, 'GET', `/api/v2/media/${id}`, undefined, b)
    expect(got.status).toBe(200)
    expect(got.headers['content-type']).toBe('video/webm')
    expect(got.body.length).toBe(file.data.length)
    expect((await api(s.base, 'GET', `/api/v2/media/${id}`, undefined, await account(s.base, nick('eve')))).status).toBe(404)
    expect((await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'video_note', media_id: id }, a)).json.code, 'second time').toBe('used')
  })

  it('long-poll events: a new message wakes the wait; a foreign cursor — reset', async () => {
    const [na, nb] = [nick('ann'), nick('bob')]
    const [a, b] = [await account(s.base, na), await account(s.base, nb)]
    await friends(a, b, nb, na)
    const cid = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)).json.id
    const start = (await api(s.base, 'GET', '/api/v2/events', undefined, b)).json.cursor
    const t0 = Date.now()
    const waiting = api(s.base, 'GET', `/api/v2/events?after=${start}`, undefined, b)
    await new Promise((r) => setTimeout(r, 300))
    await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'knock' }, a)
    const got = await waiting
    expect(Date.now() - t0).toBeLessThan(5000)
    expect(got.json.events.map((e: any) => e.type)).toEqual(['message.new'])
    expect(got.json.events[0].data.message).toMatchObject({ author: na, body: 'knock' })
    const quiet = await api(s.base, 'GET', `/api/v2/events?after=${got.json.cursor}&wait=0`, undefined, b)
    expect(quiet.json.events).toEqual([])
    expect((await api(s.base, 'GET', '/api/v2/events?after=deadbeef.5&wait=0', undefined, b)).json.reset).toBe(true)
  })

  it('holo ready — as an event to chat members (not by polling)', async () => {
    const [na, nb] = [nick('ann'), nick('bob')]
    const [a, b] = [await account(s.base, na), await account(s.base, nb)]
    await friends(a, b, nb, na)
    const cid = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)).json.id
    const cursor = (await api(s.base, 'GET', '/api/v2/events', undefined, b)).json.cursor
    const r = await upload(`${s.base}/api/v1/messages`, { mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7' },
      { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') }, a)
    await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'holo', holo_id: r.json.id }, a)
    const seen: string[] = []
    let c = cursor
    for (let i = 0; i < 6 && !seen.includes('holo.ready'); i++) {
      const e = await api(s.base, 'GET', `/api/v2/events?after=${c}`, undefined, b)
      c = e.json.cursor
      for (const x of e.json.events) { seen.push(x.type); if (x.type === 'holo.ready') expect(x.data).toEqual({ conversation_id: cid, holo_id: r.json.id }) }
    }
    expect(seen).toContain('holo.ready')
  }, 120000)

  it('moving to a new phone: code from the old one → new token, the old one stops working, the code is single-use', async () => {
    const n = nick('ann')
    const old = await account(s.base, n)
    const code = (await api(s.base, 'POST', '/api/v2/me/transfer', undefined, old)).json.code
    expect(code).toMatch(/^[a-z0-9]{10}$/)
    expect((await api(s.base, 'POST', '/api/v2/accounts/claim', { code: 'zzzzzzzzzz' })).status).toBe(404)
    const got = await api(s.base, 'POST', '/api/v2/accounts/claim', { code })
    expect(got.status).toBe(200)
    expect(got.json.nick).toBe(n)
    expect((await api(s.base, 'GET', '/api/v2/me', undefined, got.json.token)).json.nick).toBe(n)
    expect((await api(s.base, 'GET', '/api/v2/me', undefined, old)).status, 'the old phone is signed out').toBe(401)
    expect((await api(s.base, 'POST', '/api/v2/accounts/claim', { code })).status, 'code a second time').toBe(404)
  })

  it('account deletion: messages deleted for everyone, media and holos physically, gone from friends and groups, nick freed', async () => {
    const [na, nb, nc] = [nick('ann'), nick('bob'), nick('cat')]
    const [a, b, c] = [await account(s.base, na), await account(s.base, nb), await account(s.base, nc)]
    await friends(a, b, nb, na)
    await friends(a, c, nc, na)
    const dm = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)).json.id
    const g = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'group', title: 'G', nicks: [nb, nc] }, a)).json.id
    await api(s.base, 'POST', `/api/v2/conversations/${dm}/messages`, { kind: 'text', body: 'private' }, a)
    const up = await upload(`${s.base}/api/v2/media`, { kind: 'video_note' }, { name: 'file', filename: 'n.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') }, a)
    await api(s.base, 'POST', `/api/v2/conversations/${g}/messages`, { kind: 'video_note', media_id: up.json.media_id }, a)
    const h = await holo(a)
    expect((await api(s.base, 'DELETE', '/api/v2/me', {}, a)).json.code, 'without confirmation').toBe('confirm')
    expect((await api(s.base, 'DELETE', '/api/v2/me', { confirm: true }, a)).status).toBe(204)
    expect((await api(s.base, 'GET', '/api/v2/me', undefined, a)).status).toBe(401)
    const msgs = (await api(s.base, 'GET', `/api/v2/conversations/${dm}/messages`, undefined, b)).json.messages
    expect(msgs[0]).toMatchObject({ deleted: true })
    expect(msgs[0].body).toBeUndefined()
    expect((await api(s.base, 'GET', `/api/v2/media/${up.json.media_id}`, undefined, b)).status, 'media deleted').toBe(404)
    expect((await api(s.base, 'GET', `/api/v1/bundles/${h.token}/manifest.json`)).status, 'holo deleted').toBe(404)
    expect((await api(s.base, 'GET', `/api/v2/conversations/${g}`, undefined, b)).json.members.map((m: any) => m.nick).sort()).toEqual([nb, nc].sort())
    expect((await api(s.base, 'GET', '/api/v2/friends', undefined, b)).json.friends).toEqual([])
    expect((await api(s.base, 'GET', `/api/v2/users/${na}`)).status).toBe(404)
    const again = (await api(s.base, 'POST', '/api/v2/accounts', {})).json.token
    expect((await api(s.base, 'PATCH', '/api/v2/me', { nick: na }, again)).status, 'nick freed').toBe(200)
  }, 120000)

  it('report on a message → admin: delete and ban; the banned account cannot sign in and cannot be found', async () => {
    const [na, nb] = [nick('ann'), nick('bob')]
    const [a, b] = [await account(s.base, na), await account(s.base, nb)]
    await friends(a, b, nb, na)
    const cid = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)).json.id
    const m = (await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'nasty' }, b)).json
    const stranger = await account(s.base, nick('eve'))
    expect((await api(s.base, 'POST', '/api/v2/reports', { reason: 'abuse', conversation_id: cid, message_id: m.id }, stranger)).status, 'another person\u2019s chat').toBe(404)
    expect((await api(s.base, 'POST', '/api/v2/reports', { reason: 'bad', nick: nb }, a)).status).toBe(422)
    const rep = await api(s.base, 'POST', '/api/v2/reports', { reason: 'abuse', comment: 'insulting', conversation_id: cid, message_id: m.id }, a)
    expect(rep.status).toBe(201)
    expect((await api(s.base, 'GET', '/api/v2/admin/reports', undefined, 'x'.repeat(29))).status).toBe(401)
    const list = (await api(s.base, 'GET', '/api/v2/admin/reports', undefined, ADMIN)).json.reports
    const mine = list.find((r: any) => r.id === rep.json.id)
    expect(mine).toMatchObject({ target_nick: nb, reporter_nick: na, reason: 'abuse', message: { body: 'nasty' } })
    expect((await api(s.base, 'POST', `/api/v2/admin/reports/${rep.json.id}`, { action: 'ban' }, ADMIN)).json.status).toBe('banned')
    expect((await api(s.base, 'GET', '/api/v2/me', undefined, b)).status, 'the banned account cannot sign in').toBe(401)
    expect((await api(s.base, 'GET', `/api/v2/conversations/${cid}/messages`, undefined, a)).json.messages[0].deleted).toBe(true)
    expect((await api(s.base, 'POST', '/api/v2/friends', { nick: nb }, stranger)).status, 'cannot be found').toBe(404)
  })

  const pushes = (token: string) => {
    const f = join(s.storage, 'push.log')
    return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((p) => p.token === token.slice(0, 8)) : []
  }

  it('push: only when offline, in the device language, who and what — never the text; holo — when it is ready', async () => {
    const [na, nb] = [nick('ann'), nick('bob')]
    const [a, b] = [await account(s.base, na), await account(s.base, nb)]
    const dev = `${Date.now().toString(36).slice(-6)}${n}x-device-token`
    expect((await api(s.base, 'POST', '/api/v2/devices', { platform: 'pc', push_token: dev }, b)).status).toBe(422)
    expect((await api(s.base, 'POST', '/api/v2/devices', { platform: 'android', push_token: dev, lang: 'de' }, b)).status).toBe(201)
    await api(s.base, 'POST', '/api/v2/friends', { nick: nb }, a)
    await new Promise((r) => setTimeout(r, 300))
    expect(pushes(dev).map((p) => [p.title, p.body])).toEqual([[na, de['push.friend']]])
    await api(s.base, 'POST', `/api/v2/friends/${na}/accept`, undefined, b)
    const cid = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)).json.id
    await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'secret text' }, a)
    await new Promise((r) => setTimeout(r, 300))
    const msg = pushes(dev)[1]
    expect([msg.title, msg.body, msg.data]).toEqual([na, de['push.message'], { type: 'message', conversation_id: cid }])
    expect(JSON.stringify(pushes(dev))).not.toContain('secret')
    // online (a long poll in flight) — no push, the event is enough
    const cursor = (await api(s.base, 'GET', '/api/v2/events', undefined, b)).json.cursor
    const poll = api(s.base, 'GET', `/api/v2/events?after=${cursor}`, undefined, b)
    await new Promise((r) => setTimeout(r, 200))
    await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'while online' }, a)
    await poll
    await new Promise((r) => setTimeout(r, 300))
    expect(pushes(dev)).toHaveLength(2)
  }, 60000)

  it('push for a holo comes when it is ready, not while it is processing; a signed-out device gets nothing', async () => {
    const [na, nb] = [nick('ann'), nick('bob')]
    const [a, b] = [await account(s.base, na), await account(s.base, nb)]
    await friends(a, b, nb, na)
    const dev = `${Date.now().toString(36).slice(-6)}${n}y-device-token`
    await api(s.base, 'POST', '/api/v2/devices', { platform: 'ios', push_token: dev, lang: 'de' }, b)
    const cid = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)).json.id
    const r = await upload(`${s.base}/api/v1/messages`, { mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7' },
      { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') }, a)
    await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'holo', holo_id: r.json.id }, a)
    await new Promise((r) => setTimeout(r, 200))
    expect(pushes(dev), 'still processing').toHaveLength(0)
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready')
    await new Promise((r) => setTimeout(r, 300))
    expect(pushes(dev).map((p) => p.body)).toEqual([de['push.holo']])
    expect((await api(s.base, 'DELETE', '/api/v2/devices', { push_token: dev }, b)).status).toBe(204)
    await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'after sign-out' }, a)
    await new Promise((r) => setTimeout(r, 300))
    expect(pushes(dev)).toHaveLength(1)
  }, 120000)

  it('mute: no pushes from a muted chat (for a while or for good), events still arrive; bad durations are refused', async () => {
    const [na, nb] = [nick('ann'), nick('bob')]
    const [a, b] = [await account(s.base, na), await account(s.base, nb)]
    await friends(a, b, nb, na)
    const dev = `${Date.now().toString(36).slice(-6)}${n}m-device-token`
    await api(s.base, 'POST', '/api/v2/devices', { platform: 'android', push_token: dev, lang: 'en' }, b)
    const cid = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)).json.id
    for (const bad of ['constructor', 'year', 5, null]) expect((await api(s.base, 'PUT', `/api/v2/conversations/${cid}/mute`, { for: bad }, b)).status, String(bad)).toBe(422)
    const m = await api(s.base, 'PUT', `/api/v2/conversations/${cid}/mute`, { for: '8h' }, b)
    expect(Date.parse(m.json.muted_until) - Date.now()).toBeGreaterThan(7.9 * 3600_000)
    expect((await api(s.base, 'GET', `/api/v2/conversations/${cid}`, undefined, b)).json.muted_until).toBe(m.json.muted_until)
    expect((await api(s.base, 'GET', `/api/v2/conversations/${cid}`, undefined, a)).json.muted_until, 'only for the one who muted').toBeNull()
    await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'while muted' }, a)
    await new Promise((r) => setTimeout(r, 300))
    expect(pushes(dev)).toHaveLength(0)
    await api(s.base, 'PUT', `/api/v2/conversations/${cid}/mute`, { for: 'off' }, b)
    await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'unmuted' }, a)
    await new Promise((r) => setTimeout(r, 300))
    expect(pushes(dev)).toHaveLength(1)
  })

  it('typing: an event for the others, at most once per 2 s', async () => {
    const [na, nb] = [nick('ann'), nick('bob')]
    const [a, b] = [await account(s.base, na), await account(s.base, nb)]
    await friends(a, b, nb, na)
    const cid = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)).json.id
    const cb = (await api(s.base, 'GET', '/api/v2/events', undefined, b)).json.cursor
    for (let i = 0; i < 3; i++) expect((await api(s.base, 'POST', `/api/v2/conversations/${cid}/typing`, undefined, a)).status).toBe(204)
    const got = (await api(s.base, 'GET', `/api/v2/events?after=${cb}&wait=0`, undefined, b)).json.events
    expect(got).toEqual([expect.objectContaining({ type: 'typing', data: { conversation_id: cid, nick: na } })])
  })

  it('reply: to a message of the same chat only; the reply carries a short quote; a deleted original stays "deleted"', async () => {
    const [na, nb] = [nick('ann'), nick('bob')]
    const [a, b] = [await account(s.base, na), await account(s.base, nb)]
    await friends(a, b, nb, na)
    const cid = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)).json.id
    const q = (await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'where are you?' }, a)).json
    const r = await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'home', reply_to: q.id }, b)
    expect(r.status).toBe(201)
    expect(r.json.reply_to).toEqual({ id: q.id, author: na, kind: 'text', body: 'where are you?' })
    expect((await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'x', reply_to: 'g000000000nope' }, b)).status).toBe(422)
    // a message of another chat cannot be quoted (it would leak into this one)
    const nc = nick('cat'); const c = await account(s.base, nc)
    await friends(a, c, nc, na)
    const other = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nc }, a)).json.id
    const secret = (await api(s.base, 'POST', `/api/v2/conversations/${other}/messages`, { kind: 'text', body: 'secret' }, a)).json
    expect((await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'x', reply_to: secret.id }, a)).status).toBe(422)
    await api(s.base, 'DELETE', `/api/v2/conversations/${cid}/messages/${q.id}`, undefined, a)
    const feed = (await api(s.base, 'GET', `/api/v2/conversations/${cid}/messages`, undefined, b)).json.messages
    expect(feed.find((m: any) => m.id === r.json.id).reply_to).toMatchObject({ id: q.id, deleted: true })
    expect(feed.find((m: any) => m.id === r.json.id).reply_to.body).toBeUndefined()
  })

  it('read marks of the others in the chat view (for ✓✓); after a block — frozen where they were', async () => {
    const [na, nb] = [nick('ann'), nick('bob')]
    const [a, b] = [await account(s.base, na), await account(s.base, nb)]
    await friends(a, b, nb, na)
    const cid = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)).json.id
    const m = (await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'hi' }, a)).json
    const peer = async () => (await api(s.base, 'GET', `/api/v2/conversations/${cid}`, undefined, a)).json.members.find((x: any) => x.nick === nb)
    expect((await peer()).last_read).toBeUndefined()
    await api(s.base, 'POST', `/api/v2/conversations/${cid}/read`, { message_id: m.id }, b)
    expect((await peer()).last_read).toBe(m.id)
    await api(s.base, 'POST', `/api/v2/friends/${na}/block`, undefined, b)
    // blocked by bob: ann keeps seeing bob's mark as it was — frozen, nothing changes, nothing to notice
    expect((await peer()).last_read, 'frozen at the block').toBe(m.id)
    await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'still there?' }, a)
    expect((await peer()).last_read).toBe(m.id)
  })

  it('holo poster: a frame for the author and chat members only; a one-time holo never has one', async () => {
    const [na, nb] = [nick('ann'), nick('bob')]
    const [a, b] = [await account(s.base, na), await account(s.base, nb)]
    await friends(a, b, nb, na)
    const cid = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)).json.id
    const h = await holo(a)
    const sent = (await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'holo', holo_id: h.id }, a)).json
    expect(sent.holo.poster).toBe(`/api/v2/holo/${h.id}/poster.jpg`)
    expect(sent.holo.duration_ms).toBeGreaterThan(500)
    const poster = (t?: string) => api(s.base, 'GET', `/api/v2/holo/${h.id}/poster.jpg`, undefined, t)
    for (const t of [a, b]) {
      const p = await poster(t)
      expect(p.status).toBe(200)
      expect(p.headers['content-type']).toBe('image/jpeg')
      expect(p.body.subarray(0, 2).toString('hex')).toBe('ffd8')
    }
    expect((await poster(await account(s.base, nick('eve')))).status, 'outsider').toBe(404)
    expect((await poster()).status, 'no account').toBe(401)
    const once = await holo(a, 'once')
    const m = (await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'holo', holo_id: once.id }, a)).json
    expect(m.holo.poster, 'no poster is even offered for a one-time holo').toBeUndefined()
    expect((await api(s.base, 'GET', `/api/v2/holo/${once.id}/poster.jpg`, undefined, b)).json.code).toBe('once')
  }, 120000)

  it('reactions: one per person from a fixed set, replace and remove; others get it as an event; outsiders cannot', async () => {
    const [na, nb] = [nick('ann'), nick('bob')]
    const [a, b] = [await account(s.base, na), await account(s.base, nb)]
    await friends(a, b, nb, na)
    const cid = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)).json.id
    const m = (await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'look' }, a)).json
    const url = `/api/v2/conversations/${cid}/messages/${m.id}/reactions`
    expect((await api(s.base, 'POST', url, { emoji: '💩' }, b)).status).toBe(422)
    const ca = (await api(s.base, 'GET', '/api/v2/events', undefined, a)).json.cursor
    expect((await api(s.base, 'POST', url, { emoji: '❤️' }, b)).json.reactions).toEqual([{ emoji: '❤️', count: 1, nicks: [nb] }])
    expect((await api(s.base, 'POST', url, { emoji: '🔥' }, b)).json.reactions, 'replaces').toEqual([{ emoji: '🔥', count: 1, nicks: [nb] }])
    await api(s.base, 'POST', url, { emoji: '🔥' }, a)
    const feed = (await api(s.base, 'GET', `/api/v2/conversations/${cid}/messages`, undefined, a)).json.messages
    expect(feed[0].reactions).toEqual([{ emoji: '🔥', count: 2, nicks: [nb, na] }])
    expect((await api(s.base, 'DELETE', url, undefined, b)).json.reactions).toEqual([{ emoji: '🔥', count: 1, nicks: [na] }])
    const ev = (await api(s.base, 'GET', `/api/v2/events?after=${ca}&wait=0`, undefined, a)).json.events
    expect(ev.filter((e: any) => e.type === 'message.reaction')).toHaveLength(4)
    expect((await api(s.base, 'POST', url, { emoji: '❤️' }, await account(s.base, nick('eve')))).status).toBe(404)
  })

  it('edit own text: "edited", an event for the others; not someone else\'s, not media', async () => {
    const [na, nb] = [nick('ann'), nick('bob')]
    const [a, b] = [await account(s.base, na), await account(s.base, nb)]
    await friends(a, b, nb, na)
    const cid = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)).json.id
    const m = (await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'helo' }, a)).json
    const cb = (await api(s.base, 'GET', '/api/v2/events', undefined, b)).json.cursor
    expect((await api(s.base, 'PATCH', `/api/v2/conversations/${cid}/messages/${m.id}`, { body: 'hacked' }, b)).status).toBe(404)
    expect((await api(s.base, 'PATCH', `/api/v2/conversations/${cid}/messages/${m.id}`, { body: '' }, a)).status).toBe(422)
    const e = await api(s.base, 'PATCH', `/api/v2/conversations/${cid}/messages/${m.id}`, { body: 'hello' }, a)
    expect(e.json).toMatchObject({ id: m.id, body: 'hello' })
    expect(e.json.edited_at).toBeTruthy()
    const ev = (await api(s.base, 'GET', `/api/v2/events?after=${cb}&wait=0`, undefined, b)).json.events
    expect(ev[0]).toMatchObject({ type: 'message.edited', data: { conversation_id: cid, message: { id: m.id, body: 'hello' } } })
    expect((await api(s.base, 'GET', `/api/v2/conversations/${cid}/messages`, undefined, b)).json.messages[0].body).toBe('hello')
    const up = await upload(`${s.base}/api/v2/media`, { kind: 'voice' }, { name: 'file', filename: 'v.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') }, a)
    const v = (await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'voice', media_id: up.json.media_id }, a)).json
    expect((await api(s.base, 'PATCH', `/api/v2/conversations/${cid}/messages/${v.id}`, { body: 'x' }, a)).status).toBe(422)
  })

  it('forward: text with "forwarded from", a voice copy owned by the new chat; a holo — only your own', async () => {
    const [na, nb, nc] = [nick('ann'), nick('bob'), nick('cat')]
    const [a, b, c] = [await account(s.base, na), await account(s.base, nb), await account(s.base, nc)]
    await friends(a, b, nb, na)
    await friends(b, c, nc, nb)
    const ab = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)).json.id
    const bc = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nc }, b)).json.id
    const t = (await api(s.base, 'POST', `/api/v2/conversations/${ab}/messages`, { kind: 'text', body: 'a joke' }, a)).json
    const f = await api(s.base, 'POST', `/api/v2/conversations/${bc}/messages`, { forward: { conversation_id: ab, message_id: t.id } }, b)
    expect(f.status).toBe(201)
    expect(f.json).toMatchObject({ kind: 'text', body: 'a joke', forwarded_from: na, author: nb })
    expect((await api(s.base, 'POST', `/api/v2/conversations/${bc}/messages`, { forward: { conversation_id: ab, message_id: t.id } }, c)).status, 'not your chat').toBe(404)
    const up = await upload(`${s.base}/api/v2/media`, { kind: 'voice' }, { name: 'file', filename: 'v.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') }, a)
    const v = (await api(s.base, 'POST', `/api/v2/conversations/${ab}/messages`, { kind: 'voice', media_id: up.json.media_id }, a)).json
    const fv = (await api(s.base, 'POST', `/api/v2/conversations/${bc}/messages`, { forward: { conversation_id: ab, message_id: v.id } }, b)).json
    expect(fv.media.id).not.toBe(v.media.id)
    expect((await api(s.base, 'GET', fv.media.url, undefined, c)).status, 'the new chat sees its copy').toBe(200)
    expect((await api(s.base, 'GET', v.media.url, undefined, c)).status, 'but not the original').toBe(404)
    // the forward is a hard link to the same file, not a byte copy: forwarding cannot fill the disk
    const mdir = join(s.storage, 'social', 'media')
    expect(statSync(join(mdir, `${fv.media.id}.bin`)).ino).toBe(statSync(join(mdir, `${v.media.id}.bin`)).ino)
    // and deleting the original message leaves the forwarded one playable
    await api(s.base, 'DELETE', `/api/v2/conversations/${ab}/messages/${v.id}`, undefined, a)
    expect((await api(s.base, 'GET', fv.media.url, undefined, c)).body.length).toBe(readFileSync('fixtures/short.webm').length)
    const h = await holo(a)
    const hm = (await api(s.base, 'POST', `/api/v2/conversations/${ab}/messages`, { kind: 'holo', holo_id: h.id }, a)).json
    expect((await api(s.base, 'POST', `/api/v2/conversations/${bc}/messages`, { forward: { conversation_id: ab, message_id: hm.id } }, b)).json.code).toBe('forward_holo')
  }, 120000)

  it('opened: the author sees "opened by N of M" and when; recipients only their own mark; one-time — from the server view record', async () => {
    const [na, nb, nc] = [nick('ann'), nick('bob'), nick('cat')]
    const [a, b, c] = [await account(s.base, na), await account(s.base, nb), await account(s.base, nc)]
    await friends(a, b, nb, na)
    await friends(a, c, nc, na)
    const g = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'group', title: 'G', nicks: [nb, nc] }, a)).json.id
    const h = await holo(a)
    const m = (await api(s.base, 'POST', `/api/v2/conversations/${g}/messages`, { kind: 'holo', holo_id: h.id }, a)).json
    expect(m.holo.opened).toEqual({ count: 0, of: 2, by: [] })
    const ca = (await api(s.base, 'GET', '/api/v2/events', undefined, a)).json.cursor
    expect((await api(s.base, 'POST', `/api/v2/conversations/${g}/messages/${m.id}/opened`, undefined, b)).status).toBe(204)
    expect((await api(s.base, 'POST', `/api/v2/conversations/${g}/messages/${m.id}/opened`, undefined, b)).status, 'again — nothing new').toBe(204)
    const ev = (await api(s.base, 'GET', `/api/v2/events?after=${ca}&wait=0`, undefined, a)).json.events
    expect(ev.map((e: any) => e.type)).toEqual(['holo.opened'])
    const mine = (await api(s.base, 'GET', `/api/v2/conversations/${g}/messages`, undefined, a)).json.messages[0].holo
    expect(mine.opened).toMatchObject({ count: 1, of: 2, by: [nb] })
    expect(mine.opened.at).toBeTruthy()
    const bobs = (await api(s.base, 'GET', `/api/v2/conversations/${g}/messages`, undefined, b)).json.messages[0].holo
    expect(bobs.opened, 'only the author sees who opened').toBeUndefined()
    expect(bobs.opened_at).toBeTruthy()
    // one-time: counted by the server when the recipient actually loads it
    const once = await holo(a, 'once')
    const om = (await api(s.base, 'POST', `/api/v2/conversations/${g}/messages`, { kind: 'holo', holo_id: once.id }, a)).json
    await api(s.base, 'GET', `/api/v1/bundles/${once.token}/manifest.json`, undefined, c)
    const ov = (await api(s.base, 'GET', `/api/v2/conversations/${g}/messages`, undefined, a)).json.messages.find((x: any) => x.id === om.id).holo
    expect(ov.opened).toMatchObject({ count: 1, of: 2, by: [nc] })
    const cv = (await api(s.base, 'GET', `/api/v2/conversations/${g}/messages`, undefined, c)).json.messages.find((x: any) => x.id === om.id).holo
    expect(cv.viewed_at, 'the recipient\'s card switches to "Opened"').toBeTruthy()
  }, 120000)

  it('unnamed group: each member sees the others as its name; friends by invite code; "invite only" refuses requests by nick', async () => {
    const [na, nb, nc] = [nick('ann'), nick('bob'), nick('cat')]
    const [a, b, c] = [await account(s.base, na), await account(s.base, nb), await account(s.base, nc)]
    await friends(a, b, nb, na)
    await friends(a, c, nc, na)
    const g = await api(s.base, 'POST', '/api/v2/conversations', { kind: 'group', nicks: [nb, nc] }, a)
    expect(g.status).toBe(201)
    expect(g.json).toMatchObject({ title: `You, @${nb}, @${nc}`, named: false })
    expect((await api(s.base, 'GET', `/api/v2/conversations/${g.json.id}`, undefined, b)).json.title).toBe(`You, @${na}, @${nc}`)
    expect((await api(s.base, 'POST', '/api/v2/conversations', { kind: 'group', title: 'solo', nicks: [] }, a)).status, 'a group needs somebody else').toBe(422)
    // invite only
    expect((await api(s.base, 'PATCH', '/api/v2/me', { add_policy: 'nobody' }, b)).status).toBe(422)
    expect((await api(s.base, 'PATCH', '/api/v2/me', { add_policy: 'invite' }, b)).json.add_policy).toBe('invite')
    expect((await api(s.base, 'GET', '/api/v2/me', undefined, b)).json.add_policy).toBe('invite')
    expect((await api(s.base, 'GET', `/api/v2/nicks/${nb}`, undefined, c)).json).toMatchObject({ valid: true, available: false, found: true, invite_only: true })
    expect((await api(s.base, 'POST', '/api/v2/friends', { nick: nb }, c)).json.code).toBe('invite_only')
    const code = (await api(s.base, 'GET', '/api/v2/me', undefined, b)).json.referral_code
    const cb = (await api(s.base, 'GET', '/api/v2/events', undefined, b)).json.cursor
    // a public invite code lets an existing account ASK (even past "invite only"), not add without consent
    const asked = await api(s.base, 'POST', '/api/v2/friends', { code }, c)
    expect(asked.status).toBe(201)
    expect(asked.json).toEqual({ nick: nb, state: 'outgoing' })
    expect((await api(s.base, 'GET', '/api/v2/friends', undefined, b)).json.incoming.map((x: any) => x.nick)).toContain(nc)
    expect((await api(s.base, 'GET', `/api/v2/events?after=${cb}&wait=0`, undefined, b)).json.events[0].type).toBe('friend.request')
    // an account created from that very invitation is a real invite: friends right away
    const invited = (await api(s.base, 'POST', '/api/v2/accounts', { referral_code: code })).json.token
    const ni = nick('new')
    await api(s.base, 'PATCH', '/api/v2/me', { nick: ni }, invited)
    expect((await api(s.base, 'POST', '/api/v2/friends', { code }, invited)).json).toEqual({ nick: nb, state: 'friends' })
    expect((await api(s.base, 'GET', '/api/v2/friends', undefined, b)).json.friends.map((x: any) => x.nick)).toContain(ni)
    expect((await api(s.base, 'POST', '/api/v2/friends', { code: 'nosuchcode' }, c)).status).toBe(404)
  })

  it('a malformed holo id never reaches the disk (poster, holo message)', async () => {
    const [na, nb] = [nick('ann'), nick('bob')]
    const [a, b] = [await account(s.base, na), await account(s.base, nb)]
    await friends(a, b, nb, na)
    const cid = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)).json.id
    for (const id of ['..%2F..%2Faccounts%2Fx', 'm_zz', '%2E%2E']) expect((await api(s.base, 'GET', `/api/v2/holo/${id}/poster.jpg`, undefined, a)).status, id).toBe(404)
    expect((await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'holo', holo_id: '../../accounts/x' }, a)).status).toBe(422)
  })

  it('invite lookup: the app learns who invites before anything is sent; nothing for own, blocked or unknown codes', async () => {
    const [na, nb, nc] = [nick('ann'), nick('bob'), nick('cat')]
    const [a, b, c] = [await account(s.base, na), await account(s.base, nb), await account(s.base, nc)]
    const code = (await api(s.base, 'GET', '/api/v2/me', undefined, b)).json.referral_code
    expect((await api(s.base, 'GET', `/api/v2/invites/${code}`)).status, 'needs an account').toBe(401)
    expect((await api(s.base, 'GET', `/api/v2/invites/${code}`, undefined, a)).json).toEqual({ nick: nb, friends: false })
    expect((await api(s.base, 'GET', `/api/v2/invites/${code}`, undefined, b)).status, 'own code').toBe(404)
    expect((await api(s.base, 'GET', '/api/v2/invites/nosuchcode', undefined, a)).status).toBe(404)
    await api(s.base, 'POST', `/api/v2/friends/${nc}/block`, undefined, b)
    expect((await api(s.base, 'GET', `/api/v2/invites/${code}`, undefined, c)).status, 'blocked').toBe(404)
    // looking up sends nothing: no request, no event
    expect((await api(s.base, 'GET', '/api/v2/friends', undefined, b)).json.incoming).toEqual([])
  })

  it('nick check while typing: always 200 — valid, available, found (blocked ones are not found)', async () => {
    const [na, nb] = [nick('ann'), nick('bob')]
    const [a, b] = [await account(s.base, na), await account(s.base, nb)]
    expect((await api(s.base, 'GET', '/api/v2/nicks/zz')).json).toMatchObject({ valid: false, available: false, found: false })
    expect((await api(s.base, 'GET', `/api/v2/nicks/${nick('free')}`)).json).toMatchObject({ valid: true, available: true, found: false })
    expect((await api(s.base, 'GET', `/api/v2/nicks/${na.toUpperCase()}`, undefined, b)).json).toMatchObject({ nick: na, available: false, found: true })
    await api(s.base, 'POST', `/api/v2/friends/${nb}/block`, undefined, a)
    expect((await api(s.base, 'GET', `/api/v2/nicks/${na}`, undefined, b)).json).toMatchObject({ available: false, found: false })
    expect((await api(s.base, 'GET', '/api/v1/demo')).json).toEqual({ token: null })
  })
})

describe('lifetimes: one-time in a chat', () => {
  const rec = (p: Partial<MessageRecord>) => ({ id: 'm', created_at: '2026-10-10T00:00:00Z', lifetime: 'once', ...p }) as MessageRecord
  const t = (iso: string) => Date.parse(iso)
  it('lives until all recipients have viewed it, plus an hour after the last', () => {
    const base = { audience: ['a', 'b'] }
    expect(expiresAt(rec({ ...base }))).toBe(t('2026-10-10T00:00:00Z') + LIFE.onceUnviewed)
    expect(expiresAt(rec({ ...base, viewers: { a: '2026-10-10T01:00:00Z' } }))).toBe(t('2026-10-10T00:00:00Z') + LIFE.onceUnviewed)
    expect(expiresAt(rec({ ...base, viewers: { a: '2026-10-10T01:00:00Z', b: '2026-10-10T05:00:00Z' } }))).toBe(t('2026-10-10T05:00:00Z') + LIFE.onceAfterView)
  })
})
