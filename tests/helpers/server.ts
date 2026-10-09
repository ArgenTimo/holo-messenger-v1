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
  throw new Error('нет адреса локальной сети')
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
    if (proc.exitCode !== null) throw new Error(`сервер вышел с кодом ${proc.exitCode}:\n${out}`)
    if (out.includes('listening')) break
    await new Promise((r) => setTimeout(r, 100))
  }
  if (!out.includes('listening')) {
    proc.kill()
    throw new Error(`сервер не поднялся за 15 с:\n${out}`)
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
