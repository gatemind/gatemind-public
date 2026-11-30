import { fileURLToPath } from 'node:url';
import vue from '@vitejs/plugin-vue';
import UnoCSS from 'unocss/vite';
import { defineConfig } from 'vitest/config';
import { alias } from '../../vitest.aliases.mjs';

// The dashboard (Story 1.13, FR-17). Built to `dist/apps/dashboard`; the server serves those files
// on its own origin (decision D1, Option A), so the `__Host-` session cookie and CSRF origin checks
// keep working. Only compiled templates are used (no runtime template compiler), so the strict
// content security policy needs no `unsafe-eval`. UnoCSS emits a stylesheet file, not inline styles.
// `@gatemind/*` imports resolve through the same table the compiler uses (tsconfig.base.json).
export default defineConfig({
  plugins: [
    vue(),
    // The config path is explicit because the build is started from the workspace root.
    UnoCSS({ configFile: fileURLToPath(new URL('./uno.config.mjs', import.meta.url)) }),
  ],
  resolve: { alias },
  build: { outDir: '../../dist/apps/dashboard', emptyOutDir: true, sourcemap: false },
  server: {
    // Development only: send API calls to the local server so cookies stay on one origin.
    proxy: { '/v1': 'http://127.0.0.1:8080' },
  },
  test: { environment: 'jsdom', passWithNoTests: true },
});
