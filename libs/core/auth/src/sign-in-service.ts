import { randomBytes, randomUUID } from 'node:crypto';
import type { AuditSink, Clock, RateLimiterPort } from '@gatemind/ports';
import type { KeyedHasher } from '@gatemind/secrets';
import { Secret, asTenantId } from '@gatemind/types';
import type { PasswordHasher } from './password-hasher';
import { normalizeEmail } from './setup-service';
import type { SecondFactorVerifier } from './totp';

/** A user with a password credential, as the sign-in service needs to see them. */
export interface PasswordAccount {
  readonly userId: string;
  readonly role: string;
  /** `null` when the user has no password credential. Treated like an unknown account. */
  readonly passwordHash: string | null;
  /** The password credential row, or `null` when there is none. */
  readonly credentialId: string | null;
  readonly failedSignIns: number;
  readonly lockedUntil: Date | null;
  /** `true` when the user has an active TOTP factor (Story 1.12): a code is then required to sign in. */
  readonly totpActive?: boolean;
}

/** One live session of a user, as the sessions list shows it (Story 1.12). */
export interface SessionSummary {
  readonly id: string;
  readonly createdAt: Date;
  readonly lastSeenAt: Date;
  /** When the session ends if it stays idle, never later than its absolute end. */
  readonly expiresAt: Date;
  /** `true` for the session that made the request. */
  readonly current: boolean;
}

export interface SessionRecord {
  readonly id: string;
  readonly userId: string;
  readonly lastSeenAt: Date;
  readonly idleExpiresAt: Date;
  readonly absoluteExpiresAt: Date;
  readonly revokedAt: Date | null;
}

/** What the sign-in service needs from storage. `SignInStore` in `@gatemind/database` satisfies it. */
export interface SignInStorage {
  findPasswordAccount(email: string): Promise<PasswordAccount | undefined>;
  findAccountById(userId: string): Promise<{ readonly role: string } | undefined>;
  createSession(row: {
    readonly id: string;
    readonly userId: string;
    readonly tokenHash: string;
    readonly now: Date;
    readonly idleExpiresAt: Date;
    readonly absoluteExpiresAt: Date;
  }): Promise<void>;
  recordFailedSignIn(
    credentialId: string,
    failedSignIns: number,
    lockedUntil: Date | null,
  ): Promise<void>;
  resetFailedSignIns(credentialId: string): Promise<void>;
  findSessionByTokenHash(tokenHash: string): Promise<SessionRecord | undefined>;
  touchSession(id: string, now: Date, idleExpiresAt: Date): Promise<void>;
  revokeSession(id: string, now: Date): Promise<boolean>;
  /** Live sessions of one user: not revoked, not expired. Never another user's sessions. */
  listSessions(
    userId: string,
    now: Date,
  ): Promise<
    readonly {
      readonly id: string;
      readonly createdAt: Date;
      readonly lastSeenAt: Date;
      readonly idleExpiresAt: Date;
      readonly absoluteExpiresAt: Date;
    }[]
  >;
  /** Revokes one live session that belongs to this user. `false` when it is not theirs or not live. */
  revokeSessionForUser(id: string, userId: string, now: Date): Promise<boolean>;
}

/**
 * Attempts per window `[PROPOSED]`. Every attempt counts, successful ones too, so a legitimate user
 * who signs in many times in one window is slowed down; the account limit is therefore generous.
 */
export const SIGNIN_RATE_LIMIT = Object.freeze({
  perSource: 30,
  perAccount: 10,
  windowMs: 15 * 60 * 1000,
});

/**
 * Escalating account lockout `[PROPOSED]` (AC3). After `threshold` consecutive failed passwords the
 * account refuses sign-in for `baseMs`, doubling with each further failure up to `maxMs`
 * (1, 2, 4, 8, then 15 minutes). A successful sign-in resets the counter.
 */
export const SIGNIN_LOCKOUT = Object.freeze({
  threshold: 5,
  baseMs: 60 * 1000,
  maxMs: 15 * 60 * 1000,
});

/** Lock duration after the `failedSignIns`-th consecutive failure (only meaningful at or above the threshold). */
export function lockoutDurationMs(failedSignIns: number): number {
  const doublings = Math.max(0, failedSignIns - SIGNIN_LOCKOUT.threshold);
  return Math.min(SIGNIN_LOCKOUT.baseMs * 2 ** doublings, SIGNIN_LOCKOUT.maxMs);
}

/** Session lifetimes `[PROPOSED]`: 30 minutes idle, 12 hours absolute (SEC-081). */
export const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
export const DEFAULT_ABSOLUTE_TIMEOUT_MS = 12 * 60 * 60 * 1000;
/** Idle time is only written back this often, so a busy dashboard does not write on every request. */
export const SESSION_TOUCH_INTERVAL_MS = 60 * 1000;

