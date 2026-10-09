import { describe, it, expect, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import { startServer, get, lanAddress, type RunningServer } from './helpers/server'

// S0: /api/v1/health отвечает по HTTPS на адресе локальной сети, а не на localhost.
describe('S0 health', () => {
  let s: RunningServer | undefined
  afterAll(async () => { await s?.stop() })

  it('отвечает JSON по https://<адрес сети>, сертификат валиден для этого адреса', async () => {
    s = await startServer()
    const res = await get(`${s.base}/api/v1/health`)
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/application\/json/)
    const body = JSON.parse(res.body.toString())
    expect(body.ok).toBe(true)
    // адрес, который уйдёт в ссылки и QR, — адрес сети, не localhost
    expect(body.public_base_url).toBe(`https://${lanAddress()}:${new URL(s.base).port}`)
  }, 20000)

  it('сервер отказывается стартовать с HOLO_PUBLIC_BASE_URL на localhost', () => {
    const r = spawnSync('node_modules/.bin/tsx', ['src/server/index.ts'], {
      env: { ...process.env, HOLO_PORT: '18999', HOLO_PUBLIC_BASE_URL: 'https://localhost:8443', HOLO_EXIT_AFTER_CONFIG: '1' },
      encoding: 'utf8', timeout: 15000,
    })
    expect(r.status).not.toBe(0)
    expect(r.stdout + r.stderr).toMatch(/localhost/)
  }, 20000)
})
