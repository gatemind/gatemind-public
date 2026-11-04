import { createHash } from 'node:crypto';
import type { AuditEvent, AuditSink, RateLimiterPort } from '@gatemind/ports';
import type { KeyedHasher } from '@gatemind/secrets';
import { type EpochMs, Secret } from '@gatemind/types';
import { describe, expect, it } from 'vitest';
import { createPasswordHasher } from './password-hasher';
import {
  type SignInStorage,
  type SignInResult,
  SESSION_TOKEN_PREFIX,
  SESSION_TOUCH_INTERVAL_MS,
  SIGNIN_LOCKOUT,
  SIGNIN_RATE_LIMIT,
  createSignInService,
  lockoutDurationMs,
} from './sign-in-service';

const TENANT = 'default';
const EMAIL = 'owner@example.com';
const GOOD_PASSWORD = 'correct horse battery staple';
const MINUTE = 60 * 1000;
const fast = createPasswordHasher({ memoryKiB: 64, passes: 1, parallelism: 1 });

const sha = (value: string): string => createHash('sha256').update(value).digest('hex');
/** Keyed-hash stand-in for tests: a prefix keeps the three purposes apart. */
const hasher = (purpose: string): KeyedHasher => ({
  hash: (value) => sha(`${purpose}:${value}`),
  matches: (value, stored) => sha(`${purpose}:${value}`) === stored,
});

interface Account {
  userId: string;
  role: string;
  passwordHash: string | null;
  credentialId: string | null;
  failedSignIns: number;
  lockedUntil: Date | null;
}

interface Row {
  id: string;
  userId: string;
  tokenHash: string;
  lastSeenAt: Date;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
  revokedAt: Date | null;
}

interface Harness {
  clock: { now: number; nowMs(): EpochMs };
  sessions: Row[];
  audit: AuditEvent[];
  limiter: { mode: 'allow' | 'limit' | 'down'; buckets: string[] };
  accounts: Map<string, Account>;
  service: Awaited<ReturnType<typeof createSignInService>>;
}

async function harness(
  timeouts: { idleTimeoutMs?: number; absoluteTimeoutMs?: number } = {},
): Promise<Harness> {
  const clock = {
    now: Date.parse('2026-11-04T10:00:00Z'),
    nowMs: () => clock.now as EpochMs,
  };
  const sessions: Row[] = [];
  const audit: AuditEvent[] = [];
  const limiter = { mode: 'allow' as 'allow' | 'limit' | 'down', buckets: [] as string[] };
  const accounts = new Map<string, Account>();
  accounts.set(EMAIL, {
    userId: 'user-1',
    role: 'owner',
    passwordHash: await fast.hash(new Secret(GOOD_PASSWORD)),
    credentialId: 'cred-1',
    failedSignIns: 0,
    lockedUntil: null,
  });

  const storage: SignInStorage = {
    async findPasswordAccount(email) {
      return accounts.get(email);
    },
    async findAccountById(userId) {
      for (const account of accounts.values()) {
        if (account.userId === userId) return { role: account.role };
      }
      return undefined;
    },
    async createSession(row) {
      sessions.push({
        id: row.id,
        userId: row.userId,
        tokenHash: row.tokenHash,
        lastSeenAt: row.now,
        idleExpiresAt: row.idleExpiresAt,
        absoluteExpiresAt: row.absoluteExpiresAt,
        revokedAt: null,
      });
    },
    async recordFailedSignIn(credentialId, failedSignIns, lockedUntil) {
      const account = [...accounts.values()].find((a) => a.credentialId === credentialId)!;
      account.failedSignIns = failedSignIns;
      account.lockedUntil = lockedUntil;
    },
    async resetFailedSignIns(credentialId) {
      const account = [...accounts.values()].find((a) => a.credentialId === credentialId)!;
      account.failedSignIns = 0;
      account.lockedUntil = null;
    },
    async findSessionByTokenHash(tokenHash) {
      return sessions.find((s) => s.tokenHash === tokenHash);
    },
    async touchSession(id, now, idleExpiresAt) {
      const session = sessions.find((s) => s.id === id)!;
      session.lastSeenAt = now;
      session.idleExpiresAt = idleExpiresAt;
    },
    async revokeSession(id, now) {
      const session = sessions.find((s) => s.id === id);
      if (session === undefined || session.revokedAt !== null) return false;
      session.revokedAt = now;
      return true;
    },
  };

  const auditSink: AuditSink = {
    async record(event) {
      audit.push(event);
      return { seq: audit.length, hash: 'h' };
    },
  };

  const rateLimiter: RateLimiterPort = {
    async consume(request) {
      limiter.buckets.push(request.bucket);
      if (limiter.mode === 'down') return { allowed: false, reason: 'store_unavailable' };
      if (limiter.mode === 'limit')
        return { allowed: false, reason: 'limit_exceeded', retryAfterMs: 60_000 };
      return { allowed: true, remaining: 1, resetAfterMs: 60_000 };
    },
  };

  const service = await createSignInService({
    tenantId: TENANT,
    storage,
    passwordHasher: fast,
    sessionHasher: hasher('session'),
    csrfHasher: hasher('csrf'),
    accountHasher: hasher('account'),
    audit: auditSink,
    rateLimiter,
    clock,
    ...timeouts,
  });

  return { clock, sessions, audit, limiter, accounts, service };
}