export const SESSION_TOKEN_PREFIX = 'gmss_';
const SESSION_TOKEN_BYTES = 32;
const SYSTEM_SOURCE = 'anonymous';

export type SignInResult =
  | {
      readonly status: 'signed_in';
      readonly userId: string;
      readonly role: string;
      readonly sessionToken: Secret;
      readonly csrfToken: string;
      readonly expiresAt: Date;
    }
  /** The same answer for an unknown account, a wrong password and a malformed e-mail (no enumeration). */
  | { readonly status: 'invalid_credentials' }
  | { readonly status: 'rate_limited'; readonly retryAfterMs: number }
  /**
   * The password is right and the user has TOTP: send the same request again with a code. No
   * session exists yet and the failure counter is unchanged. Only a correct password gets this
   * answer, so it does not reveal whether an address has an account.
   */
  | { readonly status: 'totp_required' }
  /** The limit store is down: sign-in is refused (fail closed, SEC-022). */
  | { readonly status: 'unavailable' };

export type AuthenticateResult =
  | {
      readonly status: 'ok';
      readonly userId: string;
      readonly role: string;
      readonly sessionId: string;
      readonly csrfToken: string;
    }
  /** Unknown, expired, revoked or malformed: one answer for all of them. */
  | { readonly status: 'invalid' };

export interface SignInServiceOptions {
  readonly tenantId: string;
  readonly storage: SignInStorage;
  readonly passwordHasher: PasswordHasher;
  /** Keyed hash for session tokens: only the hash is stored. Purpose `session-token`. */
  readonly sessionHasher: KeyedHasher;
  /** Derives the CSRF token from the session token. Purpose `csrf-token`. */
  readonly csrfHasher: KeyedHasher;
  /** Keyed hash of an e-mail address, used only to name a rate limit bucket. Purpose `signin-account`. */
  readonly accountHasher: KeyedHasher;
  readonly audit: AuditSink;
  readonly rateLimiter: RateLimiterPort;
  readonly clock: Clock;
  /** Checks TOTP and backup codes. Without it, a user who has TOTP cannot sign in (fail closed). */
  readonly secondFactor?: SecondFactorVerifier;
  readonly idleTimeoutMs?: number;
  readonly absoluteTimeoutMs?: number;
}

export interface SignInInput {
  readonly email: string;
  readonly password: Secret;
  /** A TOTP code or an unused backup code. Needed only when the account has TOTP enabled. */
  readonly code?: Secret;
  /** Short identifier of the caller, such as an IP address. Used only for rate limiting. */
  readonly source: string;
  /**
   * The session the caller already holds, if any. It is revoked after a successful sign-in, so a
   * session id never survives a login (rotation, SEC-001).
   */
  readonly previousSessionToken?: Secret;
}

export interface SignInService {
  signIn(input: SignInInput): Promise<SignInResult>;
  /** Checks a session token. Idle and absolute timeouts and revocation all end a session. */
  authenticate(sessionToken: Secret): Promise<AuthenticateResult>;
  /** Ends the session on the server. Returns `true` if a live session was ended. */
  signOut(sessionToken: Secret): Promise<boolean>;
  /** The caller's own live sessions, newest first (Story 1.12). Never another user's. */
  listSessions(input: {
    readonly userId: string;
    readonly currentSessionId?: string;
  }): Promise<readonly SessionSummary[]>;
  /** Revokes one of the caller's own sessions. Another user's session id answers `not_found`. */
  revokeUserSession(input: {
    readonly userId: string;
    readonly sessionId: string;
  }): Promise<'revoked' | 'not_found'>;
}

/** Derives the CSRF token for a session. The browser must send it back on state-changing requests. */
export function csrfTokenFor(csrfHasher: KeyedHasher, sessionToken: string): string {
  return csrfHasher.hash(sessionToken);
}

/** Constant-time check of a CSRF token against the session it was issued for. */
export function csrfTokenMatches(
  csrfHasher: KeyedHasher,
  sessionToken: string,
  presented: string,
): boolean {
  return csrfHasher.matches(sessionToken, presented);
}

function looksLikeSessionToken(value: string): boolean {
  return value.startsWith(SESSION_TOKEN_PREFIX) && value.length > SESSION_TOKEN_PREFIX.length + 20;
}

/**
 * Password sign-in and sessions (FR-3, SEC-001, SEC-081). Facts this class guarantees:
 * - an unknown account, a wrong password and a malformed address get the same answer, after the
 *   same amount of password work (a dummy verification for the unknown cases);
 * - every attempt is rate limited per source and per account, and refused when the store is down;
 * - each sign-in creates a new session and revokes the one the caller presented (rotation);
 * - sessions end on idle timeout, absolute timeout, revocation or removal of the user;
 * - only a keyed hash of a session token is stored; passwords and tokens never reach audit entries.
 */
