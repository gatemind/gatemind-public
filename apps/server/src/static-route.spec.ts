import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DASHBOARD_CSP, createStaticRoute } from './static-route';

/**
 * Story 1.13, AC2 and decision D1 (Option A): the server also serves the built dashboard, with
 * strict security headers on every dashboard response (NFR8, SEC-081).
 */
const INDEX =
  '<!doctype html><html><head><script type="module" src="/assets/app-abc.js"></script></head><body></body></html>';

let root: string;
let outside: string;
let server: Server | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'gm-static-'));
  outside = mkdtempSync(join(tmpdir(), 'gm-outside-'));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'index.html'), INDEX);
  writeFileSync(join(root, 'assets', 'app-abc.js'), 'console.log(1);');
  writeFileSync(join(root, 'assets', 'app-abc.css'), 'body{}');
  writeFileSync(join(root, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  writeFileSync(join(outside, 'secret.txt'), 'top secret');
});

afterEach(async () => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
  if (server !== undefined) await new Promise<void>((r) => server!.close(() => r()));
  server = undefined;
});

async function start(rootDir = root): Promise<string> {
  const route = createStaticRoute({ rootDir });
  server = createServer((request, response) => {
    if (route(request, response)) return;
    response.writeHead(404, { 'Content-Type': 'application/json' });
    response.end('{"error":"not_found"}');
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

function expectSecurityHeaders(response: Response): void {
  expect(response.headers.get('content-security-policy')).toBe(DASHBOARD_CSP);
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  expect(response.headers.get('x-frame-options')).toBe('DENY');
  expect(response.headers.get('cross-origin-opener-policy')).toBe('same-origin');
}

describe('the strict content security policy (NFR8)', () => {
  it('allows only own scripts, styles and connections and forbids inline code', () => {
    const directives = new Map(
      DASHBOARD_CSP.split(';').map((part) => {
        const [name, ...values] = part.trim().split(/\s+/);
        return [name, values] as const;
      }),
    );
    expect(directives.get('default-src')).toEqual(["'self'"]);
    expect(directives.get('script-src')).toEqual(["'self'"]);
    expect(directives.get('style-src')).toEqual(["'self'"]);
    expect(directives.get('frame-ancestors')).toEqual(["'none'"]);
    expect(directives.get('base-uri')).toEqual(["'none'"]);
    expect(directives.get('form-action')).toEqual(["'self'"]);
    expect(directives.get('object-src')).toEqual(["'none'"]);
    expect(DASHBOARD_CSP).not.toContain('unsafe-inline');
    expect(DASHBOARD_CSP).not.toContain('unsafe-eval');
    expect(DASHBOARD_CSP).not.toMatch(/https?:/);
  });
});

describe('serving the built dashboard (Story 1.13, AC2, D1 Option A)', () => {
  it('serves index.html at / with the security headers and no caching', async () => {
    const base = await start();
    const response = await fetch(`${base}/`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expectSecurityHeaders(response);
    expect(await response.text()).toBe(INDEX);
  });

  it('serves hashed assets with the right type and a long immutable cache', async () => {
    const base = await start();
    const js = await fetch(`${base}/assets/app-abc.js`);
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(js.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expectSecurityHeaders(js);
    const css = await fetch(`${base}/assets/app-abc.css`);
    expect(css.headers.get('content-type')).toBe('text/css; charset=utf-8');
  });

  it('serves other root files (not under /assets/) without long caching', async () => {
    const base = await start();
    const response = await fetch(`${base}/favicon.svg`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/svg+xml');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('falls back to index.html for a client-side route, so a reload works', async () => {
    const base = await start();
    const response = await fetch(`${base}/users`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(INDEX);
    expectSecurityHeaders(response);
  });

  it('answers 404 for a missing file that has an extension, with the headers', async () => {
    const base = await start();
    const response = await fetch(`${base}/assets/missing.js`);
    expect(response.status).toBe(404);
    expectSecurityHeaders(response);
  });

  it('answers HEAD with the headers and no body', async () => {
    const base = await start();
    const response = await fetch(`${base}/`, { method: 'HEAD' });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe(String(Buffer.byteLength(INDEX)));
    expect(await response.text()).toBe('');
    expectSecurityHeaders(response);
  });

  it('answers 405 with Allow for any other method', async () => {
    const base = await start();
    const response = await fetch(`${base}/`, { method: 'POST', body: 'x' });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, HEAD');
  });

  it('never sets a cookie', async () => {
    const base = await start();
    const response = await fetch(`${base}/`);
    expect(response.headers.get('set-cookie')).toBeNull();
  });
});

describe('what the dashboard route must never take', () => {
  it.each(['/v1', '/v1/', '/v1/users', '/v1/nothing/here', '/livez', '/readyz', '/healthz'])(
    'leaves %s to the API and health handlers, with no index.html fallback',
    async (path) => {
      const base = await start();
      const response = await fetch(`${base}${path}`);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'not_found' });
      expect(response.headers.get('content-security-policy')).toBeNull();
    },
  );
});

/** Sends the path exactly as written. `fetch` would normalize dot segments before sending. */
function rawGet(base: string, path: string): Promise<{ status: number; body: string }> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: url.hostname, port: url.port, path, method: 'GET' }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
      );
    });
    req.on('error', reject);
    req.end();
  });
}

describe('path safety', () => {
  it('does not read outside the root through dot segments or encoded dots', async () => {
    const base = await start();
    for (const path of [
      '/..%2f' + outside.split('/').pop() + '%2fsecret.txt',
      '/%2e%2e/%2e%2e/etc/passwd',
      '/%2e%2e%2f%2e%2e%2fetc%2fpasswd',
      '/assets/../../etc/passwd',
      '/assets/..%2f..%2fetc/passwd',
      '/..\\..\\secret.txt',
      '/assets/%00.js',
    ]) {
      const result = await rawGet(base, path);
      expect([400, 404], path).toContain(result.status);
      expect(result.body, path).not.toContain('top secret');
      expect(result.body, path).not.toContain('root:');
    }
  });

  it('does not follow a symbolic link that points outside the root', async () => {
    symlinkSync(join(outside, 'secret.txt'), join(root, 'assets', 'link.txt'));
    const base = await start();
    const response = await fetch(`${base}/assets/link.txt`);
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain('top secret');
  });

  it('does not list a directory', async () => {
    const base = await start();
    const response = await fetch(`${base}/assets/`);
    expect(response.status).not.toBe(200);
    expect(await response.text()).not.toContain('app-abc');
  });
});

describe('when no dashboard is installed', () => {
  it('takes no request at all, so the server answers its own 404', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'gm-empty-'));
    try {
      const base = await start(empty);
      const response = await fetch(`${base}/`);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'not_found' });
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});
