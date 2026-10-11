import https from 'node:https'
import { ca } from './server'

export type Res = { status: number; json: any; headers: Record<string, any>; body: Buffer }

/** JSON request to the API as an account (Bearer) */
export function api(base: string, method: string, path: string, body?: unknown, token?: string, headers: Record<string, string> = {}): Promise<Res> {
  const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
  return send(base + path, method, data, { ...(data ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers })
}

/** multipart request as an account: fields + one file */
export function upload(url: string, fields: Record<string, string>, file: { name: string; filename: string; type: string; data: Buffer }, token?: string): Promise<Res> {
  const boundary = 'b' + Math.random().toString(16).slice(2)
  const body = Buffer.concat([
    ...Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`)),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${file.name}"; filename="${file.filename}"\r\nContent-Type: ${file.type}\r\n\r\n`), file.data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  return send(url, 'POST', body, { 'content-type': `multipart/form-data; boundary=${boundary}`, ...(token ? { authorization: `Bearer ${token}` } : {}) })
}

function send(url: string, method: string, data: Buffer | undefined, headers: Record<string, string>): Promise<Res> {
  return new Promise((ok, fail) => {
    const req = https.request(url, { method, ca: ca(), headers: { ...headers, ...(data ? { 'content-length': String(data.length) } : {}) } }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const body = Buffer.concat(chunks)
        let json: any = {}
        try { json = JSON.parse(body.toString() || '{}') } catch { /* not JSON */ }
        ok({ status: res.statusCode!, json, headers: res.headers, body })
      })
    })
    req.on('error', fail)
    req.end(data)
  })
}

/** New account with a nick → token */
export async function account(base: string, nick: string): Promise<string> {
  const a = await api(base, 'POST', '/api/v2/accounts', {})
  if (a.status !== 201) throw new Error(`account: ${a.status}`)
  const n = await api(base, 'PATCH', '/api/v2/me', { nick }, a.json.token)
  if (n.status !== 200) throw new Error(`nick: ${n.status}`)
  return a.json.token
}
