import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Resolve workspace packages to their sources so the test suite never depends
// on a prior build.
export default defineConfig({
  resolve: {
    alias: {
      '@nfc-tags/core': fileURLToPath(new URL('../../packages/core/src/index.ts', import.meta.url)),
      '@nfc-tags/schemas': fileURLToPath(
        new URL('../../packages/schemas/src/index.ts', import.meta.url),
      ),
    },
  },
});
