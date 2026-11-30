import { describe, expect, it, vi } from 'vitest';
import { fakeFetch } from '../test-support';
import { ApiError, CSRF_HEADER, createApiClient } from './client';

/** Story 1.13, AC2: the API client keeps the CSRF token in memory and attaches it. */
describe('API client', () => {
  it('sends the CSRF token on state-changing calls and never on reads', async () => {
    const { fetchImpl, calls } = fakeFetch({
      'GET /v1/users': { status: 200, body: {} },
      'POST /v1/users': { status: 201, body: {} },
      'PUT /v1/users/1/role': { status: 200, body: {} },
      'DELETE /v1/users/1': { status: 204 },
    });
    const api = createApiClient({ fetchImpl });
    api.setCsrfToken('token-123');
    await api.get('/v1/users');
    await api.post('/v1/users', { email: 'a@b.c' });
    await api.put('/v1/users/1/role', { role: 'admin' });
    await api.delete('/v1/users/1');
    expect(calls.map((call) => call.headers[CSRF_HEADER])).toEqual([
      undefined,
      'token-123',
      'token-123',
      'token-123',
    ]);
  });

  it('stops sending the token after it is cleared', async () => {
    const { fetchImpl, calls } = fakeFetch({ 'POST /v1/session': { status: 200, body: {} } });
    const api = createApiClient({ fetchImpl });
    api.setCsrfToken('token-123');
    api.setCsrfToken(undefined);
    await api.post('/v1/session', {});
    expect(calls[0]?.headers[CSRF_HEADER]).toBeUndefined();
  });

  it('keeps the token out of browser storage and cookies', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const { fetchImpl } = fakeFetch({ 'POST /v1/users': { status: 201, body: {} } });
    const api = createApiClient({ fetchImpl });
    api.setCsrfToken('secret-token');
    await api.post('/v1/users', { email: 'a@b.c' });
    expect(setItem).not.toHaveBeenCalled();
    expect(document.cookie).not.toContain('secret-token');
    expect(JSON.stringify(window.localStorage)).not.toContain('secret-token');
    setItem.mockRestore();
  });

  it('uses the same origin only and refuses a path outside /v1/', async () => {
    const { fetchImpl } = fakeFetch({});
    const api = createApiClient({ fetchImpl });
    await expect(api.get('https://elsewhere.example/v1/users')).rejects.toThrow('/v1/');
    await expect(api.get('/other')).rejects.toThrow('/v1/');
  });

  it('maps an error to a status and a short code, never to the server text or the input', async () => {
    const { fetchImpl } = fakeFetch({
      'POST /v1/session': {
        status: 429,
        body: { error: 'rate_limited', detail: 'hunter2 for alice@example.com' },
        headers: { 'retry-after': '30' },
      },
    });
    const api = createApiClient({ fetchImpl });
    const error = await api
      .post('/v1/session', { email: 'alice@example.com', password: 'hunter2' })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    const apiError = error as ApiError;
    expect([apiError.status, apiError.code, apiError.retryAfterSeconds]).toEqual([
      429,
      'rate_limited',
      30,
    ]);
    expect(apiError.message).not.toMatch(/hunter2|alice/);
  });

  it('falls back to a generic code for a body that is not an error code', async () => {
    const { fetchImpl } = fakeFetch({
      'GET /v1/users': { status: 500, body: { error: '<script>alert(1)</script>' } },
    });
    const error = (await createApiClient({ fetchImpl })
      .get('/v1/users')
      .catch((caught: unknown) => caught)) as ApiError;
    expect(error.code).toBe('unknown');
  });

  it('reports a network failure as status 0', async () => {
    const api = createApiClient({
      fetchImpl: (() => Promise.reject(new TypeError('offline'))) as typeof fetch,
    });
    await expect(api.get('/v1/users')).rejects.toMatchObject({ status: 0, code: 'network' });
  });

  it('tells its owner only when the server says the session is gone', async () => {
    const onUnauthenticated = vi.fn();
    const { fetchImpl } = fakeFetch({
      'GET /v1/users': { status: 401, body: { error: 'unauthenticated' } },
      'POST /v1/session': { status: 401, body: { error: 'invalid_credentials' } },
    });
    const api = createApiClient({ fetchImpl, onUnauthenticated });
    await api.post('/v1/session', {}).catch(() => undefined);
    expect(onUnauthenticated).not.toHaveBeenCalled();
    await api.get('/v1/users').catch(() => undefined);
    expect(onUnauthenticated).toHaveBeenCalledTimes(1);
  });
});
