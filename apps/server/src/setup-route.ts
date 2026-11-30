import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CompleteFirstAdminResult, SetupService } from '@gatemind/auth';
import { Secret } from '@gatemind/types';

/** The one-time first-Admin endpoint (FR-2, SEC-080). */
export const FIRST_ADMIN_PATH = '/v1/setup/first-admin';
/**
 * Tells the dashboard whether to show the setup form (Story 1.13, FR-17). Public and read-only:
 * it answers one boolean and nothing else, so it reveals no e-mail, user count or token hint.
 */
export const SETUP_STATUS_PATH = '/v1/setup/status';
/** A setup request is three short fields. Anything larger is refused before it is parsed. */
const MAX_BODY_BYTES = 8 * 1024;

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
} as const;

class BodyTooLarge extends Error {}

function send(response: ServerResponse, status: number, body: unknown, extra = {}): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    ...JSON_HEADERS,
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

/** Maps the service result to HTTP. Error bodies name a fixed code and never echo input. */
function respond(response: ServerResponse, result: CompleteFirstAdminResult): void {
  switch (result.status) {
    case 'created':
      return send(response, 201, { status: 'created' });
    case 'already_set_up':
      return send(response, 409, { error: 'already_set_up' });
    case 'invalid_token':
      return send(response, 401, { error: 'invalid_token' });
    case 'invalid_input':
      return send(response, 400, { error: 'invalid_input', fields: result.fields });
    case 'rate_limited':
      return send(
        response,
        429,
        { error: 'rate_limited' },
        {
          'Retry-After': String(Math.max(1, Math.ceil(result.retryAfterMs / 1000))),
        },
      );
    case 'unavailable':
      return send(response, 503, { error: 'unavailable' });
  }
}

interface SetupBody {
  readonly token: string;
  readonly email: string;
  readonly password: string;
}

function parseBody(text: string): SetupBody | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const { token, email, password } = value as Record<string, unknown>;
  if (typeof token !== 'string' || typeof email !== 'string' || typeof password !== 'string') {
    return undefined;
  }
  return { token, email, password };
}

/**
 * Returns a request handler for the setup routes. The first-Admin route is only useful while setup
 * is required; once an Admin exists the service answers `already_set_up` for every request. The
 * status route lets the dashboard ask which of the two states the instance is in.
 */
export function createSetupRoute(
  service: () => SetupService | undefined,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  return (request, response) => {
    const path = request.url?.split('?')[0];
    if (path === FIRST_ADMIN_PATH) {
      void handle(request, response, service);
      return true;
    }
    if (path === SETUP_STATUS_PATH) {
      void handleStatus(request, response, service);
      return true;
    }
    return false;
  };
}

async function handleStatus(
  request: IncomingMessage,
  response: ServerResponse,
  service: () => SetupService | undefined,
): Promise<void> {
  if (request.method !== 'GET') {
    return send(response, 405, { error: 'method_not_allowed' }, { Allow: 'GET' });
  }
  const ready = service();
  if (ready === undefined) {
    // The database is not reachable yet: say so, never guess an answer (fails closed, SEC-022).
    return send(response, 503, { error: 'unavailable' }, { 'Retry-After': '5' });
  }
  try {
    send(response, 200, { setupRequired: await ready.isSetupRequired() });
  } catch {
    // Never send the error text: it may come from a store and must not reach a client.
    send(response, 503, { error: 'unavailable' }, { 'Retry-After': '5' });
  }
}

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  service: () => SetupService | undefined,
): Promise<void> {
  if (request.method !== 'POST') {
    return send(response, 405, { error: 'method_not_allowed' }, { Allow: 'POST' });
  }
  const ready = service();
  if (ready === undefined) {
    // The database is not reachable yet, so setup cannot run (fails closed, SEC-022).
    return send(response, 503, { error: 'unavailable' }, { 'Retry-After': '5' });
  }

  let text: string;
  try {
    text = await readBody(request);
  } catch (error) {
    if (error instanceof BodyTooLarge) return send(response, 413, { error: 'body_too_large' });
    return send(response, 400, { error: 'invalid_request' });
  }

  const body = parseBody(text);
  if (body === undefined) return send(response, 400, { error: 'invalid_request' });

  try {
    const result = await ready.completeFirstAdmin({
      token: new Secret(body.token),
      email: body.email,
      password: new Secret(body.password),
      source: request.socket.remoteAddress ?? 'unknown',
    });
    respond(response, result);
  } catch {
    // Never send the error text: it may come from a store and must not reach a client.
    send(response, 500, { error: 'internal' });
  }
}
