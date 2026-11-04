import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  CompleteFirstAdminInput,
  CompleteFirstAdminResult,
  SetupService,
} from '@gatemind/auth';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FIRST_ADMIN_PATH, createSetupRoute } from './setup-route';

const SECRET_TOKEN = 'gms_secret-token-value-that-must-not-leak';
const SECRET_PASSWORD = 'a-very-secret-password-123';

let server: Server;
let baseUrl: string;
let nextResult: CompleteFirstAdminResult;
let received: CompleteFirstAdminInput[];
let notReady: boolean;

function fakeService(): SetupService {
  return {
    isSetupRequired: async () => true,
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
