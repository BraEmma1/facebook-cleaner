import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath, URL } from 'node:url';

/**
 * Vite configuration for the *renderer* process only.
 *
 * The Electron main process and the `core/` business logic are intentionally
 * NOT bundled: they are plain ES modules executed directly by Electron's Node
 * runtime. This avoids the well-known pain of bundling native addons
 * (`better-sqlite3`) and Playwright's browser-launcher, both of which resolve
 * files relative to their own on-disk location at runtime.
 *
 * @type {import('vite').UserConfig}
 */
export default defineConfig({
  root: fileURLToPath(new URL('./src', import.meta.url)),
  base: './',
  plugins: [react()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      '@shared': fileURLToPath(new URL('./core/shared', import.meta.url)),
    },
  },
  server: {
    port: 5273,
    strictPort: true,
  },
  build: {
    outDir: fileURLToPath(new URL('./dist/renderer', import.meta.url)),
    emptyOutDir: true,
    sourcemap: true,
    target: 'chrome124',
  },
});
