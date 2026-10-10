// Внешний воркер (docs/mobile/07-scaling.md): запускается на любой машине с GPU и сам берёт задачи у сервера.
// Добавить мощности = запустить ещё один такой процесс (арендованная видеокарта, второй компьютер, новая модель).
//
//   HOLO_SERVER_URL=https://сервер HOLO_WORKER_TOKEN=… [HOLO_WORKER_NAME=gpu-1] [HOLO_WORKER_QUALITIES=standard,high] \
//   npx tsx scripts/worker.ts
//
// Качества — какие умеет эта машина (по умолчанию — по весам в models/weights). Конвейер тот же, что у сервера.
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir, hostname } from 'node:os'
import { processMessage } from '../src/worker/pipeline'
import { availableQualities } from '../src/worker/models'
import { isQuality, type Quality } from '../src/shared/quality'
import { isSubject, type Subject } from '../src/shared/subject'

const SERVER = (process.env.HOLO_SERVER_URL ?? '').replace(/\/$/, '')
const TOKEN = process.env.HOLO_WORKER_TOKEN ?? ''
const NAME = process.env.HOLO_WORKER_NAME ?? hostname()
const POLL_MS = Number(process.env.HOLO_WORKER_POLL_MS || 3000)
const QUALITIES: Quality[] = process.env.HOLO_WORKER_QUALITIES
  ? process.env.HOLO_WORKER_QUALITIES.split(',').map((s) => s.trim()).filter(isQuality)
  : (availableQualities().length ? availableQualities() : ['standard'])

if (!SERVER || !TOKEN) {
  console.error('нужны HOLO_SERVER_URL и HOLO_WORKER_TOKEN')
  process.exit(2)
}

const auth = { authorization: `Bearer ${TOKEN}` }
const post = (path: string, body: unknown) =>
  fetch(SERVER + path, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) })

interface Claim { id: string; lease: string; lease_ms: number; job: { mode: 'flat' | 'volumetric'; quality: Quality; frame_zoom: number; subject?: Subject; height_m: number; effect: never }; source: string }

async function runOne(c: Claim) {
  const dir = mkdtempSync(join(tmpdir(), 'holo-worker-'))
  const abort = new AbortController()
  let progress = 0
  // пульс: продлевает аренду; 410 — задачу отменили, 409 — аренду забрали — бросаем работу
  const beat = async () => {
    const r = await post(`/api/internal/jobs/${c.id}/progress`, { lease: c.lease, progress }).catch(() => undefined)
    if (r && (r.status === 410 || r.status === 409)) abort.abort()
  }
  const timer = setInterval(() => void beat(), Math.max(1000, Math.floor(c.lease_ms / 4)))
  try {
    const src = await fetch(SERVER + c.source, { headers: auth })
    if (!src.ok) throw new Error(`исходник: ${src.status}`)
    const sourcePath = join(dir, 'source')
    writeFileSync(sourcePath, Buffer.from(await src.arrayBuffer()))
    const outDir = join(dir, 'bundle')
    await processMessage(
      { id: c.id, sourcePath, outDir, mode: c.job.mode, effect: c.job.effect, heightM: c.job.height_m, quality: c.job.quality, frameZoom: c.job.frame_zoom, subject: isSubject(c.job.subject) ? c.job.subject : undefined, signal: abort.signal },
      (p) => { progress = p },
    )
    const form = new FormData()
    form.append('atlas', new Blob([readFileSync(join(outDir, 'atlas.mp4'))], { type: 'video/mp4' }), 'atlas.mp4')
    form.append('manifest', new Blob([readFileSync(join(outDir, 'manifest.json'))], { type: 'application/json' }), 'manifest.json')
    const up = await fetch(`${SERVER}/api/internal/jobs/${c.id}/bundle?lease=${c.lease}`, { method: 'PUT', headers: auth, body: form })
    console.log(`[worker ${NAME}] ${c.id}: ${up.ok ? 'готово' : `сервер не принял результат (${up.status})`}`)
  } catch (e) {
    if (abort.signal.aborted) console.log(`[worker ${NAME}] ${c.id}: отменено`)
    else {
      console.error(`[worker ${NAME}] ${c.id}: ${(e as Error).message}`)
      await post(`/api/internal/jobs/${c.id}/fail`, { lease: c.lease, message: (e as Error).message }).catch(() => {})
    }
  } finally {
    clearInterval(timer)
    rmSync(dir, { recursive: true, force: true })
  }
}

async function main() {
  console.log(`[worker ${NAME}] сервер ${SERVER}, качества: ${QUALITIES.join(', ')}`)
  for (;;) {
    const r = await post('/api/internal/jobs/claim', { worker: NAME, qualities: QUALITIES }).catch(() => undefined)
    if (r?.status === 200) { await runOne(await r.json() as Claim); continue }
    if (r?.status === 401) { console.error(`[worker ${NAME}] токен не принят`); process.exit(3) }
    await new Promise((res) => setTimeout(res, POLL_MS)) // нет задач или сервер недоступен — ждём
  }
}

void main()
