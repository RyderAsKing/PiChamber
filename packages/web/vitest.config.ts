import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: [fileURLToPath(new URL('./test/data-dir-setup.ts', import.meta.url))],
    // Many of these start real processes; the default 5 s fails them on a busy machine.
    testTimeout: 20_000,
  },
  resolve: {
    alias: {
      'bun:test': fileURLToPath(new URL('./test/bun-test-shim.ts', import.meta.url)),
      '@pichamber/ui': fileURLToPath(new URL('../ui/src', import.meta.url)),
    },
  },
});
