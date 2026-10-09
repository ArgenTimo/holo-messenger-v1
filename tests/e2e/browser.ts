import { chromium, type Browser, type BrowserContext } from 'playwright-core'

// Системный Chrome, без скачивания браузеров. Камера и микрофон — фейковые устройства Chrome.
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

export async function phoneContext(b: Browser): Promise<BrowserContext> {
  return b.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 393, height: 852 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    permissions: ['camera', 'microphone'],
  })
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
