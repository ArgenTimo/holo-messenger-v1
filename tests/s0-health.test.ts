import { describe, it, expect, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import { startServer, get, lanAddress, type RunningServer } from './helpers/server'

// S0: /api/v1/health answers over HTTPS on the local network address, not on localhost.
describe('S0 health', () => {
  let s: RunningServer | undefined
  afterAll(async () => { await s?.stop() })

  it('answers JSON at https://<network address>, the certificate is valid for that address', async () => {
    s = await startServer()
    const res = await get(`${s.base}/api/v1/health`)
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/application\/json/)
    const body = JSON.parse(res.body.toString())
    expect(body.ok).toBe(true)
    // the address that goes into links and QR codes is the network address, not localhost
    expect(body.public_base_url).toBe(`https://${lanAddress()}:${new URL(s.base).port}`)
  }, 20000)

  it('the server refuses to start with HOLO_PUBLIC_BASE_URL on localhost', () => {
    const r = spawnSync('node_modules/.bin/tsx', ['src/server/index.ts'], {
      env: { ...process.env, HOLO_PORT: '18999', HOLO_PUBLIC_BASE_URL: 'https://localhost:8443', HOLO_EXIT_AFTER_CONFIG: '1' },
      encoding: 'utf8', timeout: 15000,
    })
    expect(r.status).not.toBe(0)
    expect(r.stdout + r.stderr).toMatch(/localhost/)
  }, 20000)
})
