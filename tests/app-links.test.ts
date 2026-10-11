import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { startServer, postForm, get, getJson, waitStatus, type RunningServer } from './helpers/server'
import { PRESETS } from '../src/shared/effects'

// App and web (docs/mobile/05): a message link opens the app if it is installed (Universal Links /
// App Links), otherwise the web viewer with store links and an install prompt. While there are no stores — nothing.
const APP = {
  HOLO_APP_IOS_ID: '1234567890', HOLO_APP_IOS_URL: 'https://apps.apple.com/app/id1234567890', HOLO_APP_IOS_TEAM: 'ABCDE12345', HOLO_APP_IOS_BUNDLE: 'app.holo.messenger',
  HOLO_APP_ANDROID_PACKAGE: 'app.holo.messenger', HOLO_APP_ANDROID_URL: 'https://play.google.com/store/apps/details?id=app.holo.messenger',
  HOLO_APP_ANDROID_SHA256: 'AA:BB:CC',
}

describe('links into the app and stores', () => {
  let s: RunningServer
  afterEach(async () => { await s?.stop() })
  const send = async () => {
    const r = await postForm(`${s.base}/api/v1/messages`, { mode: 'flat', effect_id: 'clean', effect: JSON.stringify(PRESETS.clean), lifetime: 'days_7' },
      { name: 'video', filename: 'a.webm', type: 'video/webm', data: readFileSync('fixtures/short.webm') })
    await waitStatus(s.base, r.json.id, (j) => j.status === 'ready')
    return r.json.token as string
  }

  it('no stores configured — no association files, nothing about the app on the page', async () => {
    s = await startServer()
    expect((await get(`${s.base}/.well-known/apple-app-site-association`)).status).toBe(404)
    expect((await get(`${s.base}/.well-known/assetlinks.json`)).status).toBe(404)
    const html = (await get(`${s.base}/m/${await send()}`)).body.toString()
    expect(html).not.toContain('apple-itunes-app')
    expect(html).not.toContain('<meta name="holo-app"') // the page script itself looks for this tag — check the tag, not the string
    expect((await get(`${s.base}/`)).body.toString(), 'the studio page as built').not.toContain('<meta name="holo-app"')
  })

  it('stores configured — association files for /m/*, the iOS banner and data for the page buttons', async () => {
    s = await startServer(APP)
    const aasa = await getJson(`${s.base}/.well-known/apple-app-site-association`)
    expect(aasa.status).toBe(200)
    expect(aasa.json.applinks.details[0].appIDs).toEqual(['ABCDE12345.app.holo.messenger'])
    expect(aasa.json.applinks.details[0].components).toEqual([{ '/': '/m/*' }])
    const al = await getJson(`${s.base}/.well-known/assetlinks.json`)
    expect(al.json[0].target).toEqual({ namespace: 'android_app', package_name: 'app.holo.messenger', sha256_cert_fingerprints: ['AA:BB:CC'] })
    const token = await send()
    const html = (await get(`${s.base}/m/${token}`)).body.toString()
    expect(html).toMatch(/<meta name="apple-itunes-app" content="app-id=1234567890, app-argument=[^"]*\/m\/[^"]*">/)
    const app = JSON.parse(html.match(/<meta name="holo-app" content="([^"]*)">/)![1].replace(/&#34;/g, '"').replace(/&#38;/g, '&'))
    expect(app).toEqual({ ios: APP.HOLO_APP_IOS_URL, android: APP.HOLO_APP_ANDROID_URL, androidPackage: 'app.holo.messenger' })
    // the studio page too: a locked effect offers "Open in the HOLO app"
    for (const path of ['/', '/index.html']) {
      const studio = (await get(`${s.base}${path}`)).body.toString()
      const m = studio.match(/<meta name="holo-app" content="([^"]*)">/)
      expect(m, path).toBeTruthy()
      expect(JSON.parse(m![1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'))).toEqual({ ios: APP.HOLO_APP_IOS_URL, android: APP.HOLO_APP_ANDROID_URL, androidPackage: 'app.holo.messenger' })
    }
  })
})
