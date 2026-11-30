import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveDashboardDir } from './dashboard-dir';

/**
 * Story 1.13, decision D1 (Option A), `[PROPOSED]` layout: where the server finds the built
 * dashboard. No new configuration setting; the place follows from where the server file is.
 *   image and `npm run bundle`:  <dir of server.mjs>/dashboard
 *   running from source:         <workspace>/dist/apps/dashboard  (from apps/server/src/main.ts)
 */
let base: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'gm-dir-'));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function withIndex(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), '<!doctype html>');
}

const urlOf = (file: string): string => pathToFileURL(file).href;

describe('resolveDashboardDir (Story 1.13, D1)', () => {
  it('finds the dashboard next to the bundled server file', () => {
    withIndex(join(base, 'app', 'dashboard'));
    expect(resolveDashboardDir(urlOf(join(base, 'app', 'server.mjs')))).toBe(
      join(base, 'app', 'dashboard'),
    );
  });

  it('finds the workspace build when running from source', () => {
    withIndex(join(base, 'dist', 'apps', 'dashboard'));
    const main = join(base, 'apps', 'server', 'src', 'main.ts');
    expect(resolveDashboardDir(urlOf(main))).toBe(join(base, 'dist', 'apps', 'dashboard'));
  });

  it('prefers the folder next to the server file when both exist', () => {
    withIndex(join(base, 'apps', 'server', 'src', 'dashboard'));
    withIndex(join(base, 'dist', 'apps', 'dashboard'));
    const main = join(base, 'apps', 'server', 'src', 'main.ts');
    expect(resolveDashboardDir(urlOf(main))).toBe(join(base, 'apps', 'server', 'src', 'dashboard'));
  });

  it('ignores a folder that has no index.html', () => {
    mkdirSync(join(base, 'app', 'dashboard'), { recursive: true });
    expect(resolveDashboardDir(urlOf(join(base, 'app', 'server.mjs')))).toBeUndefined();
  });

  it('answers undefined when there is no dashboard at all', () => {
    expect(resolveDashboardDir(urlOf(join(base, 'app', 'server.mjs')))).toBeUndefined();
  });
});
