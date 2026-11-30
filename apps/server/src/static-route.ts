import { existsSync, realpathSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, sep } from 'node:path';

/**
 * The strict content security policy of the dashboard (Story 1.13, AC2, NFR8). Scripts and styles
 * come only from files the server itself serves: there is no `unsafe-inline`, no `unsafe-eval` and
 * no external host. The dashboard talks only to its own origin, so the `__Host-` session cookie,
 * `SameSite=Strict` and the CSRF check keep working on one origin (decision D1, Option A).
 * `[PROPOSED]` until the header test runs against the real built app.
 */
export const DASHBOARD_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

const SECURITY_HEADERS = {
  'Content-Security-Policy': DASHBOARD_CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
} as const;

const NO_STORE = 'no-store';
const IMMUTABLE = 'public, max-age=31536000, immutable';
const ASSETS_PREFIX = '/assets/';

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

/** Paths that belong to the API and the health checks. The dashboard never answers them. */
function isReserved(path: string): boolean {
  return (
    path === '/v1' ||
    path.startsWith('/v1/') ||
    path === '/livez' ||
    path === '/readyz' ||
    path === '/healthz'
  );
}

export interface StaticRouteOptions {
  /** Directory with the built dashboard (`index.html` and `assets/`). */
  readonly rootDir: string;
}

function send(
  response: ServerResponse,
  status: number,
  body: Buffer | string,
  headers: Record<string, string>,
  withBody: boolean,
): void {
  const buffer = typeof body === 'string' ? Buffer.from(body) : body;
  response.writeHead(status, {
    ...SECURITY_HEADERS,
    ...headers,
    'Content-Length': buffer.length,
  });
  response.end(withBody ? buffer : undefined);
}

const notFound = (response: ServerResponse, withBody: boolean): void =>
  send(
    response,
    404,
    JSON.stringify({ error: 'not_found' }),
    { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': NO_STORE },
    withBody,
  );

/**
 * Serves the built dashboard files with security headers on every response (Story 1.13, AC2).
 * Returns a handler that answers `true` when it took the request. It takes nothing under `/v1` or
 * the health paths, never lists a directory, never reads outside `rootDir` (dot segments, encoded
 * dots, backslashes and symbolic links are refused) and sets no cookie. A path without a file
 * extension that matches no file gets `index.html`, so a reload on a client-side route works.
 * When `rootDir` has no `index.html` the handler takes no request at all.
 */
export function createStaticRoute(
  options: StaticRouteOptions,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  if (!existsSync(join(options.rootDir, 'index.html'))) return () => false;
  const root = realpathSync(options.rootDir);

  async function resolveFile(segments: string[]): Promise<string | undefined> {
    let real: string;
    try {
      real = await realpath(join(root, ...segments));
    } catch {
      return undefined;
    }
    // A symbolic link that leads outside the root is treated as missing.
    if (real !== root && !real.startsWith(root + sep)) return undefined;
    const info = await stat(real);
    return info.isFile() ? real : undefined;
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const withBody = request.method !== 'HEAD';
    const rawPath = request.url?.split('?')[0] ?? '/';
    let path: string;
    try {
      path = decodeURIComponent(rawPath);
    } catch {
      return notFound(response, withBody);
    }
    if (path.includes('\0') || path.includes('\\')) return notFound(response, withBody);
    const segments = path.split('/').filter((part) => part !== '');
    if (segments.some((part) => part === '.' || part === '..')) return notFound(response, withBody);

    try {
      const file = segments.length === 0 ? undefined : await resolveFile(segments);
      if (file !== undefined) {
        const body = await readFile(file);
        return send(
          response,
          200,
          body,
          {
            'Content-Type':
              CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream',
            'Cache-Control': path.startsWith(ASSETS_PREFIX) ? IMMUTABLE : NO_STORE,
          },
          withBody,
        );
      }

      // Never fall back for an asset, a path with an extension or an existing directory.
      const last = segments[segments.length - 1] ?? '';
      const isDirectory = await resolvesToDirectory(segments);
      if (
        segments.length > 0 &&
        (path.startsWith(ASSETS_PREFIX) || last.includes('.') || isDirectory)
      ) {
        return notFound(response, withBody);
      }

      const index = await readFile(join(root, 'index.html'));
      return send(
        response,
        200,
        index,
        { 'Content-Type': CONTENT_TYPES['.html']!, 'Cache-Control': NO_STORE },
        withBody,
      );
    } catch {
      // Never send the error text: it may hold a file path.
      return send(
        response,
        500,
        JSON.stringify({ error: 'unavailable' }),
        { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': NO_STORE },
        withBody,
      );
    }
  }

  async function resolvesToDirectory(segments: string[]): Promise<boolean> {
    try {
      const real = await realpath(join(root, ...segments));
      if (real !== root && !real.startsWith(root + sep)) return false;
      return (await stat(real)).isDirectory();
    } catch {
      return false;
    }
  }

  return (request, response) => {
    const path = request.url?.split('?')[0] ?? '/';
    if (isReserved(path)) return false;
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      send(
        response,
        405,
        JSON.stringify({ error: 'method_not_allowed' }),
        {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': NO_STORE,
          Allow: 'GET, HEAD',
        },
        true,
      );
      return true;
    }
    void handle(request, response);
    return true;
  };
}
