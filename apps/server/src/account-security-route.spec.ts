import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  AuthenticateResult,
  SessionSummary,
  SignInService,
  TotpService,
} from '@gatemind/auth';
import { Secret } from '@gatemind/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAccountSecurityRoute } from './account-security-route';
import { CSRF_HEADER, SESSION_COOKIE } from './sign-in-route';

/** Story 1.12: the caller's own TOTP and sessions over HTTP (AC1 to AC4, SEC-001, SEC-050). */
const TOKEN = 'gmss_test-session-token-value-0123456789';
const CSRF = 'c'.repeat(64);
const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const URI = `otpauth://totp/Gatemind:me%40example.com?secret=${SECRET}&issuer=Gatemind`;
const BACKUP = ['abcde-fghjk', 'mnpqr-stvwx'];

function session(
  role: 'owner' | 'admin' | 'member' = 'member',
  sessionId = 'sid-current',
): AuthenticateResult {
  return { status: 'ok', userId: `${role}-1`, role, sessionId, csrfToken: CSRF };
}

function signInStub(
  result: AuthenticateResult,
  overrides: Partial<SignInService> = {},
): SignInService {
  return {
    async signIn() {
      throw new Error('not used');
    },
    async authenticate() {
      return result;
    },
    async signOut() {
      return true;
    },
    async listSessions() {
      return [];
    },
    async revokeUserSession() {
      return 'revoked';
    },
    ...overrides,
  };
}

function totpStub(overrides: Partial<TotpService> = {}): TotpService {
  return {
    async begin() {
      return { status: 'pending', secret: new Secret(SECRET), uri: new Secret(URI) };
    },
    async confirm() {
      return { status: 'enabled', backupCodes: BACKUP.map((code) => new Secret(code)) };
    },
    async disable() {
      return { status: 'disabled' };
    },
    async regenerateBackupCodes() {
      return { status: 'regenerated', backupCodes: BACKUP.map((code) => new Secret(code)) };
    },
    async status() {
      return { enabled: false, pending: false, backupCodesRemaining: 0 };
    },
    async verify() {
      return 'invalid';
    },
    ...overrides,
  };
}

let server: Server | undefined;

afterEach(async () => {
  if (server === undefined) return;
  await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
});

