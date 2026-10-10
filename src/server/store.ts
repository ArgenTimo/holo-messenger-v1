// Хранилище: одна запись JSON на сообщение + каталог бандла. Файлы на диске в HOLO_STORAGE (docs/10).
import { mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { Mode, Lifetime } from '../shared/manifest'
import type { Effect } from '../shared/effects'

export type Status = 'queued' | 'processing' | 'ready' | 'failed'

export interface MessageRecord {
  id: string
  token: string
  delete_key: string
  status: Status
  progress: number
  reason?: string
  /** код причины (reason.<код> в словарях интерфейса): текст — на языке человека */
  reason_code?: string
  mode: Mode
  effect: Effect
  lifetime: Lifetime
  height_m: number
  /** подъём над проектором, м */
  lift_m?: number
  /** форма плоского сообщения */
  shape?: import('../shared/manifest').Shape
  shape_view?: import('../shared/manifest').ShapeView
  /** кадр: 0 — весь, 1 — заполнение (обработка) */
  frame_zoom?: number
  /** качество объёма */
  quality?: import('../shared/quality').Quality
  /** что вырезается: голова, по пояс, целиком, предмет (shared/subject.ts); нет — auto */
  subject?: import('../shared/subject').Subject
  created_at: string
  views: number
  /** false — черновик отправителя: обрабатывается, но по ссылке не открывается. Нет поля — опубликовано. */
  published?: boolean
  /** когда отправлен (черновик публикуют позже, чем создали): от него считается срок days_7/days_30 */
  published_at?: string
  /** первый просмотр (выдача манифеста): once живёт час после него */
  first_viewed_at?: string
  /** бандл удалён по сроку; запись хранится ещё 90 дней для разбора жалоб (docs/09) */
  deleted_at?: string
  /** сколько раз обработку перезапускали после сбоя сервера */
  recovered?: number
  /** язык интерфейса отправителя: на нём карточка ссылки в мессенджере (получатель скорее всего говорит так же) */
  lang?: import('../shared/locales').Lang
  /** имя отправителя, если указал: «Голограмма от Анны» в карточке и на заставке */
  sender_name?: string
  /** аккаунт автора (отправлял с токеном): права и «once только для получателя» (docs/mobile) */
  author_account?: string
  /** одноразовое, отправленное в беседу: кто его получатели — каждый смотрит один раз, без аккаунта — нельзя */
  audience?: string[]
  /** беседа, куда отправлено одноразовое: вышедший из неё больше не смотрит */
  audience_chat?: string
  /** беседы, куда отправлено (событие «голо готово» — их участникам) */
  chats?: string[]
  /** первый просмотр каждым получателем из audience */
  viewers?: Record<string, string>
}

export class Store {
  readonly messagesDir: string
  readonly bundlesDir: string
  readonly uploadsDir: string
  private byToken = new Map<string, string>()

  constructor(readonly root: string) {
    this.messagesDir = join(root, 'messages')
    this.bundlesDir = join(root, 'bundles')
    this.uploadsDir = join(root, 'uploads')
    for (const d of [this.messagesDir, this.bundlesDir, this.uploadsDir]) mkdirSync(d, { recursive: true })
    for (const f of readdirSync(this.messagesDir)) {
      if (!f.endsWith('.json')) continue
      const r = this.read(f.slice(0, -5))
      if (r) this.byToken.set(r.token, r.id)
    }
  }

  private path(id: string) { return join(this.messagesDir, `${id}.json`) }

  read(id: string): MessageRecord | undefined {
    try { return JSON.parse(readFileSync(this.path(id), 'utf8')) } catch { return undefined }
  }

  /** Только опубликованные: черновик по токену не находится. */
  byTokenRead(token: string): MessageRecord | undefined {
    const id = this.byToken.get(token)
    const r = id ? this.read(id) : undefined
    return r && r.published !== false && !r.deleted_at ? r : undefined
  }

  tokenTaken(token: string) { return this.byToken.has(token) }

  write(r: MessageRecord) {
    const tmp = this.path(r.id) + '.tmp'
    writeFileSync(tmp, JSON.stringify(r, null, 2))
    renameSync(tmp, this.path(r.id)) // атомарно: запись либо старая, либо новая
    this.byToken.set(r.token, r.id)
  }

  update(id: string, patch: Partial<MessageRecord>): MessageRecord | undefined {
    const r = this.read(id)
    if (!r) return undefined
    const next = { ...r, ...patch }
    this.write(next)
    return next
  }

  bundleDir(id: string) { return join(this.bundlesDir, id) }
  sourcePath(id: string) { return join(this.uploadsDir, `${id}.src`) }

  all(): MessageRecord[] {
    return readdirSync(this.messagesDir).filter((f) => f.endsWith('.json')).map((f) => this.read(f.slice(0, -5))!).filter(Boolean)
  }

  hasBundle(id: string) { return existsSync(join(this.bundleDir(id), 'manifest.json')) }

  /** Файлы сообщения — бандл, рабочий каталог, исходник; физически (docs/09: «не отметка в базе») */
  purgeFiles(id: string) {
    for (const p of [this.bundleDir(id), `${this.bundleDir(id)}.work`, this.sourcePath(id)]) rmSync(p, { recursive: true, force: true })
  }

  /** Запись целиком (и её файлы) */
  remove(id: string) {
    const r = this.read(id)
    this.purgeFiles(id)
    rmSync(this.path(id), { force: true })
    if (r) this.byToken.delete(r.token)
  }
}
