// Аккаунты (docs/mobile/03-data-model.md): анонимный аккаунт на устройство + ник, по которому добавляют в друзья.
// Хранилище — JSON-файлы, как у сообщений (Store); интерфейс узкий, чтобы переезд на Postgres (docs/mobile/02)
// менял только этот файл. Токен на диске не хранится — только его SHA-256.
import { mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

export interface Account {
  id: string
  /** ник — нижним регистром, a-z 0-9 _ . (3–20) */
  nick?: string
  token_sha256: string
  referral_code: string
  referred_by?: string
  /** приглашённый «состоялся» (отправил первое сообщение) — бонус за него выдан; второй раз не выдаётся */
  referral_rewarded?: boolean
  created_at: string
}

export const NICK_RE = /^[a-z0-9_.]{3,20}$/
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const newToken = () => randomBytes(32).toString('base64url')
// код без похожих символов (0/O, 1/l/I) — его диктуют и набирают руками
const CODE_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz'
const newCode = () => Array.from(randomBytes(8), (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('')

export class Accounts {
  readonly dir: string
  private byTokenHash = new Map<string, string>()
  private byNickMap = new Map<string, string>()
  private byCode = new Map<string, string>()

  constructor(root: string) {
    this.dir = join(root, 'accounts')
    mkdirSync(this.dir, { recursive: true })
    for (const f of readdirSync(this.dir)) {
      if (!f.endsWith('.json')) continue
      const a = this.read(f.slice(0, -5))
      if (a) this.index(a)
    }
  }

  private path(id: string) { return join(this.dir, `${id}.json`) }
  private index(a: Account) {
    this.byTokenHash.set(a.token_sha256, a.id)
    this.byCode.set(a.referral_code, a.id)
    if (a.nick) this.byNickMap.set(a.nick, a.id)
  }
  private write(a: Account) {
    const tmp = this.path(a.id) + '.tmp'
    writeFileSync(tmp, JSON.stringify(a, null, 2))
    renameSync(tmp, this.path(a.id))
    this.index(a)
  }

  read(id: string): Account | undefined {
    if (!/^a_[0-9a-f]{16}$/.test(id) || !existsSync(this.path(id))) return undefined
    try { return JSON.parse(readFileSync(this.path(id), 'utf8')) } catch { return undefined }
  }

  create(referredBy?: string): { account: Account; token: string } {
    const token = newToken()
    let code = newCode()
    while (this.byCode.has(code)) code = newCode()
    const account: Account = { id: `a_${randomBytes(8).toString('hex')}`, token_sha256: sha(token), referral_code: code, created_at: new Date().toISOString(), ...(referredBy ? { referred_by: referredBy } : {}) }
    this.write(account)
    return { account, token }
  }

  /** Аккаунт по токену из Authorization: Bearer; сравнение хешей — без утечки по времени */
  byToken(token: string | undefined): Account | undefined {
    if (!token || token.length < 32 || token.length > 128) return undefined
    const h = sha(token)
    const id = this.byTokenHash.get(h)
    const a = id ? this.read(id) : undefined
    if (!a) return undefined
    return timingSafeEqual(Buffer.from(a.token_sha256), Buffer.from(h)) ? a : undefined
  }

  byNick(nick: string) { const id = this.byNickMap.get(nick.toLowerCase()); return id ? this.read(id) : undefined }
  byReferralCode(code: string) { const id = this.byCode.get(code.toLowerCase()); return id ? this.read(id) : undefined }

  /** Ник: нижний регистр, уникален. 'taken' — занят другим, 'invalid' — не по правилам */
  setNick(id: string, raw: string): 'ok' | 'taken' | 'invalid' {
    const nick = String(raw).trim().toLowerCase()
    if (!NICK_RE.test(nick)) return 'invalid'
    const other = this.byNickMap.get(nick)
    if (other && other !== id) return 'taken'
    const a = this.read(id)
    if (!a) return 'invalid'
    if (a.nick && a.nick !== nick) this.byNickMap.delete(a.nick)
    this.write({ ...a, nick })
    return 'ok'
  }

  /** Сколько приглашённых этого уже принесли бонус — за всё время, лимит */
  rewardedCount(id: string) {
    let n = 0
    for (const f of readdirSync(this.dir)) {
      const a = f.endsWith('.json') ? this.read(f.slice(0, -5)) : undefined
      if (a?.referred_by === id && a.referral_rewarded) n++
    }
    return n
  }

  markRewarded(id: string) {
    const a = this.read(id)
    if (a) this.write({ ...a, referral_rewarded: true })
  }
}