async function start(options: {
  signIn?: SignInService | undefined;
  totp?: TotpService | undefined;
}): Promise<string> {
  const route = createAccountSecurityRoute({
    signIn: () => ('signIn' in options ? options.signIn : signInStub(session())),
    totp: () => ('totp' in options ? options.totp : totpStub()),
  });
  server = createServer((request, response) => {
    if (!route(request, response)) {
      response.writeHead(404);
      response.end();
    }
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function authed(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Cookie: `${SESSION_COOKIE}=${TOKEN}`,
    [CSRF_HEADER]: CSRF,
    ...extra,
  };
}
const withCode = (code: unknown = '123456') => JSON.stringify({ code });
const post = (path: string, body = withCode(), headers = authed()) => ({
  method: 'POST',
  headers,
  body,
  path,
});

async function call(base: string, request: ReturnType<typeof post>): Promise<Response> {
  const { path, ...init } = request;
  return fetch(`${base}${path}`, init);
}

describe('checks that run before anything else (SEC-001)', () => {
  const routes = [
    ['GET', '/v1/account/totp'],
    ['POST', '/v1/account/totp'],
    ['POST', '/v1/account/totp/confirm'],
    ['POST', '/v1/account/totp/disable'],
    ['POST', '/v1/account/totp/backup-codes'],
    ['GET', '/v1/account/sessions'],
    ['DELETE', '/v1/account/sessions/sid-other'],
  ] as const;

  it.each(routes)(
    '%s %s answers 401 without a session cookie and touches no service',
    async (method, path) => {
      const totp = totpStub({ begin: vi.fn(), confirm: vi.fn(), status: vi.fn() });
      const base = await start({ totp });
      const response = await fetch(`${base}${path}`, { method });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'unauthenticated' });
      expect(totp.begin).not.toHaveBeenCalled();
      expect(totp.status).not.toHaveBeenCalled();
    },
  );

  it('answers 401 and clears the cookie when the session is no longer valid', async () => {
    const base = await start({ signIn: signInStub({ status: 'invalid' }) });
    const response = await fetch(`${base}/v1/account/sessions`, { headers: authed() });
    expect(response.status).toBe(401);
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
  });

  it('refuses a cross-site origin before the session is even read', async () => {
    const authenticate = vi.fn();
    const base = await start({
      signIn: signInStub(session(), { authenticate }),
    });
    const response = await fetch(`${base}/v1/account/totp`, {
      method: 'POST',
      headers: authed({ Origin: 'https://evil.example' }),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'origin_mismatch' });
    expect(authenticate).not.toHaveBeenCalled();
  });

  it.each(['POST', 'DELETE'])(
    'refuses a %s without the CSRF token of the session',
    async (method) => {
      const totp = totpStub({ begin: vi.fn() });
      const revoke = vi.fn();
      const base = await start({
        totp,
        signIn: signInStub(session(), { revokeUserSession: revoke }),
      });
      const path = method === 'POST' ? '/v1/account/totp' : '/v1/account/sessions/sid-other';
      for (const csrf of [undefined, 'wrong']) {
        const headers = authed();
        if (csrf === undefined) delete headers[CSRF_HEADER];
        else headers[CSRF_HEADER] = csrf;
        const response = await fetch(`${base}${path}`, { method, headers });
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: 'csrf_failed' });
      }
      expect(totp.begin).not.toHaveBeenCalled();
      expect(revoke).not.toHaveBeenCalled();
    },
  );

  it('needs no CSRF token for the two read-only routes', async () => {
    const base = await start({});
    const headers = authed();
    delete headers[CSRF_HEADER];
    expect((await fetch(`${base}/v1/account/totp`, { headers })).status).toBe(200);
    expect((await fetch(`${base}/v1/account/sessions`, { headers })).status).toBe(200);
  });

  it('answers 503 while a service is not ready', async () => {
    for (const options of [{ signIn: undefined }, { totp: undefined }]) {
      const base = await start(options);
      const response = await fetch(`${base}/v1/account/totp`, { headers: authed() });
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('5');
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  it('answers 405 with the allowed methods on a declared path', async () => {
    const base = await start({});
    const response = await fetch(`${base}/v1/account/totp/confirm`, {
      method: 'GET',
      headers: authed(),
    });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
  });

  it('does not answer paths outside the account routes', async () => {
    const base = await start({});
    expect((await fetch(`${base}/v1/users`, { headers: authed() })).status).toBe(404);
  });
});

describe('any signed-in role may manage its own account', () => {
  it.each(['owner', 'admin', 'member'] as const)('%s can read its TOTP status', async (role) => {
    const status = vi.fn(async () => ({ enabled: true, pending: false, backupCodesRemaining: 7 }));
    const base = await start({
      signIn: signInStub(session(role)),
      totp: totpStub({ status }),
    });
    const response = await fetch(`${base}/v1/account/totp`, { headers: authed() });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      enabled: true,
      pending: false,
      backupCodesRemaining: 7,
    });
    expect(status).toHaveBeenCalledWith(`${role}-1`);
  });

  it('denies a session whose role is not a known role', async () => {
    const base = await start({
      signIn: signInStub({
        status: 'ok',
        userId: 'u',
        role: 'superuser',
        sessionId: 's',
        csrfToken: CSRF,
      }),
    });
    const response = await fetch(`${base}/v1/account/totp`, { headers: authed() });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'forbidden' });
  });
});

describe('POST /v1/account/totp (start enrolment, AC1)', () => {
  it('returns the secret and the otpauth URI once, never cached', async () => {
    const begin = vi.fn(totpStub().begin);
    const base = await start({ totp: totpStub({ begin }) });
    const response = await fetch(`${base}/v1/account/totp`, {
      method: 'POST',
      headers: authed(),
    });
    expect(response.status).toBe(201);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      status: 'pending',
      secret: SECRET,
      otpauthUri: URI,
    });
    expect(begin).toHaveBeenCalledWith('member-1');
  });

  it('never takes the user from the request: a user id in the body or query is ignored', async () => {
    const begin = vi.fn(totpStub().begin);
    const base = await start({ totp: totpStub({ begin }) });
    await fetch(`${base}/v1/account/totp?userId=victim`, {
      method: 'POST',
      headers: authed(),
      body: JSON.stringify({ userId: 'victim' }),
    });
    expect(begin).toHaveBeenCalledWith('member-1');
  });

  it('answers 409 when TOTP is already on', async () => {
    const base = await start({
      totp: totpStub({ begin: async () => ({ status: 'already_enabled' }) }),
    });
    const response = await fetch(`${base}/v1/account/totp`, { method: 'POST', headers: authed() });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'already_enabled' });
  });
});

