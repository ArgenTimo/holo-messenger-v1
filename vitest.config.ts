import { defineConfig } from 'vitest/config'
export default defineConfig({
  test: { include: ['tests/**/*.test.ts'], exclude: ['tests/e2e/**', 'tests/models/**', 'node_modules/**'], testTimeout: 30000, fileParallelism: false,
    env: { HOLO_SEGMENTATION: 'box', HOLO_DEPTH: 'inflate' } },
})
