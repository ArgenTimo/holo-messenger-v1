// Бесплатный ngrok без куки «Visit Site» отвечает на запрос сам — страницей-предупреждением вместо наших данных.
// На iPhone у знакомых до нас доходила только страница по ссылке (2026-10-09). Поэтому каждый запрос страницы
// к своему серверу несёт заголовок, с которым ngrok пропускает без куки. Импортируется первым в обеих страницах.
export const NGROK_SKIP = { 'ngrok-skip-browser-warning': '1' }

// Внутри эмулятора приложения (docs/mobile/08: /emu.html → /app.html → студия или просмотр с ?app=1) страница
// ведёт себя как экран приложения: запросы к API — от аккаунта (права, автор), о событиях — сообщение «приложению».
const appToken = (() => {
  try {
    const q = new URLSearchParams(location.search)
    if (q.get('app') !== '1' || window.parent === window) return null
    // профиль — «телефон» эмулятора (у каждого свой аккаунт); пишет src/client/app/main.ts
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
