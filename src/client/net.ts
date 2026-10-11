// Free ngrok without the "Visit Site" cookie answers requests itself — with a warning page instead of our data.
// On friends' iPhones only the linked page reached us (2026-10-09). So every request from the page to its own
// server carries the header that lets ngrok pass without the cookie. Imported first on both pages.
export const NGROK_SKIP = { 'ngrok-skip-browser-warning': '1' }

// Inside the app emulator (docs/mobile/08: /emu.html → /app.html → studio or viewer with ?app=1) the page acts
// as an app screen: API requests go as the account (rights, authorship), events are posted to the "app".
const appToken = (() => {
  try {
    const q = new URLSearchParams(location.search)
    if (q.get('app') !== '1' || window.parent === window) return null
    // profile — an emulator "phone" (each has its own account); written by src/client/app/main.ts
    const profile = (q.get('profile') ?? 'a').replace(/[^a-z0-9]/g, '').slice(0, 8) || 'a'
    const v = JSON.parse(localStorage.getItem(`holo.app.${profile}.token`) ?? 'null')
    return typeof v === 'string' ? v : null
  } catch { return null }
})()
export const inApp = appToken !== null
export function toApp(msg: { type: string } & Record<string, unknown>) {
  if (inApp) window.parent.postMessage(msg, location.origin)
}

const nativeFetch = window.fetch.bind(window)
window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href)
  if (url.origin !== location.origin) return nativeFetch(input, init)
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
  for (const [k, v] of Object.entries(NGROK_SKIP)) headers.set(k, v)
  if (appToken && url.pathname.startsWith('/api/') && !headers.has('authorization')) headers.set('authorization', `Bearer ${appToken}`)
  return nativeFetch(input, { ...init, headers })
}
