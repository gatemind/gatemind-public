import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  type DeclaredRoute,
  type Role,
  type SignInService,
  type UserManagementService,
  decideAccess,
  isRole,
} from '@gatemind/auth';
import { Secret } from '@gatemind/types';
import { USER_ROUTES, matchRoute } from './route-table';
import {
  CSRF_HEADER,
  clearedSessionCookie,
  originAllowed,
  readSessionCookie,
  sameText,
} from './sign-in-route';

/** A user-management request is a few short fields. Anything larger is refused before it is parsed. */
const MAX_BODY_BYTES = 4 * 1024;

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

function mediaTypeOf(request: IncomingMessage): string {
  const raw = request.headers['content-type'] ?? '';
  return raw.split(';')[0]!.trim().toLowerCase();
}

function parseObject(text: string): Record<string, unknown> | undefined {
  if (text.trim() === '') return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export interface UserManagementRouteOptions {
  /** The sign-in service, which authenticates the session. `undefined` while the database is down. */
  readonly signIn: () => SignInService | undefined;
  readonly users: () => UserManagementService | undefined;
}

/**
 * Returns a request handler for the user-management endpoints (Story 1.11). It answers only paths
 * in `ROUTE_TABLE`; any other request is left to the next handler. Every request runs the same
 * checks in the same order: origin, session, CSRF, declared role, then the body.
 */
export function createUserManagementRoute(
  options: UserManagementRouteOptions,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  return (request, response) => {
    const path = request.url?.split('?')[0] ?? '';
    const found = matchRoute(USER_ROUTES, request.method ?? '', path);
    if (found === undefined) return false;
    if (found.kind === 'method_not_allowed') {
      void send(response, 405, { error: 'method_not_allowed' }, { Allow: found.allow.join(', ') });
      return true;
    }
    void handle(request, response, found.match.route, found.match.params, options);
    return true;
  };
}

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  route: DeclaredRoute,
  params: Readonly<Record<string, string>>,
  options: UserManagementRouteOptions,
): Promise<void> {
  if (!originAllowed(request)) return send(response, 403, { error: 'origin_mismatch' });

  const signIn = options.signIn();
  const users = options.users();
  if (signIn === undefined || users === undefined) {
    return send(response, 503, { error: 'unavailable' }, { 'Retry-After': '5' });
  }

  const token = readSessionCookie(request.headers.cookie);
  if (token === undefined) return send(response, 401, { error: 'unauthenticated' });

  let session;
  try {
    session = await signIn.authenticate(new Secret(token));
  } catch {
    return send(response, 503, { error: 'unavailable' }, { 'Retry-After': '5' });
  }
  if (session.status === 'invalid') {
    return send(
      response,
      401,
      { error: 'unauthenticated' },
      { 'Set-Cookie': clearedSessionCookie() },
    );
  }

  // State-changing routes: the CSRF token must match this session before anything else is read.
  // A read (GET) changes nothing, so it needs no token, like `GET /v1/session`.
  if (route.method !== 'GET') {
    const presented = request.headers[CSRF_HEADER];
    if (typeof presented !== 'string' || !sameText(presented, session.csrfToken)) {
      return send(response, 403, { error: 'csrf_failed' });
    }
  }

  if (!isRole(session.role)) return send(response, 403, { error: 'forbidden' });
  const actor: { readonly role: Role } = { role: session.role };
  const decision = decideAccess(route, actor);
  if (!decision.allowed) return send(response, 403, { error: 'forbidden' });

  if (route.method === 'GET') return listUsers(response, session.role, users);

  if (route.method === 'DELETE') {
    return dispatch(
      response,
      route,
      params,
      { userId: session.userId, role: session.role },
      undefined,
      users,
    );
  }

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
  const body = parseObject(text);
  if (body === undefined) return send(response, 400, { error: 'invalid_request' });

  return dispatch(
    response,
    route,
    params,
    { userId: session.userId, role: session.role },
    body,
    users,
  );
}

/** Story 1.13, gap G2. Only id, e-mail, role and creation time leave the server. */
async function listUsers(
  response: ServerResponse,
  role: Role,
  users: UserManagementService,
): Promise<void> {
  try {
    const result = await users.listUsers({ actorRole: role });
    if (result.status === 'forbidden') return send(response, 403, { error: 'forbidden' });
    return send(response, 200, {
      users: result.users.map((user) => ({
        id: user.id,
        email: user.email,
        role: user.role,
        createdAt: user.createdAt.toISOString(),
      })),
    });
  } catch {
    // Never send the error text: it may come from the store.
    return send(response, 503, { error: 'unavailable' }, { 'Retry-After': '5' });
  }
}

async function dispatch(
  response: ServerResponse,
  route: DeclaredRoute,
  params: Readonly<Record<string, string>>,
  actor: { readonly userId: string; readonly role: string },
  body: Record<string, unknown> | undefined,
  users: UserManagementService,
): Promise<void> {
  const actorRole = actor.role as Role;
  try {
    if (route.method === 'POST') {
      const { email, role } = body ?? {};
      if (typeof email !== 'string' || typeof role !== 'string') {
        return send(response, 400, { error: 'invalid_input' });
      }
      const result = await users.createUser({ actorUserId: actor.userId, actorRole, email, role });
      switch (result.status) {
        case 'created':
          // The one-time initial password is shown once, to the Owner or Admin who created the user.
          return send(response, 201, {
            status: 'created',
            userId: result.userId,
            role,
            initialPassword: result.initialPassword.reveal(),
          });
        case 'email_taken':
          return send(response, 409, { error: 'email_taken' });
        case 'invalid_email':
        case 'invalid_role':
          return send(response, 400, { error: 'invalid_input' });
        case 'forbidden':
          return send(response, 403, { error: 'forbidden' });
      }
    }

    if (route.method === 'PUT') {
      const role = body?.role;
      if (typeof role !== 'string') return send(response, 400, { error: 'invalid_input' });
      const result = await users.changeRole({
        actorUserId: actor.userId,
        actorRole,
        targetUserId: params.id!,
        nextRole: role,
      });
      return respondToChange(response, result);
    }

    const result = await users.removeUser({
      actorUserId: actor.userId,
      actorRole,
      targetUserId: params.id!,
    });
    return respondToChange(response, result, 204);
  } catch {
    // Never send the error text: it may come from the store.
    return send(response, 503, { error: 'unavailable' }, { 'Retry-After': '5' });
  }
}

function respondToChange(
  response: ServerResponse,
  result: {
    readonly status: 'changed' | 'forbidden' | 'not_found' | 'invalid_role' | 'last_owner';
  },
  successStatus = 200,
): void {
  switch (result.status) {
    case 'changed':
      return successStatus === 204
        ? send(response, 204, undefined)
        : send(response, 200, { status: 'changed' });
    case 'forbidden':
      return send(response, 403, { error: 'forbidden' });
    case 'not_found':
      return send(response, 404, { error: 'not_found' });
    case 'invalid_role':
      return send(response, 400, { error: 'invalid_input' });
    case 'last_owner':
      return send(response, 409, { error: 'last_owner' });
  }
}
