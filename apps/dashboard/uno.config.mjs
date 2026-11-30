import { defineConfig, presetMini } from 'unocss';

// UnoCSS, no Tailwind (master.md 20.2). Only the mini preset: utilities the screens actually use.
export default defineConfig({ presets: [presetMini()] });
