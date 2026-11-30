import { reactive, readonly } from 'vue';
import { ApiError, type ApiClient } from './api/client';

export type Role = 'owner' | 'admin' | 'member';
const ROLES: readonly Role[] = ['owner', 'admin', 'member'];

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

export interface SessionState {
  status: 'unknown' | 'anonymous' | 'signed_in';
  userId?: string;
  role?: Role;
}

export type SignInOutcome = 'signed_in' | 'totp_required';

interface SessionBody {
  readonly userId?: unknown;
  readonly role?: unknown;
  readonly csrfToken?: unknown;
}

/**
 * Who is signed in, as the server reports it (Story 1.13). The server stays the authority: this
 * state only decides which screens are shown. The CSRF token goes straight into the API client and
 * is never kept here. Nothing in this module touches browser storage.
 */
export function createSessionStore(api: ApiClient) {
  const state = reactive<SessionState>({ status: 'unknown' });

  function accept(body: SessionBody): void {
    if (
      typeof body.userId !== 'string' ||
      !isRole(body.role) ||
      typeof body.csrfToken !== 'string'
    ) {
      throw new ApiError(0, 'unreadable');
    }
    api.setCsrfToken(body.csrfToken);
    state.userId = body.userId;
    state.role = body.role;
    state.status = 'signed_in';
  }

  function markSignedOut(): void {
    api.setCsrfToken(undefined);
    delete state.userId;
    delete state.role;
    state.status = 'anonymous';
  }

  /** Asks the server whether the cookie still names a session (after a reload, for example). */
  async function refresh(): Promise<void> {
    try {
      accept(await api.get<SessionBody>('/v1/session'));
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return markSignedOut();
      throw error;
    }
  }

  /** `totp_required` means the password was right and a second-factor code is needed next. */
  async function signIn(email: string, password: string, code?: string): Promise<SignInOutcome> {
    try {
      accept(
        await api.post<SessionBody>('/v1/session', {
          email,
          password,
          ...(code === undefined || code === '' ? {} : { code }),
        }),
      );
      return 'signed_in';
    } catch (error) {
      if (error instanceof ApiError && error.status === 401 && error.code === 'totp_required') {
        return 'totp_required';
      }
      throw error;
    }
  }

  /** Whatever the server answers, this browser stops acting as signed in. */
  async function signOut(): Promise<void> {
    try {
      await api.delete('/v1/session');
    } finally {
      markSignedOut();
    }
  }

  /** Forget what is known, so the next navigation asks the server again (the Retry button). */
  function reset(): void {
    api.setCsrfToken(undefined);
    delete state.userId;
    delete state.role;
    state.status = 'unknown';
  }

  return { state: readonly(state), refresh, signIn, signOut, markSignedOut, reset };
}

export type SessionStore = ReturnType<typeof createSessionStore>;
