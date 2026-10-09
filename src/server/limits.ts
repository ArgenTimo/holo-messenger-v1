// Лимиты по адресу (docs/09-security.md): без аккаунтов единственная опора — адрес. Сервис открыт в интернет
// (ngrok) и тяжело считает на GPU. Адреса — только в памяти: на диск не пишутся (их нет и в записях сообщений).
import { isIP } from 'node:net'

const strip = (a: string) => a.replace(/^::ffff:/, '')
const LOOPBACK = (a: string) => a === '::1' || a.startsWith('127.')

/**
 * Адрес клиента. За локальным ngrok соединение приходит с 127.0.0.1, а настоящий адрес — последний
 * в X-Forwarded-For (его дописывает агент ngrok; всё левее мог прислать сам клиент). Остальным X-Forwarded-For не верим.
 */
export function clientAddress(remote: string | undefined, xff: string | undefined): string {
  const r = strip(remote ?? '')
  if (LOOPBACK(r) && xff !== undefined) {
    const last = strip(xff.split(',').pop()!.trim())
    // Заголовок есть, а адрес в нём негодный или «свой» — это не локальный запрос, а туннель с непонятным
    // клиентом: без лимитов его не выпускаем (раньше откатывались к 127.0.0.1 → «своя сеть»)
    return isIP(last) && !isPrivateAddress(last) ? last : TUNNEL_UNKNOWN
  }
  return r
}

/** Клиент туннеля без внятного адреса: один общий ключ, лимитируется */
export const TUNNEL_UNKNOWN = 'tunnel:unknown'

/**
 * Ключ лимита. IPv6 — по блоку /64: провайдеры выдают абоненту целый блок (миллиарды адресов),
 * иначе каждая смена адреса давала бы новый лимит.
 */
export function limitKey(addr: string): string {
  if (isIP(addr) !== 6) return addr
  const [head, tail = ''] = addr.toLowerCase().split('::')
  const h = head ? head.split(':') : []
  const t = tail ? tail.split(':') : []
  const full = addr.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h
  return `${full.slice(0, 4).map((x) => x.padStart(4, '0')).join(':')}::/64`
}

/** Своя сеть: сам компьютер, домашний Wi-Fi, локальные IPv6 */
export function isPrivateAddress(a: string): boolean {
  const x = strip(a).toLowerCase()
  if (!isIP(x)) return false
  if (LOOPBACK(x)) return true
  const m = x.match(/^(\d+)\.(\d+)\./)
  if (m) {
    const [o1, o2] = [Number(m[1]), Number(m[2])]
    return o1 === 10 || (o1 === 172 && o2 >= 16 && o2 <= 31) || (o1 === 192 && o2 === 168) || (o1 === 169 && o2 === 254)
  }
  return /^f[cd][0-9a-f]{2}:/.test(x) || /^fe[89ab][0-9a-f]:/.test(x)
}

const HOUR = 3600_000, DAY = 24 * HOUR

/** Скользящие окна «в час» и «в сутки» на адрес */
export class RateLimiter {
  private hits = new Map<string, number[]>()
  constructor(private max: { hour: number; day: number }) {}

  /** Проверить, не засчитывая: до приёма файла — чтобы не принимать 60 МБ от того, кому всё равно откажем */
  peek(key: string, now = Date.now()): { ok: boolean; retryAfterS: number } {
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < DAY)
    const inHour = list.filter((t) => now - t < HOUR)
    let wait = 0
    if (inHour.length >= this.max.hour) wait = Math.max(wait, inHour[inHour.length - this.max.hour] + HOUR - now)
    if (list.length >= this.max.day) wait = Math.max(wait, list[list.length - this.max.day] + DAY - now)
    return wait > 0 ? { ok: false, retryAfterS: Math.ceil(wait / 1000) } : { ok: true, retryAfterS: 0 }
  }

  /** Засчитать попытку; нельзя — сколько ждать, с */
  take(key: string, now = Date.now()): { ok: boolean; retryAfterS: number } {
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < DAY)
    const inHour = list.filter((t) => now - t < HOUR)
    let wait = 0
    if (inHour.length >= this.max.hour) wait = Math.max(wait, inHour[inHour.length - this.max.hour] + HOUR - now)
    if (list.length >= this.max.day) wait = Math.max(wait, list[list.length - this.max.day] + DAY - now)
    if (wait > 0) { this.hits.set(key, list); return { ok: false, retryAfterS: Math.ceil(wait / 1000) } }
    list.push(now)
    this.hits.set(key, list)
    // старые адреса не копятся
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (!v.some((t) => now - t < DAY)) this.hits.delete(k)
    return { ok: true, retryAfterS: 0 }
  }
}