async function signIn(
  h: Harness,
  email = EMAIL,
  password = GOOD_PASSWORD,
  extra: { previousSessionToken?: Secret } = {},
): Promise<SignInResult> {
  return h.service.signIn({
    email,
    password: new Secret(password),
    source: '203.0.113.7',
    ...extra,
  });
}

function tokenOf(result: SignInResult): Secret {
  if (result.status !== 'signed_in') throw new Error(`expected signed_in, got ${result.status}`);
  return result.sessionToken;
}

describe('sign-in: credentials and enumeration (FR-3)', () => {
  it('signs in with the right password and issues a prefixed session token and a CSRF token', async () => {
    const h = await harness();
    const result = await signIn(h, '  Owner@Example.COM ');

    expect(result.status).toBe('signed_in');
    if (result.status !== 'signed_in') return;
    expect(result.userId).toBe('user-1');
    expect(result.role).toBe('owner');
    expect(result.sessionToken.reveal().startsWith(SESSION_TOKEN_PREFIX)).toBe(true);
    expect(result.csrfToken).toMatch(/^[0-9a-f]{64}$/);
  });

  it('answers a wrong password and an unknown account in exactly the same way', async () => {
    const h = await harness();
    const wrongPassword = await signIn(h, EMAIL, 'wrong password value here');
    const unknownAccount = await signIn(h, 'nobody@example.com', GOOD_PASSWORD);
    const malformed = await signIn(h, 'not-an-email', GOOD_PASSWORD);

    expect(wrongPassword).toEqual({ status: 'invalid_credentials' });
    expect(unknownAccount).toEqual({ status: 'invalid_credentials' });
    expect(malformed).toEqual({ status: 'invalid_credentials' });
  });

  it('refuses an account that has no password credential, like an unknown one', async () => {
    const h = await harness();
    h.accounts.get(EMAIL)!.passwordHash = null;
    expect(await signIn(h)).toEqual({ status: 'invalid_credentials' });
    expect(h.sessions).toHaveLength(0);
  });

  it('creates no session on failure and stores only the keyed hash of a session token', async () => {
    const h = await harness();
    await signIn(h, EMAIL, 'wrong password value here');
    expect(h.sessions).toHaveLength(0);

    const token = tokenOf(await signIn(h)).reveal();
    expect(h.sessions).toHaveLength(1);
    expect(h.sessions[0]!.tokenHash).toBe(sha(`session:${token}`));
    expect(JSON.stringify(h.sessions)).not.toContain(token);
  });
});

describe('sign-in: audit without credentials (SEC-050)', () => {
  it('audits success and failure, and never writes the password or the token', async () => {
    const h = await harness();
    await signIn(h, EMAIL, 'wrong password value here');
    const token = tokenOf(await signIn(h)).reveal();

    expect(h.audit.map((e) => e.action)).toEqual([
      'auth.signin.failed',
      'auth.signin.succeeded',
    ]);
    const written = JSON.stringify(h.audit);
    expect(written).not.toContain(GOOD_PASSWORD);
    expect(written).not.toContain('wrong password value here');
    expect(written).not.toContain(token);
    expect(written).not.toContain(EMAIL);
  });
});

