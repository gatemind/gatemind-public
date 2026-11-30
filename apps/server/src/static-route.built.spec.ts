import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DASHBOARD_CSP, createStaticRoute } from './static-route';

/**
 * Story 1.13, AC2: the headers are tested against the REAL built dashboard, not a fixture. The
 * `test` target of this project depends on `dashboard:build`, so the build is always fresh here.
 * A missing build is a failure on purpose: a silently skipped header test proves nothing.
 */
const BUILT = fileURLToPath(new URL('../../../dist/apps/dashboard', import.meta.url));

let server: Server;
let base: string;

beforeAll(async () => {
  if (!existsSync(`${BUILT}/index.html`)) {
    throw new Error('dist/apps/dashboard is missing. Run: npx nx build dashboard');
  }
  const route = createStaticRoute({ rootDir: BUILT });
  server = createServer((request, response) => {
    if (route(request, response)) return;
    response.writeHead(404, { 'Content-Type': 'application/json' });
    response.end('{"error":"not_found"}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function expectSecurityHeaders(response: Response): void {
  expect(response.headers.get('content-security-policy')).toBe(DASHBOARD_CSP);
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  expect(response.headers.get('x-frame-options')).toBe('DENY');
  expect(response.headers.get('cross-origin-opener-policy')).toBe('same-origin');
}

describe('the built dashboard, served by the real static route (Story 1.13, AC2, NFR8)', () => {
  it('serves index.html with the strict headers and no cookie', async () => {
    const response = await fetch(`${base}/`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('set-cookie')).toBeNull();
    expectSecurityHeaders(response);
  });

  it('has an index.html with only local, external script and stylesheet files', async () => {
    const html = await (await fetch(`${base}/`)).text();
    const scripts = [...html.matchAll(/<script\b([^>]*)>/gi)];
    expect(scripts.length).toBeGreaterThan(0);
    for (const [, attributes] of scripts) {
      expect(attributes, 'inline script').toMatch(/\bsrc="\/assets\/[^"]+"/);
    }
    expect(html).not.toMatch(/<style\b/i);
    expect(html).not.toMatch(/\sstyle\s*=/i);
  });

  it('serves every file index.html names, with the right type, cache and headers', async () => {
    const html = readFileSync(`${BUILT}/index.html`, 'utf8');
    const urls = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]!);
    expect(urls.some((u) => u.endsWith('.js'))).toBe(true);
    expect(urls.some((u) => u.endsWith('.css'))).toBe(true);
    for (const url of urls) {
      const response = await fetch(`${base}${url}`);
      expect(response.status, url).toBe(200);
      expect(response.headers.get('cache-control'), url).toBe(
        'public, max-age=31536000, immutable',
      );
      expect(response.headers.get('content-type'), url).toBe(
        url.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8',
      );
      expectSecurityHeaders(response);
    }
  });

  it('reloads a client-side route with the same headers, and leaves the API paths alone', async () => {
    const route = await fetch(`${base}/users`);
    expect(route.status).toBe(200);
    expect(route.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expectSecurityHeaders(route);

    const api = await fetch(`${base}/v1/users`);
    expect(api.status).toBe(404);
    expect(await api.json()).toEqual({ error: 'not_found' });
    expect(api.headers.get('content-security-policy')).toBeNull();
  });
});
