// The service from the internet, not just the home network: tunnel → public HTTPS address → server using it.
// Links and QR codes point to the public address; the tunnel has a real certificate, so no cert.pem on phones.
//
//   npm run public                    ngrok if a token is configured, otherwise Cloudflare Quick Tunnel
//   HOLO_TUNNEL=cloudflared npm run public
//   HOLO_TUNNEL=ngrok HOLO_NGROK_DOMAIN=name.ngrok-free.dev npm run public   — a fixed address (old links keep working)
//
// Note: S6 (moderation, limits) is not done. Anyone who learns the address can upload videos. Fine for a demo, not for the public.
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
      if (!ngrokConfigured()) return reject(new Error('ngrok has no token: sign up at dashboard.ngrok.com and run ngrok config add-authtoken <token>'))
      const args = ['http', `https://localhost:${PORT}`, '--log', 'stdout', '--log-format', 'json']
      if (process.env.HOLO_NGROK_DOMAIN) args.push('--url', `https://${process.env.HOLO_NGROK_DOMAIN}`)
      p = spawn(bin('ngrok'), args, { stdio: ['ignore', 'pipe', 'pipe'] })
      pattern = /"url":"(https:\/\/[^"]+)"/
    } else {
      // the local server's certificate is self-signed; the tunnel need not verify it
      p = spawn(bin('cloudflared'), ['tunnel', '--no-autoupdate', '--url', `https://localhost:${PORT}`, '--no-tls-verify'], { stdio: ['ignore', 'pipe', 'pipe'] })
      pattern = /(https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com)/ // api.trycloudflare.com is a service address, not the tunnel
    }
    children.push(p)
    let log = ''
    const timer = setTimeout(() => reject(new Error(`${kind}: no address within 40 s\n${log.slice(-1500)}`)), 40_000)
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
        ? '\nThis network\'s DNS does not resolve api.trycloudflare.com (blocked by the provider). Use ngrok: HOLO_TUNNEL=ngrok' : ''
      reject(new Error(`${kind} exited with code ${code}${dns}\n${log.slice(-1500)}`))
    })
  })
}

const url = await startTunnel().catch((e) => { console.error(`tunnel: ${e.message}`); stopAll(); process.exit(1) })
const server = spawn('node_modules/.bin/tsx', ['src/server/index.ts'], {
  stdio: 'inherit',
  env: { ...process.env, HOLO_PUBLIC_BASE_URL: url, HOLO_PORT: String(PORT) },
})
children.push(server)
server.on('exit', (code) => { stopAll(); process.exit(code ?? 0) })

console.log(`\n  tunnel: ${kind}\n  public address (used in links and QR codes): ${url}\n`)
console.log(await QRCode.toString(url, { type: 'terminal', small: true }))
if (kind === 'cloudflared') console.log('  the address is random and changes on every start — old links will stop opening\n')
