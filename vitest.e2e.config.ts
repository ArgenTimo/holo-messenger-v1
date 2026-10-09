import { defineConfig } from 'vitest/config'
export default defineConfig({
  test: { include: ['tests/e2e/**/*.e2e.ts'], testTimeout: 120000, hookTimeout: 120000, fileParallelism: false,
    env: { HOLO_SEGMENTATION: 'box', HOLO_DEPTH: 'inflate' } },
})