describe('POST /v1/account/totp/confirm (AC1)', () => {
  it('turns TOTP on and returns the backup codes once', async () => {
    const confirm = vi.fn(totpStub().confirm);
    const base = await start({ totp: totpStub({ confirm }) });
    const response = await call(base, post('/v1/account/totp/confirm', withCode('123 456')));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ status: 'enabled', backupCodes: BACKUP });
    expect(confirm).toHaveBeenCalledWith('member-1', '123 456');
  });

  it.each([
    [{ status: 'invalid_code' }, 400, 'invalid_code'],
    [{ status: 'no_pending' }, 409, 'no_pending_enrolment'],
    [{ status: 'already_enabled' }, 409, 'already_enabled'],
  ] as const)('maps %j to %i %s', async (result, status, error) => {
    const base = await start({ totp: totpStub({ confirm: async () => result }) });
    const response = await call(base, post('/v1/account/totp/confirm'));
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
  });

  it('answers 429 with Retry-After in whole seconds when limited', async () => {
    const base = await start({
      totp: totpStub({
        confirm: async () => ({ status: 'rate_limited', retryAfterMs: 61_500 }),
      }),
    });
    const response = await call(base, post('/v1/account/totp/confirm'));
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('62');
  });

  it('answers 503 when the limit store is down (fail closed)', async () => {
    const base = await start({
      totp: totpStub({ confirm: async () => ({ status: 'unavailable' }) }),
    });
    const response = await call(base, post('/v1/account/totp/confirm'));
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
  });

  it('refuses a missing, empty, non-string or oversized code before the service runs', async () => {
    const confirm = vi.fn();
    const base = await start({ totp: totpStub({ confirm }) });
    for (const body of [
      '{}',
      withCode(''),
      withCode(123456),
      withCode(null),
      withCode('1'.repeat(65)),
      'not json',
      '[]',
      '',
    ]) {
      const response = await call(base, post('/v1/account/totp/confirm', body));
      expect(response.status, body).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_request' });
    }
    expect(confirm).not.toHaveBeenCalled();
  });

  it('refuses a body that is not JSON with 415 and one that is large with 413', async () => {
    const confirm = vi.fn();
    const base = await start({ totp: totpStub({ confirm }) });
    const wrongType = await call(
      base,
      post('/v1/account/totp/confirm', withCode(), authed({ 'Content-Type': 'text/plain' })),
    );
    expect(wrongType.status).toBe(415);
    const large = await call(base, post('/v1/account/totp/confirm', withCode('1'.repeat(5000))));
    expect(large.status).toBe(413);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('never sends the error text of a failing service (SEC-050)', async () => {
    const base = await start({
      totp: totpStub({
        confirm: async () => {
          throw new Error(`decrypt failed for ${SECRET}`);
        },
      }),
    });
    const response = await call(base, post('/v1/account/totp/confirm'));
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(text).not.toContain(SECRET);
    expect(JSON.parse(text)).toEqual({ error: 'unavailable' });
  });
});

describe('POST /v1/account/totp/disable and backup-codes', () => {
  it('disables with a valid code and answers 204 with no body', async () => {
    const disable = vi.fn(totpStub().disable);
    const base = await start({ totp: totpStub({ disable }) });
    const response = await call(base, post('/v1/account/totp/disable'));
    expect(response.status).toBe(204);
    expect(await response.text()).toBe('');
    expect(disable).toHaveBeenCalledWith('member-1', '123456');
  });

  it.each([
    [{ status: 'invalid_code' }, 400, 'invalid_code'],
    [{ status: 'not_enabled' }, 409, 'not_enabled'],
  ] as const)('disable maps %j to %i', async (result, status, error) => {
    const base = await start({ totp: totpStub({ disable: async () => result }) });
    const response = await call(base, post('/v1/account/totp/disable'));
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
  });

  it('disable answers 429 and 503 for the two limit outcomes', async () => {
    const limited = await start({
      totp: totpStub({ disable: async () => ({ status: 'rate_limited', retryAfterMs: 1000 }) }),
    });
    expect((await call(limited, post('/v1/account/totp/disable'))).status).toBe(429);
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    const down = await start({
      totp: totpStub({ disable: async () => ({ status: 'unavailable' }) }),
    });
    expect((await call(down, post('/v1/account/totp/disable'))).status).toBe(503);
  });

  it('regenerates backup codes with a valid code and returns them once', async () => {
    const regenerate = vi.fn(totpStub().regenerateBackupCodes);
    const base = await start({ totp: totpStub({ regenerateBackupCodes: regenerate }) });
    const response = await call(base, post('/v1/account/totp/backup-codes'));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ backupCodes: BACKUP });
    expect(regenerate).toHaveBeenCalledWith('member-1', '123456');
  });

  it.each([
    [{ status: 'invalid_code' }, 400, 'invalid_code'],
    [{ status: 'not_enabled' }, 409, 'not_enabled'],
  ] as const)('backup-codes maps %j to %i', async (result, status, error) => {
    const base = await start({
      totp: totpStub({ regenerateBackupCodes: async () => result }),
    });
    const response = await call(base, post('/v1/account/totp/backup-codes'));
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
  });
});

