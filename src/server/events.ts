// Events for the app (docs/mobile/04, "Realtime"): new message, read receipt, friend request…
// Long polling: GET /api/v2/events?after=<cursor> answers at once if there is something new, otherwise waits up to 25 s.
// Works through any proxy and tunnel (ngrok) without a separate protocol; WebSocket will carry the same feed later.
// The feed lives in process memory: after a restart the cursor is stale — the answer is reset and the client reloads its chats.
import { randomBytes } from 'node:crypto'

export interface HoloEvent { seq: number; type: string; data: Record<string, unknown> }

const KEEP = 200

export class EventBus {
  readonly boot = randomBytes(4).toString('hex')
  private seq = 0
  private feeds = new Map<string, HoloEvent[]>()
  private waiters = new Map<string, Set<() => void>>()
  private seen = new Map<string, number>()

  /** The account asked for events — it is online for a while (between two long polls there is a short gap) */
  touch(account: string, now = Date.now()) { this.seen.set(account, now) }
  /** Online: a long poll is in flight or was answered less than 35 s ago. Offline ones get pushes instead */
  online(account: string, now = Date.now()) { return this.waiters.has(account) || now - (this.seen.get(account) ?? 0) < 35_000 }

  emit(accounts: Iterable<string>, type: string, data: Record<string, unknown>) {
    const seq = ++this.seq
    for (const a of new Set(accounts)) {
      const feed = this.feeds.get(a) ?? []
      feed.push({ seq, type, data })
      if (feed.length > KEEP) feed.splice(0, feed.length - KEEP)
      this.feeds.set(a, feed)
      for (const wake of this.waiters.get(a) ?? []) wake()
    }
  }

  cursor(seq = this.seq) { return `${this.boot}.${seq}` }

  /** Events after the cursor. reset — the cursor is from a previous run or too old: reload everything */
  since(account: string, cursor: string | undefined): { events: HoloEvent[]; reset: boolean } {
    const [boot, n] = (cursor ?? '').split('.')
    const feed = this.feeds.get(account) ?? []
    if (!cursor) return { events: [], reset: false }
    const after = Number(n)
    if (boot !== this.boot || !Number.isInteger(after) || after > this.seq) return { events: [], reset: true }
    // missed events were already pushed out of the feed — reload as well
    if (feed.length === KEEP && feed[0].seq > after + 1) return { events: [], reset: true }
    return { events: feed.filter((e) => e.seq > after), reset: false }
  }

  /** Wait for an account event at most ms; cancelled when the client goes away */
  wait(account: string, ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((done) => {
      const set = this.waiters.get(account) ?? new Set()
      this.waiters.set(account, set)
      const finish = () => { clearTimeout(timer); set.delete(finish); if (!set.size) this.waiters.delete(account); done() }
      const timer = setTimeout(finish, ms)
      set.add(finish)
      signal.addEventListener('abort', finish, { once: true })
    })
  }
}