describe('sign-in: rate limits and fail closed (SEC-021, SEC-022)', () => {
  it('limits per source and per account, through the rate limiter port', async () => {
    const h = await harness();
    await signIn(h);
    expect(h.limiter.buckets).toHaveLength(2);
    expect(h.limiter.buckets[0]).toBe('signin:src:203.0.113.7');
    expect(h.limiter.buckets[1]).toMatch(/^signin:acct:[0-9a-f]{64}$/);
    expect(h.limiter.buckets[1]).not.toContain(EMAIL);
    expect(SIGNIN_RATE_LIMIT.perAccount).toBeLessThan(SIGNIN_RATE_LIMIT.perSource);
  });

  it('returns rate_limited with the retry time and audits the lockout, with no session', async () => {
    const h = await harness();
    h.limiter.mode = 'limit';
    const result = await signIn(h);

    expect(result).toEqual({ status: 'rate_limited', retryAfterMs: 60_000 });
    expect(h.sessions).toHaveLength(0);
    expect(h.audit.map((e) => e.action)).toEqual(['auth.signin.locked']);
  });

  it('refuses sign-in when the limit store is down (fail closed)', async () => {
    const h = await harness();
    h.limiter.mode = 'down';
    expect(await signIn(h)).toEqual({ status: 'unavailable' });
    expect(h.sessions).toHaveLength(0);
  });
});

describe('sign-in: session rotation (SEC-001)', () => {
  it('revokes the session the caller presented when they sign in again', async () => {
    const h = await harness();
    const first = tokenOf(await signIn(h));
    const second = tokenOf(await signIn(h, EMAIL, GOOD_PASSWORD, { previousSessionToken: first }));

    expect(second.reveal()).not.toBe(first.reveal());
    expect((await h.service.authenticate(first)).status).toBe('invalid');
    expect((await h.service.authenticate(second)).status).toBe('ok');
  });

  it('signs in normally when the presented session is unknown or garbage', async () => {
    const h = await harness();
    const result = await signIn(h, EMAIL, GOOD_PASSWORD, {
      previousSessionToken: new Secret('gmss_not-a-real-session-token-value'),
    });
    expect(result.status).toBe('signed_in');
  });
});

describe('sessions: idle and absolute timeouts (SEC-081)', () => {
  it('ends a session after the idle timeout', async () => {
    const h = await harness({ idleTimeoutMs: 30 * MINUTE });
    const token = tokenOf(await signIn(h));
    h.clock.now += 31 * MINUTE;
    expect((await h.service.authenticate(token)).status).toBe('invalid');
  });

  it('keeps an active session alive: activity extends the idle time', async () => {
    const h = await harness({ idleTimeoutMs: 30 * MINUTE });
    const token = tokenOf(await signIn(h));
    h.clock.now += SESSION_TOUCH_INTERVAL_MS + 1;
    expect((await h.service.authenticate(token)).status).toBe('ok');
    h.clock.now += 25 * MINUTE;
    expect((await h.service.authenticate(token)).status).toBe('ok');
  });

  it('ends a session at the absolute timeout even when it is active', async () => {
    const h = await harness({ idleTimeoutMs: 60 * MINUTE, absoluteTimeoutMs: 120 * MINUTE });
    const token = tokenOf(await signIn(h));
    h.clock.now += 59 * MINUTE;
    expect((await h.service.authenticate(token)).status).toBe('ok');
    h.clock.now += 59 * MINUTE;
    expect((await h.service.authenticate(token)).status).toBe('ok');
    h.clock.now += 2 * MINUTE;
    expect((await h.service.authenticate(token)).status).toBe('invalid');
  });

  it('rejects a malformed token without a store lookup', async () => {
    const h = await harness();
    expect((await h.service.authenticate(new Secret('nope'))).status).toBe('invalid');
  });

  it('rejects a session whose user no longer exists', async () => {
    const h = await harness();
    const token = tokenOf(await signIn(h));
    h.accounts.clear();
    expect((await h.service.authenticate(token)).status).toBe('invalid');
  });

  it('refuses invalid timeout settings at construction', async () => {
    await expect(harness({ idleTimeoutMs: 500 })).rejects.toThrow(TypeError);
    await expect(
      harness({ idleTimeoutMs: 60 * MINUTE, absoluteTimeoutMs: 30 * MINUTE }),
    ).rejects.toThrow(TypeError);
  });
});

