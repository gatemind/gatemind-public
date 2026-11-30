// The only code in the dashboard that talks to the server (Story 1.13, AC2). Rules it keeps:
//  - one origin: every path is relative and starts with `/v1/`, and the cookie goes with it (D1);
//  - the CSRF token lives in this closure only: never in storage, a cookie or a global (SEC-001);
//  - a state-changing call carries it in `x-csrf-token`, as the server requires (Story 1.10);
//  - an error carries a status and a short machine code, never the server's text or what was sent.

export const CSRF_HEADER = 'x-csrf-token';

const CODE_PATTERN = /^[a-z][a-z_]{0,63}$/;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly retryAfterSeconds?: number,
    readonly fields: readonly string[] = [],
  ) {
    // The message is fixed text built from two safe values. It never holds a response body.
    super(`Request failed (${status} ${code}).`);
    this.name = 'ApiError';
  }
}

export interface ApiClient {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body?: unknown): Promise<T>;
  put<T>(path: string, body?: unknown): Promise<T>;
  delete<T>(path: string): Promise<T>;
  setCsrfToken(token: string | undefined): void;
}

export interface ApiClientOptions {
  readonly fetchImpl?: typeof fetch;
  /** Called when the server says the session is gone (`401 unauthenticated`). */
  readonly onUnauthenticated?: () => void;
}

export function createApiClient(options: ApiClientOptions = {}): ApiClient {
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  let csrfToken: string | undefined;

  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    if (!path.startsWith('/v1/')) throw new Error('API paths must start with /v1/.');
    const headers: Record<string, string> = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (method !== 'GET' && csrfToken !== undefined) headers[CSRF_HEADER] = csrfToken;

    let response: Response;
    try {
      response = await fetchImpl(path, {
        method,
        headers,
        credentials: 'same-origin',
        cache: 'no-store',
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new ApiError(0, 'network');
    }

    if (response.ok) {
      if (response.status === 204) return undefined as T;
      try {
        return (await response.json()) as T;
      } catch {
        throw new ApiError(response.status, 'unreadable');
      }
    }

    const error = await toApiError(response);
    if (error.status === 401 && error.code === 'unauthenticated') options.onUnauthenticated?.();
    throw error;
  }

  return {
    get: (path) => request('GET', path),
    post: (path, body) => request('POST', path, body),
    put: (path, body) => request('PUT', path, body),
    delete: (path) => request('DELETE', path),
    setCsrfToken: (token) => {
      csrfToken = token;
    },
  };
}

async function toApiError(response: Response): Promise<ApiError> {
  let code = 'unknown';
  let fields: string[] = [];
  try {
    const value: unknown = await response.json();
    if (typeof value === 'object' && value !== null) {
      const { error, fields: rawFields } = value as Record<string, unknown>;
      if (typeof error === 'string' && CODE_PATTERN.test(error)) code = error;
      if (Array.isArray(rawFields)) {
        fields = rawFields.filter(
          (field): field is string => typeof field === 'string' && CODE_PATTERN.test(field),
        );
      }
    }
  } catch {
    // Not JSON (for example a proxy error page): keep the status and a generic code.
  }
  const retry = Number.parseInt(response.headers.get('retry-after') ?? '', 10);
  return new ApiError(
    response.status,
    code,
    Number.isFinite(retry) && retry > 0 ? retry : undefined,
    fields,
  );
}
