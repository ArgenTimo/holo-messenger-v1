import { networkInterfaces } from 'node:os'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

export interface Config {
  port: number
  host: string
  publicBaseUrl: string
  tlsCert: string
  tlsKey: string
  segmentation: 'box' | 'mediapipe'
  depth: 'flat' | 'vda_small'
  moderation: 'off' | 'stub' | 'real'
  storage: string
  maxUploadMb: number
  workerDelayMs: number
}

function lanAddress(): string | undefined {
  const all = Object.values(networkInterfaces()).flat().filter((a) => a && a.family === 'IPv4' && !a.internal)
  return (all.find((a) => a!.address.startsWith('192.168.')) ?? all.find((a) => a!.address.startsWith('10.')))?.address
}

function oneOf<T extends string>(name: string, value: string, allowed: readonly T[]): T {
  if (!allowed.includes(value as T)) throw new Error(`${name}=${value}: допустимо ${allowed.join(' | ')}`)
  return value as T
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (existsSync('.env') && !env.HOLO_SKIP_DOTENV) process.loadEnvFile('.env')
  const port = Number(env.HOLO_PORT || 8443)
  let publicBaseUrl = env.HOLO_PUBLIC_BASE_URL || ''
  if (!publicBaseUrl) {
    const ip = lanAddress()
    if (!ip) throw new Error('HOLO_PUBLIC_BASE_URL не задан и адрес локальной сети не найден')
    publicBaseUrl = `https://${ip}:${port}`
  }
  publicBaseUrl = publicBaseUrl.replace(/\/+$/, '')
  const host = new URL(publicBaseUrl).hostname
  // Этот адрес попадает в ссылки и QR. localhost там ломает всё молча — см. docs/10-local-dev.md
  if (host === 'localhost' || host.startsWith('127.') || host === '0.0.0.0' || host === '[::1]') {
    throw new Error(`HOLO_PUBLIC_BASE_URL=${publicBaseUrl}: localhost не годится — этот адрес уходит в ссылки и QR`)
  }
  const segmentation = oneOf('HOLO_SEGMENTATION', env.HOLO_SEGMENTATION || 'box', ['box', 'mediapipe'] as const)
  const depth = oneOf('HOLO_DEPTH', env.HOLO_DEPTH || 'flat', ['flat', 'vda_small'] as const)
  if (segmentation !== 'box' || depth !== 'flat') throw new Error('настоящие модели — этап S5, сейчас доступны только box/flat')
  return {
    port,
    host: env.HOLO_HOST || '0.0.0.0',
    publicBaseUrl,
    tlsCert: resolve(env.HOLO_TLS_CERT || './certs/cert.pem'),
    tlsKey: resolve(env.HOLO_TLS_KEY || './certs/key.pem'),
    segmentation,
    depth,
    moderation: oneOf('HOLO_MODERATION', env.HOLO_MODERATION || 'off', ['off', 'stub', 'real'] as const),
    storage: resolve(env.HOLO_STORAGE || './.data'),
    maxUploadMb: Number(env.HOLO_MAX_UPLOAD_MB || 60),
    workerDelayMs: Number(env.HOLO_WORKER_DELAY_MS || 0),
  }
}
