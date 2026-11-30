import { declareRoute, UndeclaredAccessError } from '@gatemind/auth';
import { describe, expect, it, vi } from 'vitest';
import { FIRST_ADMIN_PATH, SETUP_STATUS_PATH } from './setup-route';
import {
  ACCOUNT_PREFIX,
  ACCOUNT_ROUTES,
  ACCOUNT_SESSIONS_PATH,
  ACCOUNT_SESSION_PATH,
  BACKUP_CODES_PATH,
  ROUTE_TABLE,
  TOTP_CONFIRM_PATH,
  TOTP_DISABLE_PATH,
  TOTP_PATH,
  USERS_PATH,
  USER_PATH,
  USER_ROLE_PATH,
  matchRoute,
  onlyDeclaredRoutes,
} from './route-table';
import { SESSION_PATH } from './sign-in-route';

/**
 * Build check (Story 1.11, AC3): every endpoint the server exposes carries an access declaration,
 * and a route without one cannot be registered. This runs in the normal test target, so a route
 * added without access fails the build.
 */
describe('route access declarations (AC3, build check)', () => {
  it('declares access on every route in the table', () => {
    for (const route of ROUTE_TABLE) {
      expect(route.access, `${route.method} ${route.path}`).toBeDefined();
      if (route.access.kind === 'roles') {
        expect(route.access.roles.length, `${route.method} ${route.path}`).toBeGreaterThan(0);
      }
    }
  });

  it('covers every path the server exposes', () => {
    const declared = new Set(ROUTE_TABLE.map((route) => route.path));
    for (const path of [
      SESSION_PATH,
      FIRST_ADMIN_PATH,
      SETUP_STATUS_PATH,
      USERS_PATH,
      USER_ROLE_PATH,
      USER_PATH,
      TOTP_PATH,
      TOTP_CONFIRM_PATH,
      TOTP_DISABLE_PATH,
      BACKUP_CODES_PATH,
      ACCOUNT_SESSIONS_PATH,
      ACCOUNT_SESSION_PATH,
    ]) {
      expect(declared.has(path), `${path} has no access declaration`).toBe(true);
    }
  });

  it('makes only the sign-in, first-Admin setup and setup-status routes public', () => {
    const publicRoutes = ROUTE_TABLE.filter((route) => route.access.kind === 'public')
      .map((route) => `${route.method} ${route.path}`)
      .sort();
    expect(publicRoutes).toEqual(
      [`POST ${FIRST_ADMIN_PATH}`, `GET ${SETUP_STATUS_PATH}`, `POST ${SESSION_PATH}`].sort(),
    );
  });

  it('limits user management to Owners and Admins', () => {
    const userRoutes = ROUTE_TABLE.filter((route) => route.path.startsWith(USERS_PATH));
    expect(userRoutes.length).toBeGreaterThan(0);
    for (const route of userRoutes) {
      expect(route.access).toEqual({ kind: 'roles', roles: ['owner', 'admin'] });
    }
  });

  it('declares the read-only user list for Owners and Admins only (Story 1.13)', () => {
    const found = matchRoute(ROUTE_TABLE, 'GET', USERS_PATH);
    expect(found?.kind).toBe('match');
    if (found?.kind === 'match') {
      expect(found.match.route.access).toEqual({ kind: 'roles', roles: ['owner', 'admin'] });
    }
  });

  it('lets every signed-in role manage its own account, and nobody else is let in (Story 1.12)', () => {
    expect(ACCOUNT_ROUTES.length).toBe(7);
    for (const route of ACCOUNT_ROUTES) {
      expect(route.path.startsWith(ACCOUNT_PREFIX)).toBe(true);
      expect(route.access, `${route.method} ${route.path}`).toEqual({
        kind: 'roles',
        roles: ['owner', 'admin', 'member'],
      });
    }
  });

  it('matches the session id of an account session and nothing without one', () => {
    const found = matchRoute(ROUTE_TABLE, 'DELETE', '/v1/account/sessions/sid-1');
    expect(found?.kind).toBe('match');
    if (found?.kind === 'match') expect(found.match.params).toEqual({ id: 'sid-1' });
    expect(matchRoute(ROUTE_TABLE, 'DELETE', '/v1/account/sessions/')).toBeUndefined();
  });

  it('refuses a route declared without access (denied by default)', () => {
    expect(() => declareRoute({ method: 'POST', path: '/v1/unguarded' })).toThrow(
      UndeclaredAccessError,
    );
    expect(() =>
      declareRoute({ method: 'POST', path: '/v1/unguarded', access: { kind: 'roles', roles: [] } }),
    ).toThrow(UndeclaredAccessError);
  });

  it('matches a parameterised path and rejects an empty id segment', () => {
    const found = matchRoute(ROUTE_TABLE, 'PUT', '/v1/users/user-42/role');
    expect(found?.kind).toBe('match');
    if (found?.kind === 'match') expect(found.match.params).toEqual({ id: 'user-42' });

    expect(matchRoute(ROUTE_TABLE, 'PUT', '/v1/users//role')).toBeUndefined();
  });
});

describe('server-wide default deny (AC3)', () => {
  function fakeRequest(method: string, url: string) {
    return { method, url } as unknown as import('node:http').IncomingMessage;
  }

  it('never calls a handler for a path nobody declared', () => {
    const handler = vi.fn(() => true);
    const gated = onlyDeclaredRoutes(handler);
    expect(gated(fakeRequest('GET', '/v1/secret-admin'), {} as never)).toBe(false);
    expect(handler).not.toHaveBeenCalled();
  });

  it('lets a declared path through to its handler, even with a wrong method', () => {
    const handler = vi.fn(() => true);
    const gated = onlyDeclaredRoutes(handler);
    expect(gated(fakeRequest('POST', '/v1/users?x=1'), {} as never)).toBe(true);
    expect(gated(fakeRequest('PATCH', '/v1/users'), {} as never)).toBe(true);
    expect(handler).toHaveBeenCalledTimes(2);
  });
});
