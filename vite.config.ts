import { defineConfig, type Plugin } from 'vite'
import { resolve } from 'node:path'

// The client is static files served by the same HTTPS server (npm run dev = build + server).
//
// Every page is ONE file: script and styles inside the HTML, no /assets/*. Free ngrok without the cookie
// answers requests itself (with a warning page), and friends' iPhones only received the linked page,
// not its scripts (2026-10-09). The iPhone gets the page with the cookie; everything else the page requests via fetch
// with the ngrok-skip-browser-warning header (src/client/net.ts). Hence one build per page
// (they must not share chunks), PAGE=index|m; the first one cleans the output directory.
// emu and app are the mobile app emulator (docs/mobile/08): the phone frame and the screen prototype; admin — moderation.
const PAGE = (process.env.PAGE ?? 'index') as 'index' | 'm' | 'emu' | 'app' | 'admin'

/** Inlines the built script and styles into the HTML and removes them from the output. */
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
            // a </script inside the code would close the tag too early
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
          this.error(`${html.fileName}: links to /assets/ remain — the page must be a single file`)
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
    // HOLO_CLIENT_DIR — a separate build folder (parallel work on one checkout: builds must not overwrite each other)
    outDir: resolve(process.env.HOLO_CLIENT_DIR || 'dist/client'),
    emptyOutDir: PAGE === 'index',
    sourcemap: false,
    assetsInlineLimit: 100_000_000, // images and fonts are inlined too
    cssCodeSplit: false,
    modulePreload: false,
    rollupOptions: {
      input: { [PAGE]: resolve(`src/client/${PAGE}.html`) },
      output: { inlineDynamicImports: true },
    },
  },
})
