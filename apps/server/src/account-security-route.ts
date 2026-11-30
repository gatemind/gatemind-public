import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  type DeclaredRoute,
  type Role,
  type SignInService,
  type TotpService,
  decideAccess,
  isRole,
} from '@gatemind/auth';
import { Secret } from '@gatemind/types';
import { BodyTooLarge, mediaTypeOf, parseObject, readBody, sendJson } from './http-json';
import {
  ACCOUNT_ROUTES,
  ACCOUNT_SESSIONS_PATH,
  BACKUP_CODES_PATH,
  TOTP_CONFIRM_PATH,
  TOTP_DISABLE_PATH,
  TOTP_PATH,
  matchRoute,
} from './route-table';
import {
  CSRF_HEADER,
  clearedSessionCookie,
  originAllowed,
  readSessionCookie,
  sameText,
} from './sign-in-route';

/** A request here is one short field. Anything larger is refused before it is parsed. */
const MAX_BODY_BYTES = 1024;
const RETRY_AFTER_UNAVAILABLE_SECONDS = '5';
const MAX_CODE_LENGTH = 64;

export interface AccountSecurityRouteOptions {
  /** The sign-in service, which authenticates the session and owns session lists. */
  readonly signIn: () => SignInService | undefined;
  readonly totp: () => TotpService | undefined;
}

interface Caller {
  readonly userId: string;
  readonly sessionId: string;
}

/**
 * Returns a request handler for the caller's own account security (Story 1.12): TOTP enrolment,
 * confirmation, removal and backup codes, and the list and revocation of their sessions. It
 * answers only the paths in `ACCOUNT_ROUTES`. Every request runs the same checks in the same
 * order: origin, session, CSRF (state-changing methods), declared role, then the body. Everything
 * acts on the user of the session; a user id is never taken from the request.
 */
export function createAccountSecurityRoute(
  options: AccountSecurityRouteOptions,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  return (request, response) => {
    const path = request.url?.split('?')[0] ?? '';
    const found = matchRoute(ACCOUNT_ROUTES, request.method ?? '', path);
    if (found === undefined) return false;
    if (found.kind === 'method_not_allowed') {
      sendJson(response, 405, { error: 'method_not_allowed' }, { Allow: found.allow.join(', ') });
      return true;
    }
    void handle(request, response, found.match.route, found.match.params, options);
    return true;
  };
}

function unavailable(response: ServerResponse): void {
  sendJson(
    response,
    503,
    { error: 'unavailable' },
    { 'Retry-After': RETRY_AFTER_UNAVAILABLE_SECONDS },
  );
}

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  route: DeclaredRoute,
  params: Readonly<Record<string, string>>,
  options: AccountSecurityRouteOptions,
): Promise<void> {
  if (!originAllowed(request)) return sendJson(response, 403, { error: 'origin_mismatch' });

  const signIn = options.signIn();
  const totp = options.totp();
  if (signIn === undefined || totp === undefined) return unavailable(response);

  const token = readSessionCookie(request.headers.cookie);
  if (token === undefined) return sendJson(response, 401, { error: 'unauthenticated' });

  let session;
  try {
    session = await signIn.authenticate(new Secret(token));
  } catch {
    return unavailable(response);
  }
  if (session.status === 'invalid') {
    return sendJson(
      response,
      401,
      { error: 'unauthenticated' },
      { 'Set-Cookie': clearedSessionCookie() },
    );
  }

  if (route.method !== 'GET') {
    const presented = request.headers[CSRF_HEADER];
    if (typeof presented !== 'string' || !sameText(presented, session.csrfToken)) {
      return sendJson(response, 403, { error: 'csrf_failed' });
    }
  }

  if (!isRole(session.role)) return sendJson(response, 403, { error: 'forbidden' });
  const actor: { readonly role: Role } = { role: session.role };
  if (!decideAccess(route, actor).allowed) return sendJson(response, 403, { error: 'forbidden' });

  const caller: Caller = { userId: session.userId, sessionId: session.sessionId };

  try {
    if (route.path === TOTP_PATH) {
      return route.method === 'GET'
        ? await totpStatus(response, caller, totp)
        : await beginTotp(response, caller, totp);
    }
    if (route.path === ACCOUNT_SESSIONS_PATH) {
      return await listSessions(response, caller, signIn);
    }
    if (route.method === 'DELETE') {
      return await revokeSession(response, caller, signIn, params.id!);
    }

    // The remaining routes take one field, `code`.
    if (mediaTypeOf(request) !== 'application/json') {
      return sendJson(response, 415, { error: 'unsupported_media_type' });
    }
    let text: string;
    try {
      text = await readBody(request, MAX_BODY_BYTES);
    } catch (error) {
      if (error instanceof BodyTooLarge)
        return sendJson(response, 413, { error: 'body_too_large' });
      return sendJson(response, 400, { error: 'invalid_request' });
    }
    const body = parseObject(text);
    const code = body?.code;
    if (typeof code !== 'string' || code === '' || code.length > MAX_CODE_LENGTH) {
      return sendJson(response, 400, { error: 'invalid_request' });
    }

    switch (route.path) {
      case TOTP_CONFIRM_PATH:
        return await confirmTotp(response, caller, totp, code);
      case TOTP_DISABLE_PATH:
        return await disableTotp(response, caller, totp, code);
      case BACKUP_CODES_PATH:
        return await regenerateBackupCodes(response, caller, totp, code);
      default:
        return sendJson(response, 404, { error: 'not_found' });
    }
  } catch {
    // Never send the error text: it may come from a store or from the encryption service.
    return unavailable(response);
  }
}

