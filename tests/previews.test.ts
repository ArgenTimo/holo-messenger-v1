import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { startServer, postForm, get, getJson, waitStatus, type RunningServer } from './helpers/server'
import { PRESETS } from '../src/shared/effects'

const video = () => ({ name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })

// Черновик: объём строится до отправки, отправка публикует тот же бандл без повторной обработки.
describe('черновики (превью объёма у отправителя)', () => {
  const servers: RunningServer[] = []
  const start = async () => { const s = await startServer(); servers.push(s); return s }
  afterEach(async () => { await Promise.all(servers.splice(0).map((s) => s.stop())) })

  it('черновик обрабатывается, его бандл отдаётся по id, прогресс виден', async () => {
    const s = await start()
    const r = await postForm(`${s.base}/api/v1/previews`, { mode: 'volumetric', height_m: '0.42' }, video())
    expect(r.status).toBe(202)
    expect(r.json.id).toMatch(/^m_[0-9a-f]{16}$/)
    expect(r.json.token).toBeUndefined() // ссылки у черновика нет
    const { seen } = await waitStatus(s.base, r.json.id, (j) => j.status === 'ready')
    expect(seen).toContain('ready')
    const m = await getJson(`${s.base}/api/v1/previews/${r.json.id}/manifest.json`)
    expect(m.status).toBe(200)
    expect(m.json.mode).toBe('volumetric')
    const part = await get(`${s.base}${m.json.atlas.url}`, { Range: 'bytes=0-99' })
    expect(part.status).toBe(206)
  })

  it('отправка по preview_id: ссылка сразу, эффект и высота — новые, повторной загрузки нет', async () => {
    const s = await start()
    const p = await postForm(`${s.base}/api/v1/previews`, { mode: 'volumetric' }, video())
    await waitStatus(s.base, p.json.id, (j) => j.status === 'ready')
    const r = await postForm(`${s.base}/api/v1/messages`, {
      preview_id: p.json.id, mode: 'volumetric', effect_id: 'demon', effect: JSON.stringify(PRESETS.demon), lifetime: 'days_7', height_m: '0.6',
    })
    expect(r.status).toBe(202)
    expect(r.json.id).toBe(p.json.id)
    expect(r.json.url).toMatch(/\/m\/[2-9A-HJ-NP-Za-km-z]{12}$/)
    expect(r.json.status).toBe('ready')
    const m = await getJson(`${s.base}/api/v1/bundles/${r.json.token}/manifest.json`)
    expect(m.json.effect.id).toBe('demon')
    expect(m.json.geometry.world_height_m).toBe(0.6)
    // рельеф — в пропорции к фигуре: черновик считался на 0,42 м, отправлен на 0,6 м
    const draft = JSON.parse(readFileSync(join(s.storage, 'bundles', p.json.id, 'manifest.json'), 'utf8'))
    expect(m.json.geometry.depth_scale).toBeCloseTo(draft.geometry.depth_scale * 0.6 / draft.geometry.world_height_m, 6)
    expect(readdirSync(join(s.storage, 'uploads'))).toEqual([])
    // после отправки по id черновика бандл не отдаётся — только по токену
    expect((await get(`${s.base}/api/v1/previews/${p.json.id}/manifest.json`)).status).toBe(404)
    // второй раз опубликовать тот же черновик нельзя
    const again = await postForm(`${s.base}/api/v1/messages`, {
      preview_id: p.json.id, mode: 'volumetric', effect_id: 'demon', effect: JSON.stringify(PRESETS.demon), lifetime: 'days_7',
    })
    expect(again.status).toBe(409)
  })

  it('черновик не открывается по ссылке получателя, пока не отправлен', async () => {
    const s = await start()
    const p = await postForm(`${s.base}/api/v1/previews`, { mode: 'volumetric' }, video())
    await waitStatus(s.base, p.json.id, (j) => j.status === 'ready')
    const rec = JSON.parse(readFileSync(join(s.storage, 'messages', `${p.json.id}.json`), 'utf8'))
    expect((await get(`${s.base}/api/v1/bundles/${rec.token}/manifest.json`)).status).toBe(404)
    expect((await get(`${s.base}/m/${rec.token}`)).status).toBe(404)
  })

  it('подъём над проектором: lift_m уходит в манифест, вне 0–0,5 — 422', async () => {
    const s = await start()
    const fields = { mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7', height_m: '0.6' }
    const r = await postForm(`${s.base}/api/v1/messages`, { ...fields, lift_m: '0.15' }, video())
    expect(r.status).toBe(202)
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready')
    const m = await getJson(`${s.base}/api/v1/bundles/${r.json.token}/manifest.json`)
    expect(m.json.geometry).toMatchObject({ world_height_m: 0.6, lift_m: 0.15 })
    const bad = await postForm(`${s.base}/api/v1/messages`, { ...fields, lift_m: '0.9' }, video())
    expect(bad.status).toBe(422)
    expect(bad.json.errors.join()).toMatch(/lift_m/)
    // без поля — 0: старые клиенты и старые сообщения
    const plain = await postForm(`${s.base}/api/v1/messages`, fields, video())
    await waitStatus(s.base, plain.json.id, (j) => j.status === 'ready')
    expect((await getJson(`${s.base}/api/v1/bundles/${plain.json.token}/manifest.json`)).json.geometry.lift_m).toBe(0)
  })

  it('кадр (frame_zoom 0..1) доходит до обработки; вне диапазона — 422', async () => {
    const s = await start()
    const p = await postForm(`${s.base}/api/v1/previews`, { mode: 'flat', frame_zoom: '0.7' }, video())
    expect(p.status).toBe(202)
    expect(JSON.parse(readFileSync(join(s.storage, 'messages', `${p.json.id}.json`), 'utf8')).frame_zoom).toBe(0.7)
    const m = await postForm(`${s.base}/api/v1/messages`, { mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7', frame_zoom: '1' }, video())
    expect(JSON.parse(readFileSync(join(s.storage, 'messages', `${m.json.id}.json`), 'utf8')).frame_zoom).toBe(1)
    const bad = await postForm(`${s.base}/api/v1/previews`, { mode: 'flat', frame_zoom: '1.5' }, video())
    expect(bad.status).toBe(422)
    expect(bad.json.errors.join()).toMatch(/frame_zoom/)
  })

  it('неизвестный или чужой режим preview_id — 422', async () => {
    const s = await start()
    const bad = await postForm(`${s.base}/api/v1/messages`, {
      preview_id: 'm_0000000000000000', mode: 'flat', effect_id: 'demon', effect: JSON.stringify(PRESETS.demon), lifetime: 'days_7',
    })
    expect(bad.status).toBe(422)
  })

  // «[api] Too many fields» в логе публичного сервера: плоское с формой — 11 полей, multer пускал 10 → 500
  it('плоское с формой и всеми полями студии принимается', async () => {
    const s = await start()
    const r = await postForm(`${s.base}/api/v1/messages`, {
      mode: 'flat', effect_id: 'demon', effect: JSON.stringify(PRESETS.demon), lifetime: 'days_7', height_m: '0.42', lift_m: '0.1',
      shape: 'heart', shape_x: '0.1', shape_y: '0', shape_zoom: '1.5', frame_zoom: '0',
    }, video())
    expect(r.status).toBe(202)
  })
})
