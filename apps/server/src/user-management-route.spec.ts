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
    const response = await fetch(`${base}/v1/users`, { method: 'GET', headers: authed() });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
  });

  it('leaves paths it does not own to the next handler', async () => {
    const base = await start({ signIn: signInStub(session('owner')), users: usersStub() });
    const response = await fetch(`${base}/v1/session`, { method: 'GET', headers: authed() });
    expect(response.status).toBe(404);
  });
});