function limited(
  response: ServerResponse,
  result:
    | { readonly status: 'rate_limited'; readonly retryAfterMs: number }
    | { readonly status: 'unavailable' },
): void {
  if (result.status === 'unavailable') return unavailable(response);
  return sendJson(
    response,
    429,
    { error: 'rate_limited' },
    { 'Retry-After': String(Math.max(1, Math.ceil(result.retryAfterMs / 1000))) },
  );
}

async function totpStatus(
  response: ServerResponse,
  caller: Caller,
  totp: TotpService,
): Promise<void> {
  const status = await totp.status(caller.userId);
  return sendJson(response, 200, {
    enabled: status.enabled,
    pending: status.pending,
    backupCodesRemaining: status.backupCodesRemaining,
  });
}

async function beginTotp(
  response: ServerResponse,
  caller: Caller,
  totp: TotpService,
): Promise<void> {
  const result = await totp.begin(caller.userId);
  if (result.status === 'already_enabled') {
    return sendJson(response, 409, { error: 'already_enabled' });
  }
  // The secret is shown once, here, and never again.
  return sendJson(response, 201, {
    status: 'pending',
    secret: result.secret.reveal(),
    otpauthUri: result.uri.reveal(),
  });
}

async function confirmTotp(
  response: ServerResponse,
  caller: Caller,
  totp: TotpService,
  code: string,
): Promise<void> {
  const result = await totp.confirm(caller.userId, code);
  switch (result.status) {
    case 'enabled':
      return sendJson(response, 200, {
        status: 'enabled',
        backupCodes: result.backupCodes.map((backupCode) => backupCode.reveal()),
      });
    case 'invalid_code':
      return sendJson(response, 400, { error: 'invalid_code' });
    case 'no_pending':
      return sendJson(response, 409, { error: 'no_pending_enrolment' });
    case 'already_enabled':
      return sendJson(response, 409, { error: 'already_enabled' });
    default:
      return limited(response, result);
  }
}

async function disableTotp(
  response: ServerResponse,
  caller: Caller,
  totp: TotpService,
  code: string,
): Promise<void> {
  const result = await totp.disable(caller.userId, code);
  switch (result.status) {
    case 'disabled':
      return sendJson(response, 204, undefined);
    case 'invalid_code':
      return sendJson(response, 400, { error: 'invalid_code' });
    case 'not_enabled':
      return sendJson(response, 409, { error: 'not_enabled' });
    default:
      return limited(response, result);
  }
}

async function regenerateBackupCodes(
  response: ServerResponse,
  caller: Caller,
  totp: TotpService,
  code: string,
): Promise<void> {
  const result = await totp.regenerateBackupCodes(caller.userId, code);
  switch (result.status) {
    case 'regenerated':
      return sendJson(response, 200, {
        backupCodes: result.backupCodes.map((backupCode) => backupCode.reveal()),
      });
    case 'invalid_code':
      return sendJson(response, 400, { error: 'invalid_code' });
    case 'not_enabled':
      return sendJson(response, 409, { error: 'not_enabled' });
    default:
      return limited(response, result);
  }
}

async function listSessions(
  response: ServerResponse,
  caller: Caller,
  signIn: SignInService,
): Promise<void> {
  const sessions = await signIn.listSessions({
    userId: caller.userId,
    currentSessionId: caller.sessionId,
  });
  return sendJson(response, 200, {
    sessions: sessions.map((entry) => ({
      id: entry.id,
      createdAt: entry.createdAt.toISOString(),
      lastSeenAt: entry.lastSeenAt.toISOString(),
      expiresAt: entry.expiresAt.toISOString(),
      current: entry.current,
    })),
  });
}

async function revokeSession(
  response: ServerResponse,
  caller: Caller,
  signIn: SignInService,
  sessionId: string,
): Promise<void> {
  const result = await signIn.revokeUserSession({ userId: caller.userId, sessionId });
  if (result === 'not_found') return sendJson(response, 404, { error: 'not_found' });
  // Revoking the session that made this request also ends the browser's cookie.
  return sendJson(
    response,
    204,
    undefined,
    sessionId === caller.sessionId ? { 'Set-Cookie': clearedSessionCookie() } : {},
  );
}
