import { defineConfig } from 'vite'
import { resolve } from 'node:path'

// Клиент — статика, которую отдаёт тот же HTTPS-сервер (npm run dev = build + server).
export default defineConfig({
  root: 'src/client',
  base: '/',
  build: {
    outDir: resolve('dist/client'),
    emptyOutDir: true,
    sourcemap: true,
    rollupOptions: {
      input: { index: resolve('src/client/index.html'), m: resolve('src/client/m.html') },
    },
  },
})
