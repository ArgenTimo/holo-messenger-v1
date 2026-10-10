// События для приложения (docs/mobile/04, «Реалтайм»): новое сообщение, прочитано, заявка в друзья…
// Долгий опрос: GET /api/v2/events?after=<курсор> отвечает сразу, если есть новое, иначе ждёт до 25 с.
// Работает через любой прокси и туннель (ngrok), без отдельного протокола; WebSocket — та же лента, позже.
// Лента в памяти процесса: после перезапуска курсор старый — ответ reset, клиент перечитывает беседы.
import { randomBytes } from 'node:crypto'

export interface HoloEvent { seq: number; type: string; data: Record<string, unknown> }

const KEEP = 200

export class EventBus {
  readonly boot = randomBytes(4).toString('hex')
  private seq = 0
  private feeds = new Map<string, HoloEvent[]>()
  private waiters = new Map<string, Set<() => void>>()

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

  /** События после курсора. reset — курсор от прошлого запуска или слишком старый: перечитать всё */
  since(account: string, cursor: string | undefined): { events: HoloEvent[]; reset: boolean } {
    const [boot, n] = (cursor ?? '').split('.')
    const feed = this.feeds.get(account) ?? []
    if (!cursor) return { events: [], reset: false }
    const after = Number(n)
    if (boot !== this.boot || !Number.isInteger(after) || after > this.seq) return { events: [], reset: true }
    // пропущенное уже вытеснено из ленты — тоже перечитать
    if (feed.length === KEEP && feed[0].seq > after + 1) return { events: [], reset: true }
    return { events: feed.filter((e) => e.seq > after), reset: false }
  }

  /** Ждать события аккаунта не дольше ms; отмена — если клиент ушёл */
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
