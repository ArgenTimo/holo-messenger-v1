import https from 'node:https'
import { readFileSync, existsSync } from 'node:fs'
import { loadConfig } from './config'
import { createApp } from './app'

let cfg
try {
  cfg = loadConfig()
} catch (e) {
  console.error(`конфигурация: ${(e as Error).message}`)
  process.exit(1)
}
if (process.env.HOLO_EXIT_AFTER_CONFIG) process.exit(0)

if (!existsSync(cfg.tlsCert) || !existsSync(cfg.tlsKey)) {
  console.error(`нет сертификата ${cfg.tlsCert} — запусти npm run certs`)
  process.exit(1)
}

const server = https.createServer({ cert: readFileSync(cfg.tlsCert), key: readFileSync(cfg.tlsKey) }, createApp(cfg))
server.listen(cfg.port, cfg.host, () => {
  console.log(`holo-messenger listening on ${cfg.host}:${cfg.port}`)
  console.log(`публичный адрес (уходит в ссылки и QR): ${cfg.publicBaseUrl}`)
})
