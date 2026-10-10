import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { startServer, waitStatus, type RunningServer } from './helpers/server'
import { api, upload, account } from './helpers/api'
import { PRESETS } from '../src/shared/effects'
import { expiresAt, LIFE } from '../src/server/lifecycle'
import type { MessageRecord } from '../src/server/store'

// Общение (docs/mobile/04): друзья по нику, беседы, сообщения, одноразовое «на каждого», события.
// Один сервер на весь файл: каждый тест — со своими аккаунтами.
const ADMIN = 'admin-token-for-tests-1234567'

describe('общение', () => {
  let s: RunningServer
  let n = 0
  const nick = (p: string) => `${p}_${Date.now().toString(36).slice(-5)}${n++}`
  beforeAll(async () => { s = await startServer({ HOLO_ADMIN_TOKEN: ADMIN }) }, 60000)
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

  it('друзья: заявка → входящая у другого → принять; писать в личку — только другу', async () => {
    const [na, nb] = [nick('ann'), nick('bob')]
    const [a, b] = [await account(s.base, na), await account(s.base, nb)]
    expect((await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)).json.code, 'не друзья').toBe('not_friends')
    expect((await api(s.base, 'POST', '/api/v2/friends', { nick: nb }, a)).status).toBe(201)
    expect((await api(s.base, 'GET', '/api/v2/friends', undefined, b)).json.incoming.map((x: any) => x.nick)).toEqual([na])
    expect((await api(s.base, 'POST', `/api/v2/friends/${na}/accept`, undefined, b)).json.state).toBe('friends')
    expect((await api(s.base, 'GET', '/api/v2/friends', undefined, a)).json.friends.map((x: any) => x.nick)).toEqual([nb])
    const c1 = await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)
    const c2 = await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: na }, b)
    expect(c1.status).toBe(200)
    expect(c2.json.id, 'личная беседа одна на пару').toBe(c1.json.id)
    expect(c2.json.peer).toBe(na)
    // встречная заявка = сразу дружба
    const [nc, nd] = [nick('cat'), nick('dan')]
    const [c, d] = [await account(s.base, nc), await account(s.base, nd)]
    await api(s.base, 'POST', '/api/v2/friends', { nick: nd }, c)
    expect((await api(s.base, 'POST', '/api/v2/friends', { nick: nc }, d)).json.state).toBe('friends')
    // без ника в друзья не добавить
    const anon = (await api(s.base, 'POST', '/api/v2/accounts', {})).json.token
    expect((await api(s.base, 'POST', '/api/v2/friends', { nick: na }, anon)).json.code).toBe('no_nick')
  })

  it('сообщения: текст, повтор по Idempotency-Key, лента, непрочитанные, прочитано, удаление; чужим — не видно', async () => {
    const [na, nb] = [nick('ann'), nick('bob')]
    const [a, b] = [await account(s.base, na), await account(s.base, nb)]
    await friends(a, b, nb, na)
    const cid = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)).json.id
    const m1 = await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: '  привет‮ ' }, a, { 'idempotency-key': 'k1' })
    expect(m1.status).toBe(201)
    expect(m1.json.body, 'управляющие символы и края — прочь').toBe('привет')
    const again = await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'привет' }, a, { 'idempotency-key': 'k1' })
    expect(again.json.id, 'повтор — то же сообщение').toBe(m1.json.id)
    const m2 = await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'как дела?' }, b)
    expect(m2.json.id > m1.json.id, 'id растут').toBe(true)
    expect((await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: '' }, a)).status).toBe(422)
    expect((await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'x'.repeat(4001) }, a)).status).toBe(422)

    const list = await api(s.base, 'GET', `/api/v2/conversations/${cid}/messages`, undefined, a)
    expect(list.json.messages.map((m: any) => [m.author, m.body])).toEqual([[na, 'привет'], [nb, 'как дела?']])
    expect((await api(s.base, 'GET', `/api/v2/conversations/${cid}/messages?before=${m2.json.id}`, undefined, a)).json.messages).toHaveLength(1)
    let convs = (await api(s.base, 'GET', '/api/v2/conversations', undefined, a)).json.conversations
    expect(convs[0].unread).toBe(1)
    expect(convs[0].last_message.body).toBe('как дела?')
    expect((await api(s.base, 'POST', `/api/v2/conversations/${cid}/read`, { message_id: m2.json.id }, a)).json.unread).toBe(0)

    expect((await api(s.base, 'DELETE', `/api/v2/conversations/${cid}/messages/${m2.json.id}`, undefined, a)).status, 'чужое не удалить').toBe(404)
    expect((await api(s.base, 'DELETE', `/api/v2/conversations/${cid}/messages/${m1.json.id}`, undefined, a)).status).toBe(200)
    const after = (await api(s.base, 'GET', `/api/v2/conversations/${cid}/messages`, undefined, b)).json.messages
    expect(after[0]).toMatchObject({ id: m1.json.id, deleted: true })
    expect(after[0].body).toBeUndefined()

    const stranger = await account(s.base, nick('eve'))
    expect((await api(s.base, 'GET', `/api/v2/conversations/${cid}/messages`, undefined, stranger)).status).toBe(404)
    expect((await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'x' }, stranger)).status).toBe(404)
  })

  it('блокировка: заблокированный не находит ник, не пишет и ничего не узнаёт', async () => {
    const [na, nb] = [nick('ann'), nick('bob')]
    const [a, b] = [await account(s.base, na), await account(s.base, nb)]
    await friends(a, b, nb, na)
    const cid = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)).json.id
    expect((await api(s.base, 'POST', `/api/v2/friends/${nb}/block`, undefined, a)).status).toBe(200)
    expect((await api(s.base, 'GET', `/api/v2/users/${na}`, undefined, b)).status).toBe(404)
    expect((await api(s.base, 'GET', `/api/v2/users/${na}`)).status, 'остальным виден').toBe(200)
    expect((await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'эй' }, b)).json.code).toBe('not_friends')
    expect((await api(s.base, 'POST', '/api/v2/friends', { nick: na }, b)).status).toBe(404)
    expect((await api(s.base, 'GET', '/api/v2/friends', undefined, b)).json.friends).toEqual([])
    expect((await api(s.base, 'GET', '/api/v2/friends', undefined, a)).json.blocked.map((x: any) => x.nick)).toEqual([nb])
  })

  it('группа: только друзья; добавить, переименовать, выйти — владелец переходит', async () => {
    const [na, nb, nc] = [nick('ann'), nick('bob'), nick('cat')]
    const [a, b, c] = [await account(s.base, na), await account(s.base, nb), await account(s.base, nc)]
    await friends(a, b, nb, na)
    expect((await api(s.base, 'POST', '/api/v2/conversations', { kind: 'group', title: 'Семья', nicks: [nb, nc] }, a)).json.code).toBe('not_friends')
    const g = await api(s.base, 'POST', '/api/v2/conversations', { kind: 'group', title: 'Семья', nicks: [nb] }, a)
    expect(g.status).toBe(201)
    expect((await api(s.base, 'POST', `/api/v2/conversations/${g.json.id}/members`, { nick: nc }, b)).json.code, 'cat не друг bob').toBe('not_friends')
    await friends(b, c, nc, nb)
    expect((await api(s.base, 'POST', `/api/v2/conversations/${g.json.id}/members`, { nick: nc }, b)).json.members).toHaveLength(3)
    expect((await api(s.base, 'PATCH', `/api/v2/conversations/${g.json.id}`, { title: 'X' }, c)).status, 'участник не переименует').toBe(403)
    expect((await api(s.base, 'PATCH', `/api/v2/conversations/${g.json.id}`, { title: 'Семья 2' }, a)).json.title).toBe('Семья 2')
    expect((await api(s.base, 'DELETE', `/api/v2/conversations/${g.json.id}/members/${na}`, undefined, c)).status, 'участник не убирает других').toBe(403)
    expect((await api(s.base, 'DELETE', `/api/v2/conversations/${g.json.id}/members/${na}`, undefined, a)).status, 'выйти сам').toBe(200)
    const left = await api(s.base, 'GET', `/api/v2/conversations/${g.json.id}`, undefined, b)
    expect(left.json.members.find((m: any) => m.nick === nb).role).toBe('owner')
    expect((await api(s.base, 'GET', `/api/v2/conversations/${g.json.id}`, undefined, a)).status).toBe(404)
  })

  it('голо в беседе: только своё; одноразовое — каждый получатель свой раз, без аккаунта и чужим — нельзя, автор — сколько угодно', async () => {
    const [na, nb, nc] = [nick('ann'), nick('bob'), nick('cat')]
    const [a, b, c] = [await account(s.base, na), await account(s.base, nb), await account(s.base, nc)]
    await friends(a, b, nb, na)
    await friends(a, c, nc, na)
    const g = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'group', title: 'G', nicks: [nb, nc] }, a)).json.id
    const h = await holo(a, 'once')
    expect((await api(s.base, 'POST', `/api/v2/conversations/${g}/messages`, { kind: 'holo', holo_id: h.id }, b)).status, 'чужое голо').toBe(422)
    const m = await api(s.base, 'POST', `/api/v2/conversations/${g}/messages`, { kind: 'holo', holo_id: h.id }, a)
    expect(m.status).toBe(201)
    expect(m.json.holo).toMatchObject({ id: h.id, token: h.token, status: 'ready', once: true })
    expect((await api(s.base, 'POST', `/api/v2/conversations/${g}/messages`, { kind: 'holo', holo_id: h.id }, a)).json.code, 'одноразовое — один раз').toBe('used')

    expect(m.json.holo.url, 'ссылку на одноразовое беседы не раздаём').toBeUndefined()
    const manifest = (t?: string) => api(s.base, 'GET', `/api/v1/bundles/${h.token}/manifest.json`, undefined, t)
    const atlas = (t?: string) => api(s.base, 'GET', `/api/v1/bundles/${h.token}/atlas.mp4`, undefined, t)
    expect((await manifest()).json.code, 'по ссылке без аккаунта').toBe('members_only')
    expect((await atlas()).json.code, 'атлас мимо манифеста без аккаунта').toBe('members_only')
    expect((await manifest(await account(s.base, nick('eve')))).json.code, 'не участник').toBe('members_only')
    expect((await atlas(b)).json.code, 'атлас до просмотра').toBe('not_opened')
    expect((await manifest(b)).status).toBe(200)
    expect((await atlas(b)).status, 'атлас смотрящему').toBe(200)
    expect((await manifest(b)).status, 'час на перезагрузку').toBe(200)
    expect((await manifest(c)).status, 'у каждого — свой просмотр').toBe(200)
    // вышел из беседы — больше не смотрит, даже в свой час
    expect((await api(s.base, 'DELETE', `/api/v2/conversations/${g}/members/${nc}`, undefined, c)).status).toBe(200)
    expect((await manifest(c)).json.code, 'вышедший').toBe('members_only')
    expect((await atlas(c)).json.code, 'вышедший — атлас').toBe('members_only')
    for (let i = 0; i < 3; i++) expect((await manifest(a)).status, 'автор').toBe(200)
    const seen = (await api(s.base, 'GET', `/api/v2/conversations/${g}/messages`, undefined, b)).json.messages[0].holo
    expect(seen.viewed_at).toBeTruthy()
  }, 120000)

  it('медиа: голос и видеокружок — загрузка проверяется, видят только участники беседы', async () => {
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
    expect((await api(s.base, 'GET', `/api/v2/media/${id}`, undefined, b)).status, 'до отправки — только владельцу').toBe(404)
    expect((await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'voice', media_id: id }, a)).status, 'вид не тот').toBe(422)
    const m = await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'video_note', media_id: id }, a)
    expect(m.json.media).toMatchObject({ id, url: `/api/v2/media/${id}` })
    const got = await api(s.base, 'GET', `/api/v2/media/${id}`, undefined, b)
    expect(got.status).toBe(200)
    expect(got.headers['content-type']).toBe('video/webm')
    expect(got.body.length).toBe(file.data.length)
    expect((await api(s.base, 'GET', `/api/v2/media/${id}`, undefined, await account(s.base, nick('eve')))).status).toBe(404)
    expect((await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'video_note', media_id: id }, a)).json.code, 'второй раз').toBe('used')
  })

  it('события долгим опросом: новое сообщение будит ожидание; чужой курсор — reset', async () => {
    const [na, nb] = [nick('ann'), nick('bob')]
    const [a, b] = [await account(s.base, na), await account(s.base, nb)]
    await friends(a, b, nb, na)
    const cid = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)).json.id
    const start = (await api(s.base, 'GET', '/api/v2/events', undefined, b)).json.cursor
    const t0 = Date.now()
    const waiting = api(s.base, 'GET', `/api/v2/events?after=${start}`, undefined, b)
    await new Promise((r) => setTimeout(r, 300))
    await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'тук' }, a)
    const got = await waiting
    expect(Date.now() - t0).toBeLessThan(5000)
    expect(got.json.events.map((e: any) => e.type)).toEqual(['message.new'])
    expect(got.json.events[0].data.message).toMatchObject({ author: na, body: 'тук' })
    const quiet = await api(s.base, 'GET', `/api/v2/events?after=${got.json.cursor}&wait=0`, undefined, b)
    expect(quiet.json.events).toEqual([])
    expect((await api(s.base, 'GET', '/api/v2/events?after=deadbeef.5&wait=0', undefined, b)).json.reset).toBe(true)
  })

  it('голо готово — событием участникам беседы (не опросом)', async () => {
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

  it('перенос на новый телефон: код со старого → новый токен, старый больше не действует, код одноразовый', async () => {
    const n = nick('ann')
    const old = await account(s.base, n)
    const code = (await api(s.base, 'POST', '/api/v2/me/transfer', undefined, old)).json.code
    expect(code).toMatch(/^[a-z0-9]{10}$/)
    expect((await api(s.base, 'POST', '/api/v2/accounts/claim', { code: 'zzzzzzzzzz' })).status).toBe(404)
    const got = await api(s.base, 'POST', '/api/v2/accounts/claim', { code })
    expect(got.status).toBe(200)
    expect(got.json.nick).toBe(n)
    expect((await api(s.base, 'GET', '/api/v2/me', undefined, got.json.token)).json.nick).toBe(n)
    expect((await api(s.base, 'GET', '/api/v2/me', undefined, old)).status, 'старый телефон вышел').toBe(401)
    expect((await api(s.base, 'POST', '/api/v2/accounts/claim', { code })).status, 'код второй раз').toBe(404)
  })

  it('удаление аккаунта: сообщения у всех — удалены, медиа и голо — физически, из друзей и групп — ушёл, ник свободен', async () => {
    const [na, nb, nc] = [nick('ann'), nick('bob'), nick('cat')]
    const [a, b, c] = [await account(s.base, na), await account(s.base, nb), await account(s.base, nc)]
    await friends(a, b, nb, na)
    await friends(a, c, nc, na)
    const dm = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)).json.id
    const g = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'group', title: 'G', nicks: [nb, nc] }, a)).json.id
    await api(s.base, 'POST', `/api/v2/conversations/${dm}/messages`, { kind: 'text', body: 'личное' }, a)
    const up = await upload(`${s.base}/api/v2/media`, { kind: 'video_note' }, { name: 'file', filename: 'n.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') }, a)
    await api(s.base, 'POST', `/api/v2/conversations/${g}/messages`, { kind: 'video_note', media_id: up.json.media_id }, a)
    const h = await holo(a)
    expect((await api(s.base, 'DELETE', '/api/v2/me', {}, a)).json.code, 'без подтверждения').toBe('confirm')
    expect((await api(s.base, 'DELETE', '/api/v2/me', { confirm: true }, a)).status).toBe(204)
    expect((await api(s.base, 'GET', '/api/v2/me', undefined, a)).status).toBe(401)
    const msgs = (await api(s.base, 'GET', `/api/v2/conversations/${dm}/messages`, undefined, b)).json.messages
    expect(msgs[0]).toMatchObject({ deleted: true })
    expect(msgs[0].body).toBeUndefined()
    expect((await api(s.base, 'GET', `/api/v2/media/${up.json.media_id}`, undefined, b)).status, 'медиа удалено').toBe(404)
    expect((await api(s.base, 'GET', `/api/v1/bundles/${h.token}/manifest.json`)).status, 'голо удалено').toBe(404)
    expect((await api(s.base, 'GET', `/api/v2/conversations/${g}`, undefined, b)).json.members.map((m: any) => m.nick).sort()).toEqual([nb, nc].sort())
    expect((await api(s.base, 'GET', '/api/v2/friends', undefined, b)).json.friends).toEqual([])
    expect((await api(s.base, 'GET', `/api/v2/users/${na}`)).status).toBe(404)
    const again = (await api(s.base, 'POST', '/api/v2/accounts', {})).json.token
    expect((await api(s.base, 'PATCH', '/api/v2/me', { nick: na }, again)).status, 'ник свободен').toBe(200)
  }, 120000)

  it('жалоба на сообщение → администратор: удалить и заблокировать; заблокированный не входит и не находится', async () => {
    const [na, nb] = [nick('ann'), nick('bob')]
    const [a, b] = [await account(s.base, na), await account(s.base, nb)]
    await friends(a, b, nb, na)
    const cid = (await api(s.base, 'POST', '/api/v2/conversations', { kind: 'direct', nick: nb }, a)).json.id
    const m = (await api(s.base, 'POST', `/api/v2/conversations/${cid}/messages`, { kind: 'text', body: 'гадость' }, b)).json
    const stranger = await account(s.base, nick('eve'))
    expect((await api(s.base, 'POST', '/api/v2/reports', { reason: 'abuse', conversation_id: cid, message_id: m.id }, stranger)).status, 'чужая беседа').toBe(404)
    expect((await api(s.base, 'POST', '/api/v2/reports', { reason: 'bad', nick: nb }, a)).status).toBe(422)
    const rep = await api(s.base, 'POST', '/api/v2/reports', { reason: 'abuse', comment: 'оскорбляет', conversation_id: cid, message_id: m.id }, a)
    expect(rep.status).toBe(201)
    expect((await api(s.base, 'GET', '/api/v2/admin/reports', undefined, 'x'.repeat(29))).status).toBe(401)
    const list = (await api(s.base, 'GET', '/api/v2/admin/reports', undefined, ADMIN)).json.reports
    const mine = list.find((r: any) => r.id === rep.json.id)
    expect(mine).toMatchObject({ target_nick: nb, reporter_nick: na, reason: 'abuse', message: { body: 'гадость' } })
    expect((await api(s.base, 'POST', `/api/v2/admin/reports/${rep.json.id}`, { action: 'ban' }, ADMIN)).json.status).toBe('banned')
    expect((await api(s.base, 'GET', '/api/v2/me', undefined, b)).status, 'заблокированный не входит').toBe(401)
    expect((await api(s.base, 'GET', `/api/v2/conversations/${cid}/messages`, undefined, a)).json.messages[0].deleted).toBe(true)
    expect((await api(s.base, 'POST', '/api/v2/friends', { nick: nb }, stranger)).status, 'не находится').toBe(404)
  })
})

describe('сроки жизни: одноразовое в беседе', () => {
  const rec = (p: Partial<MessageRecord>) => ({ id: 'm', created_at: '2026-10-10T00:00:00Z', lifetime: 'once', ...p }) as MessageRecord
  const t = (iso: string) => Date.parse(iso)
  it('живёт, пока не посмотрели все получатели, и час после последнего', () => {
    const base = { audience: ['a', 'b'] }
    expect(expiresAt(rec({ ...base }))).toBe(t('2026-10-10T00:00:00Z') + LIFE.onceUnviewed)
    expect(expiresAt(rec({ ...base, viewers: { a: '2026-10-10T01:00:00Z' } }))).toBe(t('2026-10-10T00:00:00Z') + LIFE.onceUnviewed)
    expect(expiresAt(rec({ ...base, viewers: { a: '2026-10-10T01:00:00Z', b: '2026-10-10T05:00:00Z' } }))).toBe(t('2026-10-10T05:00:00Z') + LIFE.onceAfterView)
  })
})
