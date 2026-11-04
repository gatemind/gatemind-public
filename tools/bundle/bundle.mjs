// Bundles the two process entrypoints for the container image (Story 1.8):
//   dist/bundle/server.mjs    the application (apps/server/src/main.ts)
//   dist/bundle/migrate.mjs   the migration job (apps/server/src/migrate-main.ts)
// The workspace libraries are bundled in through the tsconfig path aliases. The four runtime
// dependencies stay external: the image installs them with `npm ci --omit=dev`, so their exact
// versions come from package-lock.json and BullMQ keeps its own script files.
// The migration folders are copied next to the bundle because the migration job reads them at run
// time.
import { cpSync, mkdirSync, rmSync } from 'node:fs';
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
  external: ['mysql2', 'drizzle-orm', 'ioredis', 'bullmq'],
  legalComments: 'none',
  logLevel: 'info',
});

cpSync(resolve(root, 'libs/core/database/migrations'), resolve(outdir, 'migrations'), {
  recursive: true,
});
cpSync(resolve(root, 'libs/core/database/audit-migrations'), resolve(outdir, 'audit-migrations'), {
  recursive: true,
});
console.log('Bundle written to dist/bundle.');
