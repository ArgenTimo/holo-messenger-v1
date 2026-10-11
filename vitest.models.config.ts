import { defineConfig } from 'vitest/config'
// Real models (need a GPU and models/weights). Slow, so a separate run: npm run test:models
export default defineConfig({
  test: { include: ['tests/models/**/*.test.ts'], testTimeout: 300000, hookTimeout: 300000, fileParallelism: false },
})
