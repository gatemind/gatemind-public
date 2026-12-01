// Bundles the two process entrypoints for the container image (Story 1.8):
//   dist/bundle/server.mjs    the application (apps/server/src/main.ts)
//   dist/bundle/migrate.mjs   the migration job (apps/server/src/migrate-main.ts)
// The workspace libraries are bundled in through the tsconfig path aliases. The five runtime
// dependencies stay external: the image installs them with `npm ci --omit=dev`, so their exact
// versions come from package-lock.json and BullMQ keeps its own script files.
// The migration folders are copied next to the bundle because the migration job reads them at run
// time.
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const outdir = resolve(root, 'dist', 'bundle');

rmSync(outdir, { recursive: true, force: true });
mkdirSync(outdir, { recursive: true });

await build({
  absWorkingDir: root,
  entryPoints: {
    server: 'apps/server/src/main.ts',
    migrate: 'apps/server/src/migrate-main.ts',
  },
  outdir,
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  tsconfig: 'tsconfig.base.json',
  external: ['mysql2', 'drizzle-orm', 'ioredis', 'bullmq', 'otpauth'],
  legalComments: 'none',
  logLevel: 'info',
});

cpSync(resolve(root, 'libs/core/database/migrations'), resolve(outdir, 'migrations'), {
  recursive: true,
});
cpSync(resolve(root, 'libs/core/database/audit-migrations'), resolve(outdir, 'audit-migrations'), {
  recursive: true,
});
// Story 1.13: the dashboard sits next to server.mjs (the server looks in `./dashboard`). It is built
// by `nx build dashboard`; the image build copies it from its own stage instead of from here.
const dashboardBuild = resolve(root, 'dist', 'apps', 'dashboard');
if (existsSync(resolve(dashboardBuild, 'index.html'))) {
  cpSync(dashboardBuild, resolve(outdir, 'dashboard'), { recursive: true });
  console.log('Dashboard copied to dist/bundle/dashboard.');
}
console.log('Bundle written to dist/bundle.');
