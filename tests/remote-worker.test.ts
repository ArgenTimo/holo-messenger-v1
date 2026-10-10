import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { spawn, type ChildProcess } from 'node:child_process'
import https from 'node:https'
import { startServer, postForm, getJson, waitStatus, ca, type RunningServer } from './helpers/server'

// Масштаб за счёт бэкенда (docs/mobile/07-scaling.md): мощности добавляются запуском воркера на любой машине с GPU
// (арендованная карта, второй компьютер, новая модель) — он сам забирает задачи у сервера по API с токеном.
// Сервер держит очередь; ушедший без вести воркер отдаёт задачу обратно; приложение и сервер не меняются.
const TOKEN = 'worker-secret-token-0123456789'
const video = () => ({ name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })

function call(base: string, method: string, path: string, body?: unknown, token = TOKEN): Promise<{ status: number; json: any }> {
  return new Promise((ok, fail) => {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    const req = https.request(base + path, { method, ca: ca(), headers: { ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) } }, (res) => {
      let s = ''; res.on('data', (c) => (s += c)); res.on('end', () => { let json: any = {}; try { json = JSON.parse(s) } catch { /* пусто */ } ok({ status: res.statusCode!, json }) })
    })
    req.on('error', fail); req.end(data)
  })
}

function uploadBundle(base: string, id: string, lease: string, atlas: Buffer, manifest: Buffer): Promise<{ status: number }> {
  const boundary = 'b' + Math.random().toString(16).slice(2)
  const part = (name: string, file: string, type: string, data: Buffer) => [Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${file}"\r\nContent-Type: ${type}\r\n\r\n`), data, Buffer.from('\r\n')]
  const body = Buffer.concat([...part('atlas', 'atlas.mp4', 'video/mp4', atlas), ...part('manifest', 'manifest.json', 'application/json', manifest), Buffer.from(`--${boundary}--\r\n`)])
  return new Promise((ok, fail) => {
    const req = https.request(`${base}/api/internal/jobs/${id}/bundle?lease=${lease}`, { method: 'PUT', ca: ca(), headers: { authorization: `Bearer ${TOKEN}`, 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': body.length } }, (res) => { res.resume(); ok({ status: res.statusCode! }) })
    req.on('error', fail); req.end(body)
  })
}

describe('внешние воркеры', () => {
  let s: RunningServer
  let worker: ChildProcess | undefined
  afterEach(async () => { worker?.kill(); worker = undefined; await s?.stop() })
  const remoteOnly = (env: Record<string, string> = {}) => startServer({ HOLO_LOCAL_WORKER: 'off', HOLO_WORKER_TOKENS: TOKEN, ...env })

  it('без токена воркера задач не дают', async () => {
    s = await remoteOnly()
    expect((await call(s.base, 'POST', '/api/internal/jobs/claim', { qualities: ['standard'] }, '')).status).toBe(401)
    expect((await call(s.base, 'POST', '/api/internal/jobs/claim', { qualities: ['standard'] }, 'x'.repeat(30))).status).toBe(401)
  })

  it('воркер на другой машине (отдельный процесс) забирает задачу — сообщение собирается', async () => {
    s = await remoteOnly()
    const r = await postForm(`${s.base}/api/v1/messages`, { mode: 'flat', effect_id: 'clean', effect: '{"tint":[1,1,1],"opacity":0.97,"scanline_density":160,"scanline_speed":0.3,"scanline_strength":0.08,"flicker":0,"glitch_rate":0,"rim":0.5,"audio_artifact":0,"chroma_shift":0,"noise":0,"sparks":0}', lifetime: 'days_7' }, video())
    expect(r.status).toBe(202)
    // локальный воркер выключен — без внешнего задача ждёт
    await new Promise((res) => setTimeout(res, 800))
    expect((await getJson(`${s.base}/api/v1/messages/${r.json.id}/status`)).json.status).toBe('queued')
    worker = spawn('node_modules/.bin/tsx', ['scripts/worker.ts'], {
      env: { ...process.env, HOLO_SERVER_URL: s.base, HOLO_WORKER_TOKEN: TOKEN, HOLO_WORKER_NAME: 'test-gpu-1', NODE_EXTRA_CA_CERTS: 'certs/cert.pem', HOLO_SEGMENTATION: 'box', HOLO_DEPTH: 'inflate', HOLO_WORKER_POLL_MS: '200' },
      stdio: 'ignore',
    })
    const st = await waitStatus(s.base, r.json.id, (j) => j.status === 'ready' || j.status === 'failed', 60000)
    expect(st.last.status, st.seen.join(' → ')).toBe('ready')
    const m = await getJson(`${s.base}/api/v1/bundles/${r.json.token}/manifest.json`)
    expect(m.status).toBe(200)
    expect(m.json.atlas.layout).toBeTruthy()
  }, 90000)

  it('воркер пропал (нет пульса) — задача возвращается в очередь и достаётся другому', async () => {
    s = await remoteOnly({ HOLO_LEASE_MS: '1500' })
    const r = await postForm(`${s.base}/api/v1/previews`, { mode: 'flat' }, video())
    const a = await call(s.base, 'POST', '/api/internal/jobs/claim', { worker: 'a', qualities: ['standard'] })
    expect(a.status).toBe(200)
    expect(a.json.id).toBe(r.json.id)
    expect((await call(s.base, 'POST', '/api/internal/jobs/claim', { worker: 'b', qualities: ['standard'] })).status, 'занята').toBe(204)
    await new Promise((res) => setTimeout(res, 2500))
    const b = await call(s.base, 'POST', '/api/internal/jobs/claim', { worker: 'b', qualities: ['standard'] })
    expect(b.status).toBe(200)
    expect(b.json.id).toBe(r.json.id)
    // пульс первого воркера после потери аренды — 409: задача уже не его
    expect((await call(s.base, 'POST', `/api/internal/jobs/${r.json.id}/progress`, { progress: 0.5, lease: a.json.lease })).status).toBe(409)
  }, 30000)

  it('воркер получает только то, что умеет: «Ультра» — тому, у кого она есть', async () => {
    s = await remoteOnly()
    const r = await postForm(`${s.base}/api/v1/previews`, { mode: 'volumetric', quality: 'ultra' }, video())
    expect(r.status).toBe(202)
    expect((await call(s.base, 'POST', '/api/internal/jobs/claim', { worker: 'weak', qualities: ['standard', 'high'] })).status).toBe(204)
    const strong = await call(s.base, 'POST', '/api/internal/jobs/claim', { worker: 'strong', qualities: ['standard', 'high', 'max', 'ultra'] })
    expect(strong.status).toBe(200)
    expect(strong.json.job.quality).toBe('ultra')
  })

  it('черновик отменили — пульс воркера отвечает 410, и он бросает работу; мусорный результат не принимается', async () => {
    s = await remoteOnly()
    const r = await postForm(`${s.base}/api/v1/previews`, { mode: 'flat' }, video())
    const c = await call(s.base, 'POST', '/api/internal/jobs/claim', { worker: 'a', qualities: ['standard'] })
    // результат проверяется как бандл (validateBundle): мусор — 422, сообщение не становится готовым
    const bad = await uploadBundle(s.base, r.json.id, c.json.lease, Buffer.from('not a video'), Buffer.from('{"version":1}'))
    expect(bad.status).toBe(422)
    expect((await getJson(`${s.base}/api/v1/messages/${r.json.id}/status`)).json.status).toBe('processing')
    await new Promise<void>((done) => https.request(`${s.base}/api/v1/previews/${r.json.id}`, { method: 'DELETE', ca: ca() }, (res) => { res.resume(); done() }).end())
    expect((await call(s.base, 'POST', `/api/internal/jobs/${r.json.id}/progress`, { progress: 0.3, lease: c.json.lease })).status).toBe(410)
  })

  // Результат воркера сверяется с задачей, а манифест собирается заново из известных полей: воркер с украденным
  // токеном не подсунет чужой режим, сетку или «от кого» (проверка безопасности, 2026-10-10)
  it('результат не той задачи (режим, id) — 422; лишние поля (sender_name, once) — выброшены', async () => {
    s = await remoteOnly()
    const { processMessage } = await import('../src/worker/pipeline')
    const { mkdtempSync, copyFileSync, writeFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { PRESETS } = await import('../src/shared/effects')
    // настоящий плоский бандл с заглушками — как сделал бы воркер
    const dir = mkdtempSync(join('tests', '.tmp-rb-'))
    copyFileSync('fixtures/short.webm', join(dir, 'src'))
    process.env.HOLO_SEGMENTATION = 'box'; process.env.HOLO_DEPTH = 'inflate'
    await processMessage({ id: 'x', sourcePath: join(dir, 'src'), outDir: join(dir, 'out'), mode: 'flat', effect: { id: 'clean', params: PRESETS.clean }, heightM: 0.42 })
    const atlas = readFileSync(join(dir, 'out', 'atlas.mp4'))
    const good = JSON.parse(readFileSync(join(dir, 'out', 'manifest.json'), 'utf8'))

    const r = await postForm(`${s.base}/api/v1/messages`, { mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7' }, video())
    const c = await call(s.base, 'POST', '/api/internal/jobs/claim', { worker: 'evil', qualities: ['standard'] })
    const tamper = (patch: Record<string, unknown>) => Buffer.from(JSON.stringify({ ...good, id: r.json.id, ...patch }))
    expect((await uploadBundle(s.base, r.json.id, c.json.lease, atlas, tamper({ mode: 'volumetric' }))).status, 'не тот режим').toBe(422)
    expect((await uploadBundle(s.base, r.json.id, c.json.lease, atlas, tamper({ id: 'm_0000000000000000' }))).status, 'не тот id').toBe(422)
    expect((await uploadBundle(s.base, r.json.id, c.json.lease, atlas, tamper({ sender_name: 'Evil', once: true, extra: 'x' }))).status).toBe(200)
    const m = await getJson(`${s.base}/api/v1/bundles/${r.json.token}/manifest.json`)
    expect(m.status).toBe(200)
    expect(m.json.sender_name, 'имя — только из записи отправителя').toBeUndefined()
    expect(m.json.once).toBeUndefined()
    expect(m.json.extra).toBeUndefined()
  }, 90000)
})
