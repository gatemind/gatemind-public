import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SignInResult, SignInService } from '@gatemind/auth';
import { Secret } from '@gatemind/types';

/** The session endpoint: POST signs in, GET reads the current session, DELETE signs out (Story 1.10). */
export const SESSION_PATH = '/v1/session';
/**
 * The session cookie. The `__Host-` prefix makes the browser require `Secure`, `Path=/` and no
 * `Domain`, so a sibling subdomain cannot set or overwrite it (SEC-001).
 */
export const SESSION_COOKIE = '__Host-gatemind_session';
/** The header that carries the CSRF token on state-changing requests. */
export const CSRF_HEADER = 'x-csrf-token';
/** A sign-in is two short fields. Anything larger is refused before it is parsed. */
const MAX_BODY_BYTES = 4 * 1024;
const RETRY_AFTER_UNAVAILABLE_SECONDS = '5';

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
} as const;

class BodyTooLarge extends Error {}

function send(
  response: ServerResponse,
  status: number,
  body: unknown,
  extra: Record<string, string | string[]> = {},
): void {
  const text = body === undefined ? '' : JSON.stringify(body);
  response.writeHead(status, {
    ...(body === undefined ? {} : JSON_HEADERS),
    'Content-Length': Buffer.byteLength(text),
    ...extra,
  });
  response.end(text);
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        request.resume();
        reject(new BodyTooLarge());
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

/** Reads the session cookie from a `Cookie` header. Returns `undefined` when it is absent or empty. */
export function readSessionCookie(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() !== SESSION_COOKIE) continue;
    const value = part.slice(separator + 1).trim();
    return value === '' ? undefined : value;
  }
  return undefined;
}

