import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { SignInInput, SignInResult, SignInService } from '@gatemind/auth';
import { Secret } from '@gatemind/types';
import { afterEach, describe, expect, it } from 'vitest';
import { SESSION_COOKIE, SESSION_PATH, createSignInRoute } from './sign-in-route';

const TOKEN = 'gmss_test-session-token-value-0123456789';
const CSRF = 'a'.repeat(64);

interface Stub {
  signInResult: SignInResult | Error;
  authenticateResult:
    | { status: 'ok'; userId: string; role: string; sessionId: string; csrfToken: string }
    | { status: 'invalid' };
  signInInputs: SignInInput[];
  signOutCalls: string[];
}

function stubService(stub: Stub): SignInService {
  return {
    async signIn(input) {
      stub.signInInputs.push(input);
      if (stub.signInResult instanceof Error) throw stub.signInResult;
      return stub.signInResult;
    },
    async authenticate() {
      return stub.authenticateResult;
    },
    async signOut(token) {
      stub.signOutCalls.push(token.reveal());
      return true;
    },
    async listSessions() {
      return [];
    },
    async revokeUserSession() {
      return 'not_found';
    },
  };
}

let server: Server | undefined;

afterEach(async () => {
  if (server === undefined) return;
  await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
});

async function start(service: () => SignInService | undefined): Promise<string> {
  const route = createSignInRoute(service);
  server = createServer((request, response) => {
    if (!route(request, response)) {
      response.writeHead(404);
      response.end();
    }
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}${SESSION_PATH}`;
}

function freshStub(): Stub {
  return {
    signInResult: {
      status: 'signed_in',
      userId: 'user-1',
      role: 'owner',
      sessionToken: new Secret(TOKEN),
      csrfToken: CSRF,
      expiresAt: new Date('2026-11-04T10:30:00Z'),
    },
    authenticateResult: {
      status: 'ok',
      userId: 'user-1',
      role: 'owner',
      sessionId: 's1',
      csrfToken: CSRF,
    },
    signInInputs: [],
    signOutCalls: [],
  };
}

const json = (body: unknown) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

describe('POST /v1/session (sign-in)', () => {
  it('sets a HttpOnly, Secure, SameSite=Strict __Host- cookie and returns the CSRF token', async () => {
    const stub = freshStub();
    const url = await start(() => stubService(stub));
    const response = await fetch(url, json({ email: 'owner@example.com', password: 'pw' }));

    expect(response.status).toBe(200);
    const cookie = response.headers.get('set-cookie') ?? '';
    expect(cookie).toContain(`${SESSION_COOKIE}=${TOKEN}`);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).toContain('Path=/');
    expect(cookie).not.toContain('Domain=');
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.csrfToken).toBe(CSRF);
    expect(body).not.toHaveProperty('sessionToken');
  });

  it('passes the session the browser already holds, so the old one is rotated away', async () => {
    const stub = freshStub();
    const url = await start(() => stubService(stub));
    await fetch(url, {
      ...json({ email: 'owner@example.com', password: 'pw' }),
      headers: {
        'Content-Type': 'application/json',
        Cookie: `${SESSION_COOKIE}=gmss_old-token-value-0123456789`,
      },
    });
    expect(stub.signInInputs[0]!.previousSessionToken?.reveal()).toBe(
      'gmss_old-token-value-0123456789',
    );
  });

  it('answers a wrong password the same way for every failure, with 401', async () => {
    const stub = freshStub();
    stub.signInResult = { status: 'invalid_credentials' };
    const url = await start(() => stubService(stub));
    const response = await fetch(url, json({ email: 'x@example.com', password: 'pw' }));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'invalid_credentials' });
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  it('asks for a code with 401 totp_required, and sets no cookie (Story 1.12)', async () => {
    const stub = freshStub();
    stub.signInResult = { status: 'totp_required' };
    const url = await start(() => stubService(stub));
    const response = await fetch(url, json({ email: 'x@example.com', password: 'pw' }));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'totp_required' });
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(stub.signInInputs[0]!.code).toBeUndefined();
  });

  it('passes the second-factor code to the service as a Secret', async () => {
    const stub = freshStub();
    const url = await start(() => stubService(stub));
    const response = await fetch(
      url,
      json({ email: 'x@example.com', password: 'pw', code: '123 456' }),
    );
    expect(response.status).toBe(200);
    expect(stub.signInInputs[0]!.code).toBeInstanceOf(Secret);
    expect(stub.signInInputs[0]!.code!.reveal()).toBe('123 456');
  });

  it('refuses a code that is not a string or is far too long, before the service runs', async () => {
    const stub = freshStub();
    const url = await start(() => stubService(stub));
    for (const code of [123456, ['1'], { a: 1 }, 'x'.repeat(65)]) {
      const response = await fetch(url, json({ email: 'x@example.com', password: 'pw', code }));
      expect(response.status).toBe(400);
    }
    expect(stub.signInInputs).toHaveLength(0);
  });

  it('answers a rate limit with 429 and Retry-After in seconds', async () => {
    const stub = freshStub();
    stub.signInResult = { status: 'rate_limited', retryAfterMs: 61_000 };
    const url = await start(() => stubService(stub));
    const response = await fetch(url, json({ email: 'x@example.com', password: 'pw' }));
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('61');
  });

  it('answers 503 when the limit store is down', async () => {
    const stub = freshStub();
    stub.signInResult = { status: 'unavailable' };
    const url = await start(() => stubService(stub));
    const response = await fetch(url, json({ email: 'x@example.com', password: 'pw' }));
    expect(response.status).toBe(503);
  });

  it('answers 503 without the error text when the store throws', async () => {
    const stub = freshStub();
    stub.signInResult = new Error('ER_ACCESS_DENIED for mysql://app:secret@db');
    const url = await start(() => stubService(stub));
    const response = await fetch(url, json({ email: 'x@example.com', password: 'pw' }));
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('mysql');
  });

  it('refuses a body that is not JSON, with 415 when the media type is wrong', async () => {
    const stub = freshStub();
    const url = await start(() => stubService(stub));
    const form = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'email=a&password=b',
    });
    expect(form.status).toBe(415);
    const broken = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not json',
    });
    expect(broken.status).toBe(400);
    expect(stub.signInInputs).toHaveLength(0);
  });

  it('refuses a body larger than 4 KiB before it is parsed', async () => {
    const stub = freshStub();
    const url = await start(() => stubService(stub));
    const response = await fetch(url, json({ email: 'x@example.com', password: 'p'.repeat(5000) }));
    expect(response.status).toBe(413);
    expect(stub.signInInputs).toHaveLength(0);
  });

  it('refuses a sign-in from a different origin, with 403, before any credential is checked', async () => {
    const stub = freshStub();
    const url = await start(() => stubService(stub));
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ email: 'owner@example.com', password: 'pw' }),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'origin_mismatch' });
    expect(stub.signInInputs).toHaveLength(0);
  });

  it('accepts a sign-in whose Origin names this server', async () => {
    const stub = freshStub();
    const url = await start(() => stubService(stub));
    const host = new URL(url).host;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: `http://${host}` },
      body: JSON.stringify({ email: 'owner@example.com', password: 'pw' }),
    });
    expect(response.status).toBe(200);
  });

  it('answers 401 when the body is well formed but the credentials are wrong', async () => {
    const stub = freshStub();
    stub.signInResult = { status: 'invalid_credentials' };
    const url = await start(() => stubService(stub));
    const response = await fetch(url, json({ email: 'x@example.com', password: 'pw' }));
    expect(response.status).toBe(401);
  });

  it('answers 503 while the service is not ready', async () => {
    const url = await start(() => undefined);
    const response = await fetch(url, json({ email: 'x@example.com', password: 'pw' }));
    expect(response.status).toBe(503);
  });
});

