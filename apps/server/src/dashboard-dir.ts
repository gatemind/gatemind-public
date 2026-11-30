import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Where the server finds the built dashboard (Story 1.13, decision D1 Option A). `[PROPOSED]`:
 * there is no configuration setting; the place follows from where the server file is, the same way
 * the migration folders are found. The first folder that holds an `index.html` wins:
 *   1. `<folder of the server file>/dashboard`   the image and `npm run bundle` (server.mjs)
 *   2. `<workspace>/dist/apps/dashboard`          running from source (apps/server/src/main.ts)
 * Returns `undefined` when there is no dashboard; the server then serves only the API.
 */
export function resolveDashboardDir(moduleUrl: string): string | undefined {
  const here = dirname(fileURLToPath(moduleUrl));
  const candidates = [
    join(here, 'dashboard'),
    join(here, '..', '..', '..', 'dist', 'apps', 'dashboard'),
  ];
  return candidates.find((dir) => existsSync(join(dir, 'index.html')));
}