export async function createSignInService(options: SignInServiceOptions): Promise<SignInService> {
  const {
    storage,
    passwordHasher,
    sessionHasher,
    csrfHasher,
    accountHasher,
    audit,
    rateLimiter,
    clock,
    secondFactor,
  } = options;
  const tenantId = asTenantId(options.tenantId);
  const idleMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const absoluteMs = options.absoluteTimeoutMs ?? DEFAULT_ABSOLUTE_TIMEOUT_MS;
  if (
    !Number.isInteger(idleMs) ||
    idleMs < 1000 ||
    !Number.isInteger(absoluteMs) ||
    absoluteMs < idleMs
  ) {
    throw new TypeError(
      'Session timeouts must be whole milliseconds, idle >= 1 s and absolute >= idle',
    );
  }
  const now = (): Date => new Date(clock.nowMs());

  // A real hash that no account can match, so an unknown account costs the same work as a wrong
  // password. Computed once; its value is random and never stored.
  const dummyHash = await passwordHasher.hash(new Secret(randomBytes(24).toString('base64url')));

  async function consumeLimits(source: string, account: string) {
    const checks = [
      { bucket: `signin:src:${source}`, limit: SIGNIN_RATE_LIMIT.perSource },
      { bucket: `signin:acct:${account}`, limit: SIGNIN_RATE_LIMIT.perAccount },
    ];
    for (const check of checks) {
      const decision = await rateLimiter.consume({
        tenantId,
        bucket: check.bucket,
        limit: check.limit,
        windowMs: SIGNIN_RATE_LIMIT.windowMs,
      });
      if (decision.allowed) continue;
      if (decision.reason === 'store_unavailable') return { status: 'unavailable' as const };
      return { status: 'rate_limited' as const, retryAfterMs: decision.retryAfterMs };
    }
    return undefined;
  }

  async function revokePrevious(previous: Secret | undefined): Promise<void> {
    if (previous === undefined) return;
    const token = previous.reveal();
    if (!looksLikeSessionToken(token)) return;
    const record = await storage.findSessionByTokenHash(sessionHasher.hash(token));
    if (record !== undefined && record.revokedAt === null) {
      await storage.revokeSession(record.id, now());
    }
  }

  /** Counts one failed attempt against the account and locks it from the threshold on. */
  async function countFailure(account: PasswordAccount, attempted: Date): Promise<void> {
    if (account.credentialId === null) return;
    const failedSignIns = account.failedSignIns + 1;
    const lock =
      failedSignIns >= SIGNIN_LOCKOUT.threshold
        ? new Date(attempted.getTime() + lockoutDurationMs(failedSignIns))
        : null;
    await storage.recordFailedSignIn(account.credentialId, failedSignIns, lock);
  }

  return {
    async signIn(input) {
      const email = normalizeEmail(input.email);
      // The account bucket uses a keyed hash, so the address itself never enters a store key.
      const accountKey = accountHasher.hash(email ?? input.email.trim().toLowerCase());
      const limited = await consumeLimits(input.source, accountKey);
      if (limited !== undefined) {
        if (limited.status === 'rate_limited') {
          await audit.record({
            tenantId,
            actor: SYSTEM_SOURCE,
            action: 'auth.signin.locked',
            target: `account:${accountKey.slice(0, 16)}`,
          });
        }
        return limited;
      }

      const account = email === undefined ? undefined : await storage.findPasswordAccount(email);
      const stored = account?.passwordHash ?? undefined;
      // The password is always checked, so a locked account costs the same work as any other.
      const verified = await passwordHasher.verify(stored ?? dummyHash, input.password);
      const attempted = now();
      const lockedUntil = account?.lockedUntil ?? null;
      const locked = lockedUntil !== null && attempted.getTime() < lockedUntil.getTime();
      if (account === undefined || stored === undefined || !verified || locked) {
        // A locked account gives the same answer as a wrong password, so the lock does not reveal
        // whether an address has an account. The counter does not grow while the lock holds.
        if (account !== undefined && !locked) await countFailure(account, attempted);
        await audit.record({
          tenantId,
          actor: SYSTEM_SOURCE,
          action: locked ? 'auth.signin.locked' : 'auth.signin.failed',
          target: `account:${accountKey.slice(0, 16)}`,
        });
        return { status: 'invalid_credentials' };
      }

      // Second factor (Story 1.12). Only a correct password gets this far. A missing code asks for
      // one without touching the counter; a wrong or replayed code counts like a wrong password.
      let usedBackupCode = false;
      if (account.totpActive === true) {
        if (secondFactor === undefined) return { status: 'invalid_credentials' };
        if (input.code === undefined) return { status: 'totp_required' };
        const factor = await secondFactor.verify(account.userId, input.code.reveal());
        if (factor === 'invalid') {
          await countFailure(account, attempted);
          await audit.record({
            tenantId,
            actor: `user:${account.userId}`,
            action: 'auth.signin.totp_failed',
            target: `user:${account.userId}`,
          });
          return { status: 'invalid_credentials' };
        }
        usedBackupCode = factor === 'backup_code';
      }

      if (account.credentialId !== null && (account.failedSignIns > 0 || lockedUntil !== null)) {
        await storage.resetFailedSignIns(account.credentialId);
      }

      const sessionToken = `${SESSION_TOKEN_PREFIX}${randomBytes(SESSION_TOKEN_BYTES).toString('base64url')}`;
      const issuedAt = now();
      const absoluteExpiresAt = new Date(issuedAt.getTime() + absoluteMs);
      const idleExpiresAt = new Date(
        Math.min(issuedAt.getTime() + idleMs, absoluteExpiresAt.getTime()),
      );
      const sessionId = randomUUID();

      // Rotation: the new session exists before the old one is revoked, so a failure in between
      // leaves the user signed in rather than signed out.
      await storage.createSession({
        id: sessionId,
        userId: account.userId,
        tokenHash: sessionHasher.hash(sessionToken),
        now: issuedAt,
        idleExpiresAt,
        absoluteExpiresAt,
      });
      await revokePrevious(input.previousSessionToken);

      await audit.record({
        tenantId,
        actor: `user:${account.userId}`,
        action: 'auth.signin.succeeded',
        target: `session:${sessionId}`,
      });
      if (usedBackupCode) {
        await audit.record({
          tenantId,
          actor: `user:${account.userId}`,
          action: 'auth.signin.backup_code_used',
          target: `user:${account.userId}`,
        });
      }

      return {
        status: 'signed_in',
        userId: account.userId,
        role: account.role,
        sessionToken: new Secret(sessionToken),
        csrfToken: csrfTokenFor(csrfHasher, sessionToken),
        expiresAt: idleExpiresAt,
      };
    },

    async authenticate(sessionToken) {
      const token = sessionToken.reveal();
      if (!looksLikeSessionToken(token)) return { status: 'invalid' };
      const record = await storage.findSessionByTokenHash(sessionHasher.hash(token));
      if (record === undefined || record.revokedAt !== null) return { status: 'invalid' };

      const current = now();
      if (current >= record.idleExpiresAt || current >= record.absoluteExpiresAt) {
        return { status: 'invalid' };
      }
      const account = await storage.findAccountById(record.userId);
      if (account === undefined) return { status: 'invalid' };

      if (current.getTime() - record.lastSeenAt.getTime() >= SESSION_TOUCH_INTERVAL_MS) {
        const idle = new Date(
          Math.min(current.getTime() + idleMs, record.absoluteExpiresAt.getTime()),
        );
        await storage.touchSession(record.id, current, idle);
      }
      return {
        status: 'ok',
        userId: record.userId,
        role: account.role,
        sessionId: record.id,
        csrfToken: csrfTokenFor(csrfHasher, token),
      };
    },

    async signOut(sessionToken) {
      const token = sessionToken.reveal();
      if (!looksLikeSessionToken(token)) return false;
      const record = await storage.findSessionByTokenHash(sessionHasher.hash(token));
      if (record === undefined || record.revokedAt !== null) return false;
      const revoked = await storage.revokeSession(record.id, now());
      if (revoked) {
        await audit.record({
          tenantId,
          actor: `user:${record.userId}`,
          action: 'auth.signout',
          target: `session:${record.id}`,
        });
      }
      return revoked;
    },

    async listSessions({ userId, currentSessionId }) {
      const rows = await storage.listSessions(userId, now());
      return rows
        .map((row) => ({
          id: row.id,
          createdAt: row.createdAt,
          lastSeenAt: row.lastSeenAt,
          expiresAt: new Date(
            Math.min(row.idleExpiresAt.getTime(), row.absoluteExpiresAt.getTime()),
          ),
          current: row.id === currentSessionId,
        }))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    },

    async revokeUserSession({ userId, sessionId }) {
      const revoked = await storage.revokeSessionForUser(sessionId, userId, now());
      if (!revoked) return 'not_found';
      await audit.record({
        tenantId,
        actor: `user:${userId}`,
        action: 'auth.session.revoked',
        target: `session:${sessionId}`,
      });
      return 'revoked';
    },
  };
}
