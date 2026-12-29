import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    testTimeout: 30_000,
    pool: 'forks',
    poolOptions: {
      forks: {
        maxForks: 4,
      },
    },
    setupFiles: ['./src/__tests__/setup-isolation.ts'],
  },
})
