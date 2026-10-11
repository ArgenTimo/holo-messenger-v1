import { resolveModels, hasWeights, RVM_WEIGHTS, SAPIENS_WEIGHTS, type SegmentationName, type DepthName } from '../worker/models'
import { networkInterfaces } from 'node:os'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

export interface Config {
  port: number
  host: string
  publicBaseUrl: string
  tlsCert: string
  tlsKey: string
  segmentation: SegmentationName
  depth: DepthName
  moderation: 'off' | 'stub' | 'real'
  storage: string
  maxUploadMb: number
  workerDelayMs: number
  /** tests only: delay before checking an uploaded video */
  acceptDelayMs: number
  /** per-address limits (docs/09); lan — whether to limit the local network too (off by default so local tests don't hit them) */
  limits: { hour: number; day: number; draftsHour: number; draftsDay: number; active: number; lan: boolean; ultraDay: number }
  /** Monetization (docs/mobile/06): on — locked qualities and effects are checked on the server; off — everything open (as before) */
  monetization: 'on' | 'off'
  /** purchase verification: fake — for development and tests; stores — App Store / Google Play (keys required) */
  storeVerifier: 'fake' | 'stores'
  /** admin token for grants and promo codes; empty — administration disabled */
  adminToken: string
  /** "sku:days" — bonus for both sides of a referral */
  referralGrant: string
  referralMax: number
  accountsPerHour: number
  /** addresses of the other HOLO products: "studio=https://…,viewer=https://…" (shared/ecosystem.ts); empty — all "soon" */
  ecosystem: string
  /** push delivery: log (development, <storage>/push.log) or stores (APNs/FCM; without keys — nothing is sent) */
  push: 'log' | 'stores'
  /** Workers (docs/mobile/07): local — in this process; external — by tokens from HOLO_WORKER_TOKENS */
  localWorker: boolean
  workerTokens: string[]
  /** lease of a job by an external worker without a heartbeat, ms */
  leaseMs: number
  /** stores and links into the app (docs/mobile/05): empty — nothing is shown on the web */
  app: { iosId: string; iosUrl: string; iosTeamId: string; iosBundle: string; androidPackage: string; androidUrl: string; androidSha256: string[] }
}

function lanAddress(): string | undefined {
  const all = Object.values(networkInterfaces()).flat().filter((a) => a && a.family === 'IPv4' && !a.internal)
  return (all.find((a) => a!.address.startsWith('192.168.')) ?? all.find((a) => a!.address.startsWith('10.')))?.address
}

function oneOf<T extends string>(name: string, value: string, allowed: readonly T[]): T {
  if (!allowed.includes(value as T)) throw new Error(`${name}=${value}: allowed ${allowed.join(' | ')}`)
  return value as T
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (existsSync('.env') && !env.HOLO_SKIP_DOTENV) process.loadEnvFile('.env')
  const port = Number(env.HOLO_PORT || 8443)
  let publicBaseUrl = env.HOLO_PUBLIC_BASE_URL || ''
  if (!publicBaseUrl) {
    const ip = lanAddress()
    if (!ip) throw new Error('HOLO_PUBLIC_BASE_URL is not set and no local network address was found')
    publicBaseUrl = `https://${ip}:${port}`
  }
  publicBaseUrl = publicBaseUrl.replace(/\/+$/, '')
  const host = new URL(publicBaseUrl).hostname
  // This address goes into links and QR codes. localhost there silently breaks everything — see docs/10-local-dev.md
  if (host === 'localhost' || host.startsWith('127.') || host === '0.0.0.0' || host === '[::1]') {
    throw new Error(`HOLO_PUBLIC_BASE_URL=${publicBaseUrl}: localhost will not do — this address goes into links and QR codes`)
  }
  // box/inflate — offline stubs; rvm/sapiens — demo models (weights in models/weights, NC/GPL licences).
  // Not set — the models, if their weights are present (resolveModels).
  const resolved = resolveModels(env)
  const segmentation = oneOf('HOLO_SEGMENTATION', resolved.segmentation, ['box', 'rvm'] as const)
  const depth = oneOf('HOLO_DEPTH', resolved.depth, ['flat', 'inflate', 'sapiens'] as const)
  if (segmentation === 'rvm' && !hasWeights(RVM_WEIGHTS, env)) throw new Error(`HOLO_SEGMENTATION=rvm: no ${RVM_WEIGHTS} weights in models/weights`)
  if (depth === 'sapiens' && !hasWeights(SAPIENS_WEIGHTS, env)) throw new Error(`HOLO_DEPTH=sapiens: no ${SAPIENS_WEIGHTS} weights in models/weights`)
  if (depth === 'sapiens' && segmentation !== 'rvm') throw new Error('HOLO_DEPTH=sapiens needs a per-frame mask: HOLO_SEGMENTATION=rvm')
  // the in-process worker takes the choice from here — only when the config was read from the process environment
  if (env === process.env) Object.assign(process.env, { HOLO_SEGMENTATION: segmentation, HOLO_DEPTH: depth })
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
    acceptDelayMs: Number(env.HOLO_ACCEPT_DELAY_MS || 0),
    limits: {
      hour: Number(env.HOLO_LIMIT_HOUR || 10), day: Number(env.HOLO_LIMIT_DAY || 30),
      // studio drafts are the GPU load: changing quality/mode/framing makes a new draft
      draftsHour: Number(env.HOLO_LIMIT_DRAFTS_HOUR || 60), draftsDay: Number(env.HOLO_LIMIT_DRAFTS_DAY || 300),
      active: Number(env.HOLO_LIMIT_ACTIVE || 2), lan: env.HOLO_LIMIT_LAN === '1',
      // "Ultra" — up to 30 minutes of GPU each: at most 3 a day per address (one at a time per server, queue.ultraCount)
      ultraDay: Number(env.HOLO_LIMIT_ULTRA_DAY || 3),
    },
    monetization: env.HOLO_MONETIZATION === 'on' ? 'on' : 'off',
    localWorker: env.HOLO_LOCAL_WORKER !== 'off',
    workerTokens: (env.HOLO_WORKER_TOKENS ?? '').split(',').map((s) => s.trim()).filter((s) => s.length >= 24),
    leaseMs: Number(env.HOLO_LEASE_MS || 120_000),
    storeVerifier: env.HOLO_STORE_VERIFIER === 'fake' ? 'fake' : 'stores',
    adminToken: env.HOLO_ADMIN_TOKEN ?? '',
    referralGrant: env.HOLO_REFERRAL_GRANT ?? 'pro:7',
    referralMax: Number(env.HOLO_REFERRAL_MAX || 20),
    accountsPerHour: Number(env.HOLO_ACCOUNTS_PER_HOUR || 10),
    ecosystem: env.HOLO_ECOSYSTEM ?? '',
    push: env.HOLO_PUSH === 'log' ? 'log' : 'stores',
    app: {
      iosId: env.HOLO_APP_IOS_ID ?? '', iosUrl: env.HOLO_APP_IOS_URL ?? '', iosTeamId: env.HOLO_APP_IOS_TEAM ?? '', iosBundle: env.HOLO_APP_IOS_BUNDLE ?? '',
      androidPackage: env.HOLO_APP_ANDROID_PACKAGE ?? '', androidUrl: env.HOLO_APP_ANDROID_URL ?? '',
      androidSha256: (env.HOLO_APP_ANDROID_SHA256 ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    },
  }
}
