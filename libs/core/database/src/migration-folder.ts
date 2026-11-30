import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** How many folders above the starting one are searched. */
const LEVELS_UP = 4;

/**
 * Finds a migration folder next to the code that asks for it (Story 1.14, ARC-052). The folder
 * sits at the library root. In the workspace the asking file is `src/...`; installed as a package
 * it is the bundled `dist/index.js`; in the server image it is `server.mjs` with the folders beside
 * it. The nearest match wins, so a same-named folder further up (an application's own) is never
 * taken. When nothing is found the answer is the sibling path, which fails loudly when used.
 */
export function findMigrationsFolder(name: string, fromUrl: string): string {
  const start = dirname(fileURLToPath(fromUrl));
  let dir = start;
  for (let level = 0; level <= LEVELS_UP; level += 1) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return join(start, '..', name);
}
