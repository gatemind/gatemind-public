import type { IncomingMessage, ServerResponse } from 'node:http';
import { type DeclaredRoute, type Role, declareRoute } from '@gatemind/auth';
import { FIRST_ADMIN_PATH, SETUP_STATUS_PATH } from './setup-route';
import { SESSION_PATH } from './sign-in-route';

/** The user-management endpoints (Story 1.11). Owners and Admins act; Members are denied. */
export const USERS_PATH = '/v1/users';
export const USER_ROLE_PATH = '/v1/users/:id/role';
export const USER_PATH = '/v1/users/:id';

/** The caller's own account security: TOTP and sessions (Story 1.12). Any signed-in role. */
export const TOTP_PATH = '/v1/account/totp';
export const TOTP_CONFIRM_PATH = '/v1/account/totp/confirm';
export const TOTP_DISABLE_PATH = '/v1/account/totp/disable';
export const BACKUP_CODES_PATH = '/v1/account/totp/backup-codes';
export const ACCOUNT_SESSIONS_PATH = '/v1/account/sessions';
export const ACCOUNT_SESSION_PATH = '/v1/account/sessions/:id';
export const ACCOUNT_PREFIX = '/v1/account/';

const MANAGE_USERS: readonly Role[] = ['owner', 'admin'];
const ANY_SIGNED_IN: readonly Role[] = ['owner', 'admin', 'member'];

/**
 * Every endpoint the server exposes, with its access (Story 1.11, AC3). A route that is not in
 * this table is denied by default: `declareRoute` refuses a declaration without access, and the
 * build-check spec fails when a known path is missing here.
 */
export const ROUTE_TABLE: readonly DeclaredRoute[] = [
  declareRoute({ method: 'POST', path: SESSION_PATH, access: { kind: 'public' } }),
  declareRoute({
    method: 'GET',
    path: SESSION_PATH,
    access: { kind: 'roles', roles: ANY_SIGNED_IN },
  }),
  declareRoute({
    method: 'DELETE',
    path: SESSION_PATH,
    access: { kind: 'roles', roles: ANY_SIGNED_IN },
  }),
  declareRoute({ method: 'POST', path: FIRST_ADMIN_PATH, access: { kind: 'public' } }),
  // Story 1.13: a public, read-only boolean the dashboard needs before anyone can sign in.
  declareRoute({ method: 'GET', path: SETUP_STATUS_PATH, access: { kind: 'public' } }),
  // Story 1.13, gap G2: the users screen lists who exists. Owners and Admins only.
  declareRoute({
    method: 'GET',
    path: USERS_PATH,
    access: { kind: 'roles', roles: MANAGE_USERS },
  }),
  declareRoute({
    method: 'POST',
    path: USERS_PATH,
    access: { kind: 'roles', roles: MANAGE_USERS },
  }),
  declareRoute({
    method: 'PUT',
    path: USER_ROLE_PATH,
    access: { kind: 'roles', roles: MANAGE_USERS },
  }),
  declareRoute({
    method: 'DELETE',
    path: USER_PATH,
    access: { kind: 'roles', roles: MANAGE_USERS },
  }),
  declareRoute({ method: 'GET', path: TOTP_PATH, access: { kind: 'roles', roles: ANY_SIGNED_IN } }),
  declareRoute({
    method: 'POST',
    path: TOTP_PATH,
    access: { kind: 'roles', roles: ANY_SIGNED_IN },
  }),
  declareRoute({
    method: 'POST',
    path: TOTP_CONFIRM_PATH,
    access: { kind: 'roles', roles: ANY_SIGNED_IN },
  }),
  declareRoute({
    method: 'POST',
    path: TOTP_DISABLE_PATH,
    access: { kind: 'roles', roles: ANY_SIGNED_IN },
  }),
  declareRoute({
    method: 'POST',
    path: BACKUP_CODES_PATH,
    access: { kind: 'roles', roles: ANY_SIGNED_IN },
  }),
  declareRoute({
    method: 'GET',
    path: ACCOUNT_SESSIONS_PATH,
    access: { kind: 'roles', roles: ANY_SIGNED_IN },
  }),
  declareRoute({
    method: 'DELETE',
    path: ACCOUNT_SESSION_PATH,
    access: { kind: 'roles', roles: ANY_SIGNED_IN },
  }),
];

/** The routes this module answers. Sign-in and setup paths keep their own handlers. */
export const USER_ROUTES: readonly DeclaredRoute[] = ROUTE_TABLE.filter((route) =>
  route.path.startsWith(`${USERS_PATH}`),
);

/** The account-security routes (Story 1.12). */
export const ACCOUNT_ROUTES: readonly DeclaredRoute[] = ROUTE_TABLE.filter((route) =>
  route.path.startsWith(ACCOUNT_PREFIX),
);

export interface RouteMatch {
  readonly route: DeclaredRoute;
  readonly params: Readonly<Record<string, string>>;
}

/** Matches a method and a path (no query string) against the table. `:name` matches one segment. */
export function matchRoute(
  table: readonly DeclaredRoute[],
  method: string,
  path: string,
):
  | { readonly kind: 'match'; readonly match: RouteMatch }
  | { readonly kind: 'method_not_allowed'; readonly allow: string[] }
  | undefined {
  const allow: string[] = [];
  for (const route of table) {
    const params = matchPath(route.path, path);
    if (params === undefined) continue;
    if (route.method === method) return { kind: 'match', match: { route, params } };
    allow.push(route.method);
  }
  return allow.length > 0 ? { kind: 'method_not_allowed', allow: [...new Set(allow)] } : undefined;
}

function matchPath(template: string, path: string): Record<string, string> | undefined {
  const wanted = template.split('/');
  const actual = path.split('/');
  if (wanted.length !== actual.length) return undefined;
  const params: Record<string, string> = {};
  for (let i = 0; i < wanted.length; i += 1) {
    const part = wanted[i]!;
    const value = actual[i]!;
    if (part.startsWith(':')) {
      if (value === '') return undefined;
      let decoded: string;
      try {
        decoded = decodeURIComponent(value);
      } catch {
        return undefined;
      }
      params[part.slice(1)] = decoded;
    } else if (part !== value) {
      return undefined;
    }
  }
  return params;
}

/**
 * Default deny for the whole server (Story 1.11, AC3). A request whose path is not declared in
 * `ROUTE_TABLE` never reaches a handler; the server answers it with its own 404. A declared path
 * with a method it does not allow still reaches its handler, which answers 405.
 */
export function onlyDeclaredRoutes(
  handler: (request: IncomingMessage, response: ServerResponse) => boolean,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  return (request, response) => {
    const path = request.url?.split('?')[0] ?? '';
    if (matchRoute(ROUTE_TABLE, request.method ?? '', path) === undefined) return false;
    return handler(request, response);
  };
}
