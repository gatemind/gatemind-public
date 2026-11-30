import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { AUDIT_MIGRATIONS_FOLDER } from './audit/migrate-audit';
import { CORE_MIGRATIONS_FOLDER } from './migrate';
import { findMigrationsFolder } from './migration-folder';

// Story 1.14: the migration folders must be found both in the workspace (source files) and when
// the library is installed as a package (one bundled file, folders next to it).
const made: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gatemind-migrations-'));
  made.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('findMigrationsFolder', () => {
  it('finds the folder next to the package, from the bundled file one level down', () => {
    const pkg = temp();
    mkdirSync(join(pkg, 'dist'));
    mkdirSync(join(pkg, 'migrations'));
    const from = pathToFileURL(join(pkg, 'dist', 'index.js')).href;
    expect(findMigrationsFolder('migrations', from)).toBe(join(pkg, 'migrations'));
  });

  it('finds the folder from a source file that sits deeper in the library', () => {
    const lib = temp();
    mkdirSync(join(lib, 'src', 'audit'), { recursive: true });
    mkdirSync(join(lib, 'audit-migrations'));
    const from = pathToFileURL(join(lib, 'src', 'audit', 'migrate-audit.ts')).href;
    expect(findMigrationsFolder('audit-migrations', from)).toBe(join(lib, 'audit-migrations'));
  });

  it('takes the nearest folder when two parents have one', () => {
    const outer = temp();
    mkdirSync(join(outer, 'migrations'));
    mkdirSync(join(outer, 'pkg', 'dist'), { recursive: true });
    mkdirSync(join(outer, 'pkg', 'migrations'));
    const from = pathToFileURL(join(outer, 'pkg', 'dist', 'index.js')).href;
    expect(findMigrationsFolder('migrations', from)).toBe(join(outer, 'pkg', 'migrations'));
  });

  it('does not look further up than a few levels', () => {
    const root = temp();
    mkdirSync(join(root, 'migrations'));
    const deep = join(root, 'a', 'b', 'c', 'd', 'e', 'f');
    mkdirSync(deep, { recursive: true });
    const from = pathToFileURL(join(deep, 'index.js')).href;
    expect(findMigrationsFolder('migrations', from)).not.toBe(join(root, 'migrations'));
  });
});

describe('the library defaults', () => {
  it('point at the real migration folders in the workspace', () => {
    expect(CORE_MIGRATIONS_FOLDER.endsWith(join('libs', 'core', 'database', 'migrations'))).toBe(
      true,
    );
    expect(
      AUDIT_MIGRATIONS_FOLDER.endsWith(join('libs', 'core', 'database', 'audit-migrations')),
    ).toBe(true);
  });
});
