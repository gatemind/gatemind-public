import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  AuthenticateResult,
  CreateUserResult,
  SignInService,
  UserManagementService,
} from '@gatemind/auth';
import { Secret } from '@gatemind/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createUserManagementRoute } from './user-management-route';
import { CSRF_HEADER, SESSION_COOKIE } from './sign-in-route';

const TOKEN = 'gmss_test-session-token-value-0123456789';
const CSRF = 'b'.repeat(64);

function signInStub(session: AuthenticateResult): SignInService {
  return {
    async signIn() {
      throw new Error('not used');
    },
    async authenticate() {
      return session;
    },
    async signOut() {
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

function session(role: 'owner' | 'admin' | 'member'): AuthenticateResult {
  return { status: 'ok', userId: `${role}-1`, role, sessionId: 'sid', csrfToken: CSRF };
}

function usersStub(overrides: Partial<UserManagementService> = {}) {
  const service: UserManagementService = {
    async listUsers() {
      return { status: 'ok', users: [] };
    },
    async createUser(): Promise<CreateUserResult> {
      return {
        status: 'created',
        userId: 'new-user',
        initialPassword: new Secret('one-time-pass'),
      };
    },
    async changeRole() {
      return { status: 'changed' };
    },
    async removeUser() {
      return { status: 'changed' };
    },
    ...overrides,
  };
  return service;
}

let server: Server | undefined;

afterEach(async () => {
  if (server === undefined) return;
  await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
});

async function start(options: {
  signIn: SignInService;
  users: UserManagementService;
}): Promise<string> {
  const route = createUserManagementRoute({
    signIn: () => options.signIn,
    users: () => options.users,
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

const NEW_USER = JSON.stringify({ email: 'new@example.com', role: 'member' });

describe('user-management routes (Story 1.11, AC2)', () => {
  it('answers 401 and does not call the service without a session', async () => {
    const users = usersStub({ createUser: vi.fn() });
    const base = await start({ signIn: signInStub({ status: 'invalid' }), users });
    const response = await fetch(`${base}/v1/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: NEW_USER,
    });
    expect(response.status).toBe(401);
    expect(users.createUser).not.toHaveBeenCalled();
  });

  it('denies a Member on the server, even with a valid session and CSRF token', async () => {
    const users = usersStub({ createUser: vi.fn() });
    const base = await start({ signIn: signInStub(session('member')), users });
    const response = await fetch(`${base}/v1/users`, {
      method: 'POST',
      headers: authed(),
      body: NEW_USER,
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'forbidden' });
    expect(users.createUser).not.toHaveBeenCalled();
  });

  it('refuses a cross-site origin before anything else', async () => {
    const users = usersStub({ createUser: vi.fn() });
    const base = await start({ signIn: signInStub(session('owner')), users });
    const response = await fetch(`${base}/v1/users`, {
      method: 'POST',
      headers: authed({ Origin: 'https://evil.example' }),
      body: NEW_USER,
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'origin_mismatch' });
  });

  it('refuses a state change without the CSRF token of the session', async () => {
    const users = usersStub({ createUser: vi.fn() });
    const base = await start({ signIn: signInStub(session('admin')), users });
    const response = await fetch(`${base}/v1/users`, {
      method: 'POST',
      headers: authed({ [CSRF_HEADER]: 'wrong' }),
      body: NEW_USER,
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'csrf_failed' });
    expect(users.createUser).not.toHaveBeenCalled();
  });

  it('lets an Admin create a user and returns the one-time password once', async () => {
    const createUser = vi.fn(async (): Promise<CreateUserResult> => ({
      status: 'created',
      userId: 'new-user',
      initialPassword: new Secret('one-time-pass'),
    }));
    const base = await start({
      signIn: signInStub(session('admin')),
      users: usersStub({ createUser }),
    });
    const response = await fetch(`${base}/v1/users`, {
      method: 'POST',
      headers: authed(),
      body: NEW_USER,
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      status: 'created',
      userId: 'new-user',
      role: 'member',
      initialPassword: 'one-time-pass',
    });
    expect(createUser).toHaveBeenCalledWith({
      actorUserId: 'admin-1',
      actorRole: 'admin',
      email: 'new@example.com',
      role: 'member',
    });
  });

  it('refuses a body that is not JSON before parsing it', async () => {
    const users = usersStub({ createUser: vi.fn() });
    const base = await start({ signIn: signInStub(session('owner')), users });
    const response = await fetch(`${base}/v1/users`, {
      method: 'POST',
      headers: authed({ 'Content-Type': 'text/plain' }),
      body: NEW_USER,
    });
    expect(response.status).toBe(415);
    expect(users.createUser).not.toHaveBeenCalled();
  });

  it('maps a last-Owner refusal to 409 and a missing role change to 404', async () => {
    const base = await start({
      signIn: signInStub(session('owner')),
      users: usersStub({
        changeRole: async () => ({ status: 'last_owner' }),
        removeUser: async () => ({ status: 'not_found' }),
      }),
    });
    const change = await fetch(`${base}/v1/users/some-owner/role`, {
      method: 'PUT',
      headers: authed(),
      body: JSON.stringify({ role: 'member' }),
    });
    expect(change.status).toBe(409);
    expect(await change.json()).toEqual({ error: 'last_owner' });

    const removal = await fetch(`${base}/v1/users/missing`, {
      method: 'DELETE',
      headers: authed(),
    });
    expect(removal.status).toBe(404);
  });

  it('answers 405 with the allowed methods for a known path', async () => {
    const base = await start({ signIn: signInStub(session('owner')), users: usersStub() });
    const response = await fetch(`${base}/v1/users`, { method: 'PATCH', headers: authed() });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, POST');
  });

  it('leaves paths it does not own to the next handler', async () => {
    const base = await start({ signIn: signInStub(session('owner')), users: usersStub() });
    const response = await fetch(`${base}/v1/session`, { method: 'GET', headers: authed() });
    expect(response.status).toBe(404);
  });
});

/**
 * Story 1.13, gap G2: the users screen needs to know who exists. A read-only list for Owners and
 * Admins. A read changes nothing, so it needs no CSRF token and no body, like `GET /v1/session`.
 */
describe('GET /v1/users (Story 1.13, FR-3, FR-17)', () => {
  const COOKIE_ONLY = { Cookie: `${SESSION_COOKIE}=${TOKEN}` };
  const summary = {
    id: 'u-1',
    email: 'one@example.com',
    role: 'owner' as const,
    createdAt: new Date('2026-11-04T10:00:00.000Z'),
  };

  it('lets an Owner and an Admin read the list, with the time as an ISO string', async () => {
    for (const role of ['owner', 'admin'] as const) {
      const listUsers = vi.fn(async () => ({ status: 'ok' as const, users: [summary] }));
      const base = await start({
        signIn: signInStub(session(role)),
        users: usersStub({ listUsers }),
      });
      const response = await fetch(`${base}/v1/users`, { headers: COOKIE_ONLY });
      expect(response.status, role).toBe(200);
      expect(await response.json()).toEqual({
        users: [
          {
            id: 'u-1',
            email: 'one@example.com',
            role: 'owner',
            createdAt: '2026-11-04T10:00:00.000Z',
          },
        ],
      });
      expect(listUsers).toHaveBeenCalledWith({ actorRole: role });
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  it('needs no CSRF token and no body, because a read changes nothing', async () => {
    const base = await start({ signIn: signInStub(session('owner')), users: usersStub() });
    const response = await fetch(`${base}/v1/users`, { headers: COOKIE_ONLY });
    expect(response.status).toBe(200);
  });

  it('answers 401 and does not call the service without a session', async () => {
    const users = usersStub({ listUsers: vi.fn() });
    const base = await start({ signIn: signInStub({ status: 'invalid' }), users });
    const response = await fetch(`${base}/v1/users`);
    expect(response.status).toBe(401);
    expect(users.listUsers).not.toHaveBeenCalled();
  });

  it('answers 401 and clears the cookie for a session that is no longer valid', async () => {
    const users = usersStub({ listUsers: vi.fn() });
    const base = await start({ signIn: signInStub({ status: 'invalid' }), users });
    const response = await fetch(`${base}/v1/users`, { headers: COOKIE_ONLY });
    expect(response.status).toBe(401);
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(users.listUsers).not.toHaveBeenCalled();
  });

  it('denies a Member on the server, even with a valid session', async () => {
    const users = usersStub({ listUsers: vi.fn() });
    const base = await start({ signIn: signInStub(session('member')), users });
    const response = await fetch(`${base}/v1/users`, { headers: COOKIE_ONLY });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'forbidden' });
    expect(users.listUsers).not.toHaveBeenCalled();
  });

  it('refuses a cross-site origin before anything else', async () => {
    const users = usersStub({ listUsers: vi.fn() });
    const base = await start({ signIn: signInStub(session('owner')), users });
    const response = await fetch(`${base}/v1/users`, {
      headers: { ...COOKIE_ONLY, Origin: 'https://evil.example' },
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'origin_mismatch' });
    expect(users.listUsers).not.toHaveBeenCalled();
  });

  it('fails with 503 when the store fails, and never sends the error text', async () => {
    const base = await start({
      signIn: signInStub(session('owner')),
      users: usersStub({
        listUsers: async () => {
          throw new Error('db password=hunter2 host=10.0.0.5');
        },
      }),
    });
    const response = await fetch(`${base}/v1/users`, { headers: COOKIE_ONLY });
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ error: 'unavailable' });
    expect(text).not.toContain('hunter2');
  });

  it('sends no-store and nosniff, because the list holds personal data', async () => {
    const base = await start({ signIn: signInStub(session('owner')), users: usersStub() });
    const response = await fetch(`${base}/v1/users`, { headers: COOKIE_ONLY });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  });
});
