import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  CompleteFirstAdminInput,
  CompleteFirstAdminResult,
  SetupService,
} from '@gatemind/auth';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FIRST_ADMIN_PATH, SETUP_STATUS_PATH, createSetupRoute } from './setup-route';

const SECRET_TOKEN = 'gms_secret-token-value-that-must-not-leak';
const SECRET_PASSWORD = 'a-very-secret-password-123';

let server: Server;
let baseUrl: string;
let nextResult: CompleteFirstAdminResult;
let received: CompleteFirstAdminInput[];
let notReady: boolean;
let setupRequired: boolean;
let statusReadFails: boolean;
let statusReads: number;

function fakeService(): SetupService {
  return {
    isSetupRequired: async () => {
      statusReads += 1;
      // The message imitates a store error that carries a secret and an address: it must never
      // reach a client.
      if (statusReadFails) throw new Error('db password=hunter2 host=10.0.0.5');
      return setupRequired;
    },
    issueToken: async () => ({ status: 'not_required' }),
    completeFirstAdmin: async (input) => {
      received.push(input);
      return nextResult;
    },
  };
}

beforeEach(async () => {
  nextResult = { status: 'created', userId: 'u-1' };
  received = [];
  notReady = false;
  setupRequired = true;
  statusReadFails = false;
  statusReads = 0;
  const route = createSetupRoute(() => (notReady ? undefined : fakeService()));
  server = createServer((request, response) => {
    if (!route(request, response)) {
      response.writeHead(404);
      response.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const validBody = { token: SECRET_TOKEN, email: 'owner@example.com', password: SECRET_PASSWORD };
const post = (body: unknown, init: RequestInit = {}) =>
  fetch(`${baseUrl}${FIRST_ADMIN_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    ...init,
  });

describe('POST /v1/setup/first-admin (FR-2, SEC-080)', () => {
  it('returns 201 and passes the fields to the service as secrets', async () => {
    const response = await post(validBody);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ status: 'created' });
    expect(received).toHaveLength(1);
    expect(received[0]!.token.reveal()).toBe(SECRET_TOKEN);
    expect(received[0]!.password.reveal()).toBe(SECRET_PASSWORD);
  });

  it.each([
    [{ status: 'already_set_up' } as const, 409, 'already_set_up'],
    [{ status: 'invalid_token' } as const, 401, 'invalid_token'],
    [{ status: 'unavailable' } as const, 503, 'unavailable'],
  ])('maps %j to %i', async (result, status, error) => {
    nextResult = result;
    const response = await post(validBody);
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
  });

  it('maps invalid input to 400 and names only the fields', async () => {
    nextResult = { status: 'invalid_input', fields: ['password'] };
    const response = await post(validBody);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_input', fields: ['password'] });
  });

  it('maps a rate limit to 429 with Retry-After in whole seconds, rounded up', async () => {
    nextResult = { status: 'rate_limited', retryAfterMs: 61_500 };
    const response = await post(validBody);
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('62');
  });

  it('never echoes the token or password in any response', async () => {
    for (const result of [
      { status: 'invalid_token' },
      { status: 'invalid_input', fields: ['email'] },
      { status: 'rate_limited', retryAfterMs: 1000 },
    ] as const) {
      nextResult = result;
      const text = await (await post(validBody)).text();
      expect(text).not.toContain(SECRET_TOKEN);
      expect(text).not.toContain(SECRET_PASSWORD);
    }
  });

  it('rejects a body that is not JSON or lacks a string field with 400, without calling the service', async () => {
    expect((await post('{not json')).status).toBe(400);
    expect((await post({ token: 1, email: 'a', password: 'b' })).status).toBe(400);
    expect((await post('null')).status).toBe(400);
    expect(received).toHaveLength(0);
  });

  it('refuses a body above 8 KiB with 413 before parsing it', async () => {
    const big = JSON.stringify({ ...validBody, password: 'x'.repeat(9 * 1024) });
    const response = await post(big);
    expect(response.status).toBe(413);
    expect(received).toHaveLength(0);
  });

  it('answers 503 with Retry-After while the database is not reachable, and calls nothing', async () => {
    notReady = true;
    const response = await post(validBody);
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
    expect(received).toHaveLength(0);
  });

  it('answers 405 with Allow for any method other than POST', async () => {
    const response = await fetch(`${baseUrl}${FIRST_ADMIN_PATH}`);
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
  });

  it('sends no-store and nosniff headers', async () => {
    const response = await post(validBody);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('leaves other paths to the next handler', async () => {
    const response = await fetch(`${baseUrl}/v1/something-else`);
    expect(response.status).toBe(404);
    expect(received).toHaveLength(0);
  });
});

/**
 * Story 1.13, gap G1: the dashboard asks, before anyone signs in, whether it must show the
 * setup form. The answer is one boolean and nothing else.
 */
describe('GET /v1/setup/status (Story 1.13, FR-17 first-run)', () => {
  const getStatus = (init: RequestInit = {}) => fetch(`${baseUrl}${SETUP_STATUS_PATH}`, init);

  it('says setup is required while no Admin exists', async () => {
    setupRequired = true;
    const response = await getStatus();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ setupRequired: true });
  });

  it('says setup is no longer required once an Admin exists', async () => {
    setupRequired = false;
    const response = await getStatus();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ setupRequired: false });
  });

  it('reveals nothing beyond the one boolean', async () => {
    for (const value of [true, false]) {
      setupRequired = value;
      const body = (await (await getStatus()).json()) as Record<string, unknown>;
      expect(Object.keys(body)).toEqual(['setupRequired']);
      expect(typeof body.setupRequired).toBe('boolean');
    }
  });

  it('never calls the service to create an Admin or issue a token', async () => {
    await getStatus();
    expect(received).toHaveLength(0);
    expect(statusReads).toBe(1);
  });

  it('answers 503 with Retry-After while the database is not reachable, and reads nothing', async () => {
    notReady = true;
    const response = await getStatus();
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
    expect(await response.json()).toEqual({ error: 'unavailable' });
    expect(statusReads).toBe(0);
  });

  it('fails closed with 503 when the read fails, and never sends the error text', async () => {
    statusReadFails = true;
    const response = await getStatus();
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ error: 'unavailable' });
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('10.0.0.5');
  });

  it('answers 405 with Allow: GET for any other method, without reading', async () => {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const response = await getStatus({ method });
      expect(response.status, method).toBe(405);
      expect(response.headers.get('allow'), method).toBe('GET');
    }
    expect(statusReads).toBe(0);
  });

  it('sends no-store and nosniff headers, so no cache keeps a stale "setup required"', async () => {
    for (const value of [true, false]) {
      setupRequired = value;
      const response = await getStatus();
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    }
  });

  it('keeps the first-Admin POST route unchanged', async () => {
    const response = await post(validBody);
    expect(response.status).toBe(201);
    expect(received).toHaveLength(1);
  });
});
