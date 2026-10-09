// Бесплатный ngrok без куки «Visit Site» отвечает на запрос сам — страницей-предупреждением вместо наших данных.
// На iPhone у знакомых до нас доходила только страница по ссылке (2026-10-09). Поэтому каждый запрос страницы
// к своему серверу несёт заголовок, с которым ngrok пропускает без куки. Импортируется первым в обеих страницах.
export const NGROK_SKIP = { 'ngrok-skip-browser-warning': '1' }

const nativeFetch = window.fetch.bind(window)
window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href)
  if (url.origin !== location.origin) return nativeFetch(input, init)
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
  for (const [k, v] of Object.entries(NGROK_SKIP)) headers.set(k, v)
  return nativeFetch(input, { ...init, headers })
}
