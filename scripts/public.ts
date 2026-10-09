// Сервис из интернета, а не только из домашней сети: туннель → публичный HTTPS-адрес → сервер с ним.
// Ссылки и QR ведут на публичный адрес; у туннеля настоящий сертификат — ставить cert.pem на телефоны не нужно.
//
//   npm run public                    ngrok, если настроен токен, иначе Cloudflare Quick Tunnel
//   HOLO_TUNNEL=cloudflared npm run public
//   HOLO_TUNNEL=ngrok HOLO_NGROK_DOMAIN=имя.ngrok-free.dev npm run public   — постоянный адрес (старые ссылки живут)
//
// Внимание: S6 (модерация, лимиты) не сделан. Кто узнает адрес, может загружать видео. Для демо — да, для людей — нет.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import QRCode from 'qrcode'

const PORT = Number(process.env.HOLO_PORT || 8443)
const BIN = join(homedir(), '.local/bin')
const bin = (name: string) => (existsSync(join(BIN, name)) ? join(BIN, name) : name)

function ngrokConfigured(): boolean {
  const cfg = [join(homedir(), '.config/ngrok/ngrok.yml'), join(homedir(), '.ngrok2/ngrok.yml')].find(existsSync)
  return !!process.env.NGROK_AUTHTOKEN || (!!cfg && /authtoken:\s*\S+/.test(readFileSync(cfg, 'utf8')))
}

const kind = (process.env.HOLO_TUNNEL || (ngrokConfigured() ? 'ngrok' : 'cloudflared')) as 'ngrok' | 'cloudflared'
const children: ChildProcess[] = []
const stopAll = () => { for (const c of children) c.kill() }
process.on('SIGINT', () => { stopAll(); process.exit(0) })
process.on('SIGTERM', () => { stopAll(); process.exit(0) })

function startTunnel(): Promise<string> {
  return new Promise((resolve, reject) => {
    let p: ChildProcess
    let pattern: RegExp
    if (kind === 'ngrok') {
      if (!ngrokConfigured()) return reject(new Error('ngrok без токена: зарегистрируйтесь на dashboard.ngrok.com и выполните ngrok config add-authtoken <токен>'))
      const args = ['http', `https://localhost:${PORT}`, '--log', 'stdout', '--log-format', 'json']
      if (process.env.HOLO_NGROK_DOMAIN) args.push('--url', `https://${process.env.HOLO_NGROK_DOMAIN}`)
      p = spawn(bin('ngrok'), args, { stdio: ['ignore', 'pipe', 'pipe'] })
      pattern = /"url":"(https:\/\/[^"]+)"/
    } else {
      // сертификат локального сервера самоподписанный — туннелю его проверять не нужно
      p = spawn(bin('cloudflared'), ['tunnel', '--no-autoupdate', '--url', `https://localhost:${PORT}`, '--no-tls-verify'], { stdio: ['ignore', 'pipe', 'pipe'] })
      pattern = /(https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com)/ // api.trycloudflare.com — служебный адрес, не туннель
    }
    children.push(p)
    let log = ''
    const timer = setTimeout(() => reject(new Error(`${kind}: адрес не получен за 40 с\n${log.slice(-1500)}`)), 40_000)
    const onData = (d: Buffer) => {
      const s = d.toString()
      log += s
      const m = s.match(pattern)
      if (m) { clearTimeout(timer); resolve(m[1]) }
    }
    p.stdout!.on('data', onData)
    p.stderr!.on('data', onData)
    p.on('exit', (code) => {
      clearTimeout(timer)
      const dns = /api\.trycloudflare\.com.*(no such host|lookup)/.test(log)
        ? '\nDNS этой сети не знает api.trycloudflare.com (блокировка у провайдера). Используйте ngrok: HOLO_TUNNEL=ngrok' : ''
      reject(new Error(`${kind} завершился с кодом ${code}${dns}\n${log.slice(-1500)}`))
    })
  })
}

const url = await startTunnel().catch((e) => { console.error(`туннель: ${e.message}`); stopAll(); process.exit(1) })
const server = spawn('node_modules/.bin/tsx', ['src/server/index.ts'], {
  stdio: 'inherit',
  env: { ...process.env, HOLO_PUBLIC_BASE_URL: url, HOLO_PORT: String(PORT) },
})
children.push(server)
server.on('exit', (code) => { stopAll(); process.exit(code ?? 0) })

console.log(`\n  туннель: ${kind}\n  публичный адрес (уходит в ссылки и QR): ${url}\n`)
console.log(await QRCode.toString(url, { type: 'terminal', small: true }))
if (kind === 'cloudflared') console.log('  адрес случайный и меняется при каждом запуске — старые ссылки перестанут открываться\n')
