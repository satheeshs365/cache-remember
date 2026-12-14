import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['test/unit/**/*.test.js'],
        },
      },
      {
        test: {
          name: 'integration',
          include: ['test/integration/**/*.test.js'],
          globalSetup: ['test/integration/globalSetup.js'],
          testTimeout: 20000,
          hookTimeout: 20000,
          // Suites share one Redis but use their own random prefixes.
          fileParallelism: true,
        },
      },
    ],
  },
});
