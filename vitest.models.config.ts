import { defineConfig } from 'vitest/config'
// Настоящие модели (нужны GPU и models/weights). Медленно — отдельный прогон: npm run test:models
export default defineConfig({
  test: { include: ['tests/models/**/*.test.ts'], testTimeout: 300000, hookTimeout: 300000, fileParallelism: false },
})
