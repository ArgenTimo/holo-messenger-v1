import { spawn, type ChildProcess } from 'node:child_process'
import { networkInterfaces } from 'node:os'
import { readFileSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import https from 'node:https'

export function lanAddress(): string {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === 'IPv4' && !a.internal && /^(192\.168\.|10\.)/.test(a.address)) return a.address
    }
  }
  throw new Error('no local network address')
}

export const ca = () => readFileSync('certs/cert.pem')

export interface RunningServer {
  proc: ChildProcess
  base: string
  storage: string
  output: () => string
  stop: () => Promise<void>
}

export async function startServer(env: Record<string, string> = {}, port = 18443 + Math.floor(Math.random() * 1000)): Promise<RunningServer> {
  const storage = env.HOLO_STORAGE ?? mkdtempSync(join('tests', '.tmp-'))
  const proc = spawn('node_modules/.bin/tsx', ['src/server/index.ts'], {
    env: { ...process.env, HOLO_PORT: String(port), HOLO_STORAGE: storage, HOLO_PUBLIC_BASE_URL: '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  proc.stdout!.on('data', (d) => (out += d))
  proc.stderr!.on('data', (d) => (out += d))
  const base = `https://${lanAddress()}:${port}`
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`server exited with code ${proc.exitCode}:\n${out}`)
    if (out.includes('listening')) break
    await new Promise((r) => setTimeout(r, 100))
  }
  if (!out.includes('listening')) {
    proc.kill()
    throw new Error(`server did not start within 15 s:\n${out}`)
  }
  return {
    proc, base, storage, output: () => out,
    stop: () => new Promise((r) => { if (proc.exitCode !== null) return r(); proc.once('exit', () => r()); proc.kill() }),
  }
}

export function get(url: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: Record<string, any>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    https.get(url, { ca: ca(), headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }))
    }).on('error', reject)
  })
}

/** multipart/form-data POST without third-party libraries. */
export function postForm(url: string, fields: Record<string, string>, file?: { name: string; filename: string; type: string; data: Buffer }): Promise<{ status: number; ms: number; json: any; headers: Record<string, any> }> {
  const boundary = '----holo' + Math.random().toString(16).slice(2)
  const parts: Buffer[] = []
  for (const [k, v] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`))
  }
  if (file) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${file.name}"; filename="${file.filename}"\r\nContent-Type: ${file.type}\r\n\r\n`))
    parts.push(file.data, Buffer.from('\r\n'))
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`))
  const body = Buffer.concat(parts)
  const t0 = Date.now()
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: 'POST', ca: ca(), headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': body.length } }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString()
        let json: any
        try { json = JSON.parse(text) } catch { json = { raw: text } }
        resolve({ status: res.statusCode!, ms: Date.now() - t0, json, headers: res.headers })
      })
    })
    req.on('error', (e: any) => (e.code === 'EPIPE' || e.code === 'ECONNRESET') ? resolve({ status: -1, ms: Date.now() - t0, json: { error: e.code }, headers: {} }) : reject(e))
    req.end(body)
  })
}

export const getJson = async (url: string) => { const r = await get(url); return { ...r, json: JSON.parse(r.body.toString() || 'null') } }

export async function waitStatus(base: string, id: string, until: (s: any) => boolean, timeoutMs = 60000) {
  const seen: string[] = []
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const { json } = await getJson(`${base}/api/v1/messages/${id}/status`)
    if (seen[seen.length - 1] !== json.status) seen.push(json.status)
    if (until(json)) return { last: json, seen }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`status never reached, seen: ${seen.join(' → ')}`)
}
