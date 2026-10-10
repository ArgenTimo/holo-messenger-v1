import { defineConfig, type Plugin } from 'vite'
import { resolve } from 'node:path'

// Клиент — статика, которую отдаёт тот же HTTPS-сервер (npm run dev = build + server).
//
// Каждая страница — ОДИН файл: скрипт и стили внутри HTML, никаких /assets/*. Бесплатный ngrok без куки
// отвечает на запросы сам (предупреждением), и на iPhone у знакомых до нас доходила только страница по ссылке,
// а её скрипты — нет (2026-10-09). Страницу с куки iPhone получает; всё остальное страница просит через fetch
// с заголовком ngrok-skip-browser-warning (src/client/net.ts). Поэтому две сборки — по одной на страницу
// (общих кусков между ними быть не должно), PAGE=index|m; первая чистит каталог.
// emu и app — эмулятор мобильного приложения (docs/mobile/08): рамка телефона и прототип экранов.
const PAGE = (process.env.PAGE ?? 'index') as 'index' | 'm' | 'emu' | 'app'

/** Вставляет собранные скрипт и стили в HTML и убирает их из выдачи. */
function singleFile(): Plugin {
  return {
    name: 'holo-single-file',
    enforce: 'post',
    generateBundle(_opts, bundle) {
      for (const html of Object.values(bundle)) {
        if (html.type !== 'asset' || !html.fileName.endsWith('.html')) continue
        let text = String(html.source)
        for (const [name, item] of Object.entries(bundle)) {
          if (item.type === 'chunk' && item.isEntry) {
            const tag = new RegExp(`<script type="module" crossorigin src="/${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"></script>`)
            if (!tag.test(text)) continue
            // </script внутри кода закрыл бы тег раньше времени
            const code = item.code.replace(/<\/script/gi, '<\\/script').replace(/\/\/# sourceMappingURL=.*$/m, '')
            text = text.replace(tag, () => `<script type="module">${code}</script>`)
            delete bundle[name]
          } else if (item.type === 'asset' && name.endsWith('.css')) {
            const tag = new RegExp(`<link rel="stylesheet" crossorigin href="/${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}">`)
            if (!tag.test(text)) continue
            text = text.replace(tag, () => `<style>${String(item.source)}</style>`)
            delete bundle[name]
          }
        }
        if (/\/assets\//.test(text.replace(/<script type="module">[\s\S]*?<\/script>/g, ''))) {
          this.error(`${html.fileName}: остались ссылки на /assets/ — страница должна быть одним файлом`)
        }
        html.source = text
      }
    },
  }
}

export default defineConfig({
  root: 'src/client',
  base: '/',
  plugins: [singleFile()],
  build: {
    outDir: resolve('dist/client'),
    emptyOutDir: PAGE === 'index',
    sourcemap: false,
    assetsInlineLimit: 100_000_000, // картинки и шрифты — тоже внутрь
    cssCodeSplit: false,
    modulePreload: false,
    rollupOptions: {
      input: { [PAGE]: resolve(`src/client/${PAGE}.html`) },
      output: { inlineDynamicImports: true },
    },
  },
})