describe('sessions: list and revoke (AC3)', () => {
  const summary = (id: string, current: boolean): SessionSummary => ({
    id,
    current,
    createdAt: new Date('2026-11-04T10:00:00Z'),
    lastSeenAt: new Date('2026-11-04T10:05:00Z'),
    expiresAt: new Date('2026-11-04T10:35:00Z'),
  });

  it("lists the caller's own sessions, marks the current one and shows no token", async () => {
    const listSessions = vi.fn(async () => [
      summary('sid-current', true),
      summary('sid-old', false),
    ]);
    const base = await start({ signIn: signInStub(session(), { listSessions }) });
    const response = await fetch(`${base}/v1/account/sessions`, { headers: authed() });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({
      sessions: [
        {
          id: 'sid-current',
          current: true,
          createdAt: '2026-11-04T10:00:00.000Z',
          lastSeenAt: '2026-11-04T10:05:00.000Z',
          expiresAt: '2026-11-04T10:35:00.000Z',
        },
        {
          id: 'sid-old',
          current: false,
          createdAt: '2026-11-04T10:00:00.000Z',
          lastSeenAt: '2026-11-04T10:05:00.000Z',
          expiresAt: '2026-11-04T10:35:00.000Z',
        },
      ],
    });
    expect(text).not.toContain(TOKEN);
    expect(listSessions).toHaveBeenCalledWith({
      userId: 'member-1',
      currentSessionId: 'sid-current',
    });
  });

  it('never takes the user from the request: a user id in the query is ignored', async () => {
    const listSessions = vi.fn(async () => []);
    const base = await start({ signIn: signInStub(session(), { listSessions }) });
    await fetch(`${base}/v1/account/sessions?userId=victim`, { headers: authed() });
    expect(listSessions).toHaveBeenCalledWith({
      userId: 'member-1',
      currentSessionId: 'sid-current',
    });
  });

  it('revokes another session of the caller and keeps the browser cookie', async () => {
    const revoke = vi.fn(async () => 'revoked' as const);
    const base = await start({ signIn: signInStub(session(), { revokeUserSession: revoke }) });
    const response = await fetch(`${base}/v1/account/sessions/sid-other`, {
      method: 'DELETE',
      headers: authed(),
    });
    expect(response.status).toBe(204);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(revoke).toHaveBeenCalledWith({ userId: 'member-1', sessionId: 'sid-other' });
  });

  it('clears the cookie when the caller revokes the session that made the request', async () => {
    const base = await start({});
    const response = await fetch(`${base}/v1/account/sessions/sid-current`, {
      method: 'DELETE',
      headers: authed(),
    });
    expect(response.status).toBe(204);
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
  });

  it("answers 404 for a session that is not the caller's or does not exist", async () => {
    const base = await start({
      signIn: signInStub(session(), { revokeUserSession: async () => 'not_found' }),
    });
    const response = await fetch(`${base}/v1/account/sessions/sid-of-someone-else`, {
      method: 'DELETE',
      headers: authed(),
    });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'not_found' });
  });

  it('decodes the session id from the path and answers 503 without text when the store fails', async () => {
    const revoke = vi.fn(async () => {
      throw new Error('ER_ACCESS_DENIED for user gatemind');
    });
    const base = await start({ signIn: signInStub(session(), { revokeUserSession: revoke }) });
    const response = await fetch(`${base}/v1/account/sessions/a%20b`, {
      method: 'DELETE',
      headers: authed(),
    });
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('ER_ACCESS_DENIED');
    expect(revoke).toHaveBeenCalledWith({ userId: 'member-1', sessionId: 'a b' });
  });
});
