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
  /** только для проверок: задержка перед проверкой загруженного видео */
  acceptDelayMs: number
  /** лимиты по адресу (docs/09); lan — ограничивать ли свою сеть (по умолчанию нет: свои тесты не упираются) */
  limits: { hour: number; day: number; draftsHour: number; draftsDay: number; active: number; lan: boolean; ultraDay: number }
  /** Монетизация (docs/mobile/06): on — закрытое качество и эффекты проверяются на сервере; off — всё открыто (как было) */
  monetization: 'on' | 'off'
  /** проверка покупок: fake — для разработки и тестов; stores — App Store / Google Play (нужны ключи) */
  storeVerifier: 'fake' | 'stores'
  /** токен администратора для выдачи прав и промокодов; пусто — администрирование выключено */
  adminToken: string
  /** «sku:дней» — бонус обоим при регистрации по реферальной ссылке */
  referralGrant: string
  referralMax: number
  accountsPerHour: number
  /** Воркеры (docs/mobile/07): локальный — в этом процессе; внешние — по токенам из HOLO_WORKER_TOKENS */
  localWorker: boolean
  workerTokens: string[]
  /** аренда задачи внешним воркером без пульса, мс */
  leaseMs: number
  /** магазины и ссылки в приложение (docs/mobile/05): пусто — на вебе ничего не показывается */
  app: { iosId: string; iosUrl: string; iosTeamId: string; iosBundle: string; androidPackage: string; androidUrl: string; androidSha256: string[] }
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
  // box/inflate — заглушки без сети; rvm/sapiens — модели для демо (веса в models/weights, лицензии NC/GPL).
  // Не задано — модели, если их веса на месте (resolveModels).
  const resolved = resolveModels(env)
  const segmentation = oneOf('HOLO_SEGMENTATION', resolved.segmentation, ['box', 'rvm'] as const)
  const depth = oneOf('HOLO_DEPTH', resolved.depth, ['flat', 'inflate', 'sapiens'] as const)
  if (segmentation === 'rvm' && !hasWeights(RVM_WEIGHTS, env)) throw new Error(`HOLO_SEGMENTATION=rvm: нет весов ${RVM_WEIGHTS} в models/weights`)
  if (depth === 'sapiens' && !hasWeights(SAPIENS_WEIGHTS, env)) throw new Error(`HOLO_DEPTH=sapiens: нет весов ${SAPIENS_WEIGHTS} в models/weights`)
  if (depth === 'sapiens' && segmentation !== 'rvm') throw new Error('HOLO_DEPTH=sapiens требует покадровую маску: HOLO_SEGMENTATION=rvm')
  // воркер в том же процессе берёт выбор отсюда — только если конфиг читали из окружения процесса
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
      // черновики студии — это и есть нагрузка на GPU: смена качества/режима/кадра — новый черновик
      draftsHour: Number(env.HOLO_LIMIT_DRAFTS_HOUR || 60), draftsDay: Number(env.HOLO_LIMIT_DRAFTS_DAY || 300),
      active: Number(env.HOLO_LIMIT_ACTIVE || 2), lan: env.HOLO_LIMIT_LAN === '1',
      // «Ультра» — до 30 минут GPU за раз: с адреса не больше 3 в сутки (на сервере — одна за раз, queue.ultraCount)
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
    app: {
      iosId: env.HOLO_APP_IOS_ID ?? '', iosUrl: env.HOLO_APP_IOS_URL ?? '', iosTeamId: env.HOLO_APP_IOS_TEAM ?? '', iosBundle: env.HOLO_APP_IOS_BUNDLE ?? '',
      androidPackage: env.HOLO_APP_ANDROID_PACKAGE ?? '', androidUrl: env.HOLO_APP_ANDROID_URL ?? '',
      androidSha256: (env.HOLO_APP_ANDROID_SHA256 ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    },
  }
}