describe('sessions: sign-out (SEC-001)', () => {
  it('ends the session on the server, so the token stops working at once', async () => {
    const h = await harness();
    const token = tokenOf(await signIn(h));
    expect(await h.service.signOut(token)).toBe(true);
    expect((await h.service.authenticate(token)).status).toBe('invalid');
    expect(h.audit.map((e) => e.action)).toContain('auth.signout');
  });

  it('returns false when the session is already ended or the token is unknown', async () => {
    const h = await harness();
    const token = tokenOf(await signIn(h));
    expect(await h.service.signOut(token)).toBe(true);
    expect(await h.service.signOut(token)).toBe(false);
    expect(await h.service.signOut(new Secret('gmss_unknown-session-token-value'))).toBe(false);
  });

  it('issues a CSRF token that is derived from the session and matches on every request', async () => {
    const h = await harness();
    const result = await signIn(h);
    if (result.status !== 'signed_in') throw new Error('expected signed_in');
    const checked = await h.service.authenticate(result.sessionToken);
    expect(checked.status).toBe('ok');
    if (checked.status !== 'ok') return;
    expect(checked.csrfToken).toBe(result.csrfToken);
  });
});

describe('escalating account lockout (AC3)', () => {
  const wrong = (h: Harness, email = EMAIL) =>
    h.service.signIn({ email, password: new Secret('not the password'), source: 'src-lock' });
  const right = (h: Harness) =>
    h.service.signIn({ email: EMAIL, password: new Secret(GOOD_PASSWORD), source: 'src-lock' });

  it('locks the account after the threshold, even for the right password', async () => {
    const h = await harness();
    for (let i = 0; i < SIGNIN_LOCKOUT.threshold; i++) {
      expect((await wrong(h)).status).toBe('invalid_credentials');
    }
    expect((await right(h)).status).toBe('invalid_credentials');
    h.clock.now += SIGNIN_LOCKOUT.baseMs - 1000;
    expect((await right(h)).status).toBe('invalid_credentials');
    h.clock.now += 2000;
    expect((await right(h)).status).toBe('signed_in');
  });

  it('doubles the lock on each further failure and caps it', async () => {
    const h = await harness();
    for (let i = 0; i < SIGNIN_LOCKOUT.threshold; i++) await wrong(h);
    const expected = [2, 4, 8, 15, 15];
    for (const minutes of expected) {
      const locked = h.accounts.get(EMAIL)!.lockedUntil!.getTime() - h.clock.now;
      expect(locked).toBe(lockoutDurationMs(h.accounts.get(EMAIL)!.failedSignIns));
      h.clock.now += locked;
      expect((await wrong(h)).status).toBe('invalid_credentials');
      expect(h.accounts.get(EMAIL)!.lockedUntil!.getTime() - h.clock.now).toBe(minutes * MINUTE);
    }
  });

  it('computes the lock duration from the failure count', () => {
    expect(lockoutDurationMs(5)).toBe(1 * MINUTE);
    expect(lockoutDurationMs(6)).toBe(2 * MINUTE);
    expect(lockoutDurationMs(7)).toBe(4 * MINUTE);
    expect(lockoutDurationMs(8)).toBe(8 * MINUTE);
    expect(lockoutDurationMs(9)).toBe(15 * MINUTE);
    expect(lockoutDurationMs(40)).toBe(15 * MINUTE);
  });

  it('does not count attempts made while the lock holds', async () => {
    const h = await harness();
    for (let i = 0; i < SIGNIN_LOCKOUT.threshold; i++) await wrong(h);
    const before = h.accounts.get(EMAIL)!.failedSignIns;
    await wrong(h);
    await right(h);
    expect(h.accounts.get(EMAIL)!.failedSignIns).toBe(before);
  });

  it('resets the counter on a successful sign-in', async () => {
    const h = await harness();
    for (let i = 0; i < SIGNIN_LOCKOUT.threshold - 1; i++) await wrong(h);
    expect((await right(h)).status).toBe('signed_in');
    expect(h.accounts.get(EMAIL)!.failedSignIns).toBe(0);
    for (let i = 0; i < SIGNIN_LOCKOUT.threshold - 1; i++) await wrong(h);
    expect((await right(h)).status).toBe('signed_in');
  });

  it('answers an unknown account exactly like a locked one', async () => {
    const h = await harness();
    const unknown = await wrong(h, 'nobody@example.com');
    for (let i = 0; i < SIGNIN_LOCKOUT.threshold; i++) await wrong(h);
    const lockedAnswer = await right(h);
    expect(unknown).toEqual({ status: 'invalid_credentials' });
    expect(lockedAnswer).toEqual(unknown);
  });
});