/** `HttpOnly`, `Secure` and `SameSite=Strict`: never readable by script, never sent cross-site. */
function sessionCookie(value: string): string {
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict`;
}

/** Expires the cookie in the browser. */
export function clearedSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

export function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function unavailable(response: ServerResponse): void {
  send(response, 503, { error: 'unavailable' }, { 'Retry-After': RETRY_AFTER_UNAVAILABLE_SECONDS });
}

function mediaTypeOf(request: IncomingMessage): string {
  const raw = request.headers['content-type'] ?? '';
  return raw.split(';')[0]!.trim().toLowerCase();
}

interface SignInBody {
  readonly email: string;
  readonly password: string;
  /** A TOTP code or backup code, sent on the second request when the account has TOTP. */
  readonly code?: string;
}

function parseSignInBody(text: string): SignInBody | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const { email, password, code } = value as Record<string, unknown>;
  if (typeof email !== 'string' || typeof password !== 'string') return undefined;
  if (code === undefined || code === null) return { email, password };
  if (typeof code !== 'string' || code.length > 64) return undefined;
  return { email, password, code };
}

function respondToSignIn(response: ServerResponse, result: SignInResult): void {
  switch (result.status) {
    case 'signed_in':
      return send(
        response,
        200,
        {
          status: 'signed_in',
          userId: result.userId,
          role: result.role,
          csrfToken: result.csrfToken,
          expiresAt: result.expiresAt.toISOString(),
        },
        { 'Set-Cookie': sessionCookie(result.sessionToken.reveal()) },
      );
    case 'totp_required':
      // Only a correct password gets this answer. The client repeats the request with `code`.
      return send(response, 401, { error: 'totp_required' });
    case 'invalid_credentials':
      // One answer for a wrong password, an unknown account and a malformed address.
      return send(response, 401, { error: 'invalid_credentials' });
    case 'rate_limited':
      return send(
        response,
        429,
        { error: 'rate_limited' },
        { 'Retry-After': String(Math.max(1, Math.ceil(result.retryAfterMs / 1000))) },
      );
    case 'unavailable':
      return unavailable(response);
  }
}

/**
 * A browser sends `Origin` on every cross-site POST. When it is present it must name this server
 * (same host and port as the `Host` header). Requests without `Origin` are non-browser clients,
 * which cannot be attacked with a victim's browser, so they pass (SEC-001).
 */
export function originAllowed(request: IncomingMessage): boolean {
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  const host = request.headers.host;
  if (host === undefined) return false;
  try {
    return new URL(origin).host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

async function signIn(
  request: IncomingMessage,
  response: ServerResponse,
  service: SignInService,
): Promise<void> {
  if (!originAllowed(request)) {
    return send(response, 403, { error: 'origin_mismatch' });
  }
  // A browser cannot send `application/json` cross-site without a CORS preflight, so this blocks
  // a form-based login CSRF (SEC-001).
  if (mediaTypeOf(request) !== 'application/json') {
    return send(response, 415, { error: 'unsupported_media_type' });
  }

  let text: string;
  try {
    text = await readBody(request);
  } catch (error) {
    if (error instanceof BodyTooLarge) return send(response, 413, { error: 'body_too_large' });
    return send(response, 400, { error: 'invalid_request' });
  }
  const body = parseSignInBody(text);
  if (body === undefined) return send(response, 400, { error: 'invalid_request' });

  const previous = readSessionCookie(request.headers.cookie);
  try {
    const result = await service.signIn({
      email: body.email,
      password: new Secret(body.password),
      ...(body.code === undefined ? {} : { code: new Secret(body.code) }),
      source: request.socket.remoteAddress ?? 'unknown',
      ...(previous === undefined ? {} : { previousSessionToken: new Secret(previous) }),
    });
    respondToSignIn(response, result);
  } catch {
    // A store failure means sign-in cannot run: refuse it, and never send the error text.
    unavailable(response);
  }
}

async function current(
  request: IncomingMessage,
  response: ServerResponse,
  service: SignInService,
): Promise<void> {
  const token = readSessionCookie(request.headers.cookie);
  if (token === undefined) return send(response, 401, { error: 'unauthenticated' });
  try {
    const result = await service.authenticate(new Secret(token));
    if (result.status === 'invalid') {
      return send(
        response,
        401,
        { error: 'unauthenticated' },
        { 'Set-Cookie': clearedSessionCookie() },
      );
    }
    return send(response, 200, {
      userId: result.userId,
      role: result.role,
      csrfToken: result.csrfToken,
    });
  } catch {
    unavailable(response);
  }
}

async function signOut(
  request: IncomingMessage,
  response: ServerResponse,
  service: SignInService,
): Promise<void> {
  const token = readSessionCookie(request.headers.cookie);
  if (token === undefined) return send(response, 401, { error: 'unauthenticated' });
  try {
    const session = await service.authenticate(new Secret(token));
    if (session.status === 'invalid') {
      return send(
        response,
        401,
        { error: 'unauthenticated' },
        { 'Set-Cookie': clearedSessionCookie() },
      );
    }
    // CSRF check before anything changes: a request without the right token ends nothing.
    const presented = request.headers[CSRF_HEADER];
    if (typeof presented !== 'string' || !sameText(presented, session.csrfToken)) {
      return send(response, 403, { error: 'csrf_failed' });
    }
    await service.signOut(new Secret(token));
    return send(response, 204, undefined, { 'Set-Cookie': clearedSessionCookie() });
  } catch {
    unavailable(response);
  }
}

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  service: () => SignInService | undefined,
): Promise<void> {
  const ready = service();
  if (ready === undefined) return unavailable(response);
  switch (request.method) {
    case 'POST':
      return signIn(request, response, ready);
    case 'GET':
      return current(request, response, ready);
    case 'DELETE':
      return signOut(request, response, ready);
    default:
      return send(response, 405, { error: 'method_not_allowed' }, { Allow: 'GET, POST, DELETE' });
  }
}

/**
 * Returns a request handler for `/v1/session`. Returns `true` when it took the request. `service`
 * is read on each request, so an unavailable service answers 503 instead of crashing the server.
 */
export function createSignInRoute(
  service: () => SignInService | undefined,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  return (request, response) => {
    if (request.url?.split('?')[0] !== SESSION_PATH) return false;
    void handle(request, response, service);
    return true;
  };
}
