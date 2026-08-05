import { defineConfig } from 'vitest/config';

/**
 * Vitest configuration.
 *
 * Tests run under plain Node (not Electron), so `better-sqlite3` must be built
 * for the local Node ABI. See `npm run rebuild:node`.
 *
 * @type {import('vitest/config').UserConfig}
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.js'],
    globals: false,
    testTimeout: 20000,
    coverage: {
      provider: 'v8',
      reportsDirectory: './coverage',
      include: ['core/**/*.js'],
      exclude: ['core/**/index.js', 'core/config/default-selector-pack.js'],
    },
  },
});