describe('GET /v1/session (current session)', () => {
  it('returns the user and CSRF token for a valid session cookie', async () => {
    const stub = freshStub();
    const url = await start(() => stubService(stub));
    const response = await fetch(url, { headers: { Cookie: `${SESSION_COOKIE}=${TOKEN}` } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ userId: 'user-1', role: 'owner', csrfToken: CSRF });
  });

  it('returns 401 and clears the cookie when the session is no longer valid', async () => {
    const stub = freshStub();
    stub.authenticateResult = { status: 'invalid' };
    const url = await start(() => stubService(stub));
    const response = await fetch(url, { headers: { Cookie: `${SESSION_COOKIE}=${TOKEN}` } });
    expect(response.status).toBe(401);
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
  });

  it('returns 401 without a cookie', async () => {
    const url = await start(() => stubService(freshStub()));
    expect((await fetch(url)).status).toBe(401);
  });
});

describe('DELETE /v1/session (sign-out with CSRF check)', () => {
  it('refuses a sign-out without the CSRF header and ends nothing', async () => {
    const stub = freshStub();
    const url = await start(() => stubService(stub));
    const response = await fetch(url, {
      method: 'DELETE',
      headers: { Cookie: `${SESSION_COOKIE}=${TOKEN}` },
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'csrf_failed' });
    expect(stub.signOutCalls).toHaveLength(0);
  });

  it('refuses a sign-out with a wrong CSRF token', async () => {
    const stub = freshStub();
    const url = await start(() => stubService(stub));
    const response = await fetch(url, {
      method: 'DELETE',
      headers: { Cookie: `${SESSION_COOKIE}=${TOKEN}`, 'X-CSRF-Token': 'b'.repeat(64) },
    });
    expect(response.status).toBe(403);
    expect(stub.signOutCalls).toHaveLength(0);
  });

  it('ends the session and clears the cookie with the right CSRF token', async () => {
    const stub = freshStub();
    const url = await start(() => stubService(stub));
    const response = await fetch(url, {
      method: 'DELETE',
      headers: { Cookie: `${SESSION_COOKIE}=${TOKEN}`, 'X-CSRF-Token': CSRF },
    });
    expect(response.status).toBe(204);
    expect(stub.signOutCalls).toEqual([TOKEN]);
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
  });
});

describe('other methods', () => {
  it('answers 405 with the allowed methods', async () => {
    const url = await start(() => stubService(freshStub()));
    const response = await fetch(url, { method: 'PUT' });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, POST, DELETE');
  });
});
