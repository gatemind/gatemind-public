import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vitest/config';
import { alias } from '../../../vitest.aliases.mjs';

// Component tests for the shared dashboard components (Story 1.13). jsdom, no browser.
export default defineConfig({
  plugins: [vue()],
  resolve: { alias },
  test: { environment: 'jsdom', passWithNoTests: true },
});
