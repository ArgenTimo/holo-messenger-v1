import { chromium, type Browser, type BrowserContext } from 'playwright-core'

// System Chrome, no browser downloads. Camera and microphone are Chrome's fake devices.
export async function launch(extraArgs: string[] = []): Promise<Browser> {
  return chromium.launch({
    executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
    headless: true,
    args: [
      '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required',
      '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--ignore-gpu-blocklist', ...extraArgs,
    ],
  })
}

export async function phoneContext(b: Browser, extra: Parameters<Browser['newContext']>[0] = {}): Promise<BrowserContext> {
  return b.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 393, height: 852 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    // checks are written against the Russian UI and the dark theme; languages and theme are tested separately (i18n.e2e.ts)
    locale: 'ru-RU', colorScheme: 'dark',
    permissions: ['camera', 'microphone'],
    ...extra,
  })
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
