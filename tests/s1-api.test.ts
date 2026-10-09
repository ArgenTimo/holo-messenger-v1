import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { PNG } from 'pngjs'
import jsQR from 'jsqr'
import { startServer, postForm, get, getJson, waitStatus, lanAddress, type RunningServer } from './helpers/server'
import { PRESETS } from '../src/shared/effects'

const video = (f = 'short.webm', type = 'video/webm') => ({ name: 'video', filename: f, type, data: readFileSync(`fixtures/${f}`) })
const fields = (over: Record<string, string> = {}) => ({
  mode: 'flat', effect_id: 'hologram_classic', effect: JSON.stringify(PRESETS.hologram_classic), lifetime: 'days_7', height_m: '0.42', ...over,
})
const TOKEN = /^[2-9A-HJ-NP-Za-km-z]{12}$/ // без 0 O l 1 I

describe('S1 API', () => {
  const servers: RunningServer[] = []
  const start = async (env: Record<string, string> = {}) => { const s = await startServer(env); servers.push(s); return s }
  afterEach(async () => { await Promise.all(servers.splice(0).map((s) => s.stop())) })

  it('A2: ссылка приходит сразу, даже если воркер медленный; ссылка и QR — на адрес сети', async () => {
    const s = await start({ HOLO_WORKER_DELAY_MS: '4000' })
    const r = await postForm(`${s.base}/api/v1/messages`, fields(), video())
    expect(r.status).toBe(202)
    expect(r.ms).toBeLessThan(1500)
    expect(r.json.status).toBe('queued')
    expect(r.json.id).toMatch(/^m_[0-9a-f]{16}$/)
    expect(r.json.token).toMatch(TOKEN)
    expect(r.json.url).toBe(`https://${lanAddress()}:${new URL(s.base).port}/m/${r.json.token}`)
    expect(r.json.qr_url).toBe(`/api/v1/messages/${r.json.id}/qr`)
    expect(typeof r.json.delete_key).toBe('string')

    const qr = await get(s.base + r.json.qr_url)
    expect(qr.status).toBe(200)
    expect(qr.headers['content-type']).toBe('image/png')
    const png = PNG.sync.read(qr.body)
    expect([png.width, png.height]).toEqual([512, 512])
    expect(jsQR(new Uint8ClampedArray(png.data), png.width, png.height)?.data).toBe(r.json.url)
  })

  it('A3: статус проходит queued → processing → ready, бандл скачивается', async () => {
    const s = await start({ HOLO_WORKER_DELAY_MS: '500' })
    const r = await postForm(`${s.base}/api/v1/messages`, fields(), video())
    const { seen, last } = await waitStatus(s.base, r.json.id, (j) => j.status === 'ready' || j.status === 'failed')
    // queued виден в ответе 202; очередь пустая, так что дальше он может проскочить быстрее опроса
    expect([r.json.status, ...seen].filter((x, i, a) => a[i - 1] !== x)).toEqual(['queued', 'processing', 'ready'])
    expect(last.progress).toBe(1)

    const m = await getJson(`${s.base}/api/v1/bundles/${r.json.token}/manifest.json`)
    expect(m.status).toBe(200)
    expect(m.json.mode).toBe('flat')
    expect(m.headers['cache-control']).toBe('max-age=3600')
    expect(m.headers.etag).toBeTruthy()
    const atlasUrl = new URL(m.json.atlas.url, `${s.base}/api/v1/bundles/${r.json.token}/manifest.json`).href
    const part = await get(atlasUrl, { Range: 'bytes=0-1023' })
    expect(part.status).toBe(206)
    expect(part.body.length).toBe(1024)
    expect(part.headers['content-type']).toBe('video/mp4')
  }, 60000)

  it('A3: воркер упал посреди обработки — failed с причиной, а не вечный processing', async () => {
    const s = await start()
    const r = await postForm(`${s.base}/api/v1/messages`, fields(), video('long.webm'))
    await waitStatus(s.base, r.json.id, (j) => j.status === 'processing')
    await new Promise((res) => setTimeout(res, 300))
    execSync(`pkill -f "[f]fmpeg.*${s.storage}" || true`)
    const { last } = await waitStatus(s.base, r.json.id, (j) => j.status !== 'processing' && j.status !== 'queued')
    expect(last.status).toBe('failed')
    expect(typeof last.reason).toBe('string')
    expect(last.reason).not.toMatch(/at .*\.ts:\d+/) // строка для человека, не стектрейс
  }, 60000)

  // docs/11 A3: «статус обязан стать failed, а не зависнуть в processing». С 2026-10-09 (машина падала несколько раз
  // за день) отправленное сообщение после сбоя доделывается — один раз; повторный сбой на нём — failed.
  // Не зависает ни в одном случае. Расхождение с буквой A3 — в журнале, требует подтверждения.
  it('A3: сервер умер посреди обработки — после рестарта не висит: доделывается; умер снова — failed', async () => {
    const s = await start({ HOLO_WORKER_DELAY_MS: '5000' })
    const r = await postForm(`${s.base}/api/v1/messages`, fields(), video())
    await waitStatus(s.base, r.json.id, (j) => j.status === 'processing')
    await s.stop()
    const s2 = await start({ HOLO_STORAGE: s.storage, HOLO_WORKER_DELAY_MS: '5000' })
    await waitStatus(s2.base, r.json.id, (j) => j.status === 'processing', 20000) // снова в работе, не «processing» навечно
    await s2.stop() // и снова сбой посреди обработки
    const s3 = await start({ HOLO_STORAGE: s.storage })
    const { json } = await getJson(`${s3.base}/api/v1/messages/${r.json.id}/status`)
    expect(json.status).toBe('failed')
    expect(json.reason_code).toBe('interrupted')
  }, 90000)

  it('пока не готово, манифест не отдаётся: 409 со статусом', async () => {
    const s = await start({ HOLO_WORKER_DELAY_MS: '4000' })
    const r = await postForm(`${s.base}/api/v1/messages`, fields(), video())
    const m = await getJson(`${s.base}/api/v1/bundles/${r.json.token}/manifest.json`)
    expect(m.status).toBe(409)
    expect(['queued', 'processing']).toContain(m.json.status)
    expect((await get(`${s.base}/api/v1/bundles/XXXXXXXXXXXX/manifest.json`)).status).toBe(404)
  })

  it('/m/:token — HTML с noindex, токен внутри', async () => {
    const s = await start({ HOLO_WORKER_DELAY_MS: '4000' })
    const r = await postForm(`${s.base}/api/v1/messages`, fields(), video())
    const page = await get(`${s.base}/m/${r.json.token}`)
    expect(page.status).toBe(200)
    expect(page.headers['content-type']).toMatch(/text\/html/)
    expect(page.headers['x-robots-tag']).toBe('noindex')
    const html = page.body.toString()
    expect(html).toContain('<meta name="robots" content="noindex">')
    expect(html).toContain(r.json.token)
    expect((await get(`${s.base}/m/XXXXXXXXXXXX`)).status).toBe(404)
  })

  it('D5 / 415: .exe, переименованный в .mp4, отвергается по содержимому', async () => {
    const s = await start()
    const fake = { name: 'video', filename: 'clip.mp4', type: 'video/mp4', data: Buffer.concat([Buffer.from('MZ\x90\x00'), Buffer.alloc(4096, 7)]) }
    const r = await postForm(`${s.base}/api/v1/messages`, fields(), fake)
    expect(r.status).toBe(415)
  })

  it('413: файл больше лимита', async () => {
    const s = await start({ HOLO_MAX_UPLOAD_MB: '1' })
    const r = await postForm(`${s.base}/api/v1/messages`, fields(), video('long.webm'))
    expect(r.status === 413 || r.status === -1).toBe(true)
  })

  it('422: параметры не прошли валидацию — список ошибок', async () => {
    const s = await start()
    const bad = await postForm(`${s.base}/api/v1/messages`, fields({
      mode: 'cubist', effect_id: 'nope', lifetime: 'forever', height_m: '1.7',
      effect: JSON.stringify({ ...PRESETS.hologram_classic, flicker: 5, evil: 1 }),
    }), video())
    expect(bad.status).toBe(422)
    const errs = bad.json.errors.join('\n')
    for (const f of ['mode', 'effect_id', 'lifetime', 'height_m', 'effect.flicker', 'effect.evil']) expect(errs).toContain(f)
    const noVideo = await postForm(`${s.base}/api/v1/messages`, fields())
    expect(noVideo.status).toBe(422)
  })
})
