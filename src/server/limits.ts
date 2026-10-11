// Per-address limits (docs/09-security.md): without accounts the address is all we have. The service is open to the internet
// (ngrok) and does heavy GPU work. Addresses stay in memory only: never written to disk (not in message records either).
import { isIP } from 'node:net'

const strip = (a: string) => a.replace(/^::ffff:/, '')
const LOOPBACK = (a: string) => a === '::1' || a.startsWith('127.')

/**
 * Client address. Behind a local ngrok the connection comes from 127.0.0.1, and the real address is the last one
 * in X-Forwarded-For (appended by the ngrok agent; anything further left may come from the client). X-Forwarded-For is not trusted otherwise.
 */
export function clientAddress(remote: string | undefined, xff: string | undefined): string {
  const r = strip(remote ?? '')
  if (LOOPBACK(r) && xff !== undefined) {
    const last = strip(xff.split(',').pop()!.trim())
    // The header is present but its address is invalid or "local" — this is not a local request but a tunnel with an unclear
    // client: it does not get out without limits (we used to fall back to 127.0.0.1 → "local network")
    return isIP(last) && !isPrivateAddress(last) ? last : TUNNEL_UNKNOWN
  }
  return r
}

/** A tunnel client without a usable address: one shared key, rate limited */
export const TUNNEL_UNKNOWN = 'tunnel:unknown'

/**
 * Limit key. IPv6 — by /64 block: providers give a subscriber a whole block (billions of addresses),
 * otherwise every address change would give a fresh limit.
 */
export function limitKey(addr: string): string {
  if (isIP(addr) !== 6) return addr
  const [head, tail = ''] = addr.toLowerCase().split('::')
  const h = head ? head.split(':') : []
  const t = tail ? tail.split(':') : []
  const full = addr.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h
  return `${full.slice(0, 4).map((x) => x.padStart(4, '0')).join(':')}::/64`
}

/** Local network: this computer, home Wi-Fi, local IPv6 */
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

/** Sliding "per hour" and "per day" windows per address */
export class RateLimiter {
  private hits = new Map<string, number[]>()
  constructor(private max: { hour: number; day: number }) {}

  /** Check without counting: before accepting the file — so we don't take 60 MB from someone we'll refuse anyway */
  peek(key: string, now = Date.now()): { ok: boolean; retryAfterS: number } {
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < DAY)
    const inHour = list.filter((t) => now - t < HOUR)
    let wait = 0
    if (inHour.length >= this.max.hour) wait = Math.max(wait, inHour[inHour.length - this.max.hour] + HOUR - now)
    if (list.length >= this.max.day) wait = Math.max(wait, list[list.length - this.max.day] + DAY - now)
    return wait > 0 ? { ok: false, retryAfterS: Math.ceil(wait / 1000) } : { ok: true, retryAfterS: 0 }
  }

  /** Count an attempt; if not allowed — how long to wait, s */
  take(key: string, now = Date.now()): { ok: boolean; retryAfterS: number } {
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < DAY)
    const inHour = list.filter((t) => now - t < HOUR)
    let wait = 0
    if (inHour.length >= this.max.hour) wait = Math.max(wait, inHour[inHour.length - this.max.hour] + HOUR - now)
    if (list.length >= this.max.day) wait = Math.max(wait, list[list.length - this.max.day] + DAY - now)
    if (wait > 0) { this.hits.set(key, list); return { ok: false, retryAfterS: Math.ceil(wait / 1000) } }
    list.push(now)
    this.hits.set(key, list)
    // old addresses don't pile up
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (!v.some((t) => now - t < DAY)) this.hits.delete(k)
    return { ok: true, retryAfterS: 0 }
  }
}
