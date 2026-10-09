import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync, mkdirSync, mkdtempSync, copyFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { startServer, postForm, getJson, waitStatus, type RunningServer } from './helpers/server'
import { PRESETS } from '../src/shared/effects'
import { QUALITIES, QUALITY } from '../src/shared/quality'
import { SapiensDepth, hasWeights, RVM_WEIGHTS } from '../src/worker/models'

const video = () => ({ name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
const fields = (over: Record<string, string> = {}) => ({ mode: 'volumetric', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7', ...over })

// Качество объёма (эксперимент): крупнее модель глубины, чаще опорные кадры, плотнее сетка — дольше считать.
describe('качество объёма', () => {
  const servers: RunningServer[] = []
  const start = async (env: Record<string, string> = {}) => { const s = await startServer(env); servers.push(s); return s }
  afterEach(async () => { await Promise.all(servers.splice(0).map((s) => s.stop())) })

  it('три уровня, от обычного к максимуму: сетка плотнее, бюджет больше', () => {
    expect(QUALITIES).toEqual(['standard', 'high', 'max'])
    const g = QUALITIES.map((q) => QUALITY[q].grid[0] * QUALITY[q].grid[1])
    expect(g[0]).toBeLessThan(g[1]); expect(g[1]).toBeLessThan(g[2])
    expect(QUALITY.standard.grid).toEqual([128, 228]) // по умолчанию — как было
  })

  it('quality уходит в манифест плотностью сетки; без поля — обычное', async () => {
    // веса для теста — пустышки: сервер проверяет только их наличие, считать будет заглушка
    const w = mkdtempSync(join(mkdirSync('tests/.tmp', { recursive: true }) ?? 'tests/.tmp', 'w-'))
    for (const q of QUALITIES) writeFileSync(join(w, QUALITY[q].weights), '')
    const s = await start({ HOLO_WEIGHTS: w })
    const r = await postForm(`${s.base}/api/v1/messages`, fields({ quality: 'high' }), video())
    expect(r.status).toBe(202)
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready')
    const m = (await getJson(`${s.base}/api/v1/bundles/${r.json.token}/manifest.json`)).json
    expect([m.geometry.grid_w, m.geometry.grid_h]).toEqual(QUALITY.high.grid)
    const plain = await postForm(`${s.base}/api/v1/messages`, fields(), video())
    await waitStatus(s.base, plain.json.id, (j) => j.status === 'ready')
    const m2 = (await getJson(`${s.base}/api/v1/bundles/${plain.json.token}/manifest.json`)).json
    expect([m2.geometry.grid_w, m2.geometry.grid_h]).toEqual(QUALITY.standard.grid)
  })

  it('неизвестное качество, качество у плоского, качество без весов — 422', async () => {
    const s = await start({ HOLO_WEIGHTS: '/nonexistent' })
    for (const [over, re] of [[{ quality: 'ultra' }, /quality/], [{ mode: 'flat', quality: 'high' }, /объёмн/], [{ quality: 'max' }, /нет весов|недоступно/]] as const) {
      const r = await postForm(`${s.base}/api/v1/messages`, fields(over as Record<string, string>), video())
      expect(r.status, JSON.stringify(over)).toBe(422)
      expect(r.json.errors.join()).toMatch(re)
    }
  })

  it.skipIf(!hasWeights(RVM_WEIGHTS))('глубина получает веса и бюджет своего качества', async () => {
    const dir = mkdtempSync(join('tests/.tmp', 'q-'))
    const log = resolve(dir, 'env.log')
    writeFileSync(log, '')
    process.env.HOLO_PYTHON = resolve('tests/helpers/python-record-env.sh')
    process.env.RECORD_ENV_TO = log
    try {
      copyFileSync('fixtures/short.webm', join(dir, 's.webm'))
      await new SapiensDepth('max').estimate(
        { path: 'fixtures/short.webm', width: 512, height: 910, duration: 6, workDir: dir },
        { kind: 'video', path: join(dir, 'none.mkv') },
      ).catch(() => {})
    } finally {
      delete process.env.HOLO_PYTHON; delete process.env.RECORD_ENV_TO
    }
    const line = readFileSync(log, 'utf8').split('\n').find((l) => l.startsWith('depth'))
    expect(line).toContain(`HOLO_DEPTH_WEIGHTS=${QUALITY.max.weights}`)
    expect(line).toContain(`HOLO_DEPTH_BUDGET_PER_S=${QUALITY.max.budgetPerSec}`)
    expect(existsSync(log)).toBe(true)
  })
})
