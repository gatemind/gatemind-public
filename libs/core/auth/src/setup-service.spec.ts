import { createHash } from 'node:crypto';
import type { AuditEvent, AuditSink, RateLimiterPort } from '@gatemind/ports';
import type { KeyedHasher } from '@gatemind/secrets';
import { type EpochMs, Secret } from '@gatemind/types';
import { describe, expect, it } from 'vitest';
import { createPasswordHasher } from './password-hasher';
import {
  type FirstAdminStorage,
  SETUP_RATE_LIMIT,
  SETUP_TOKEN_PREFIX,
  SetupTokenError,
  createSetupService,
  isAcceptablePassword,
  normalizeEmail,
} from './setup-service';

const TENANT = 'default';
const GOOD_PASSWORD = 'correct horse battery staple';
const fast = createPasswordHasher({ memoryKiB: 64, passes: 1, parallelism: 1 });

/** A keyed hash for tests only: SHA-256 is enough to check the service's behaviour. */
const testHasher: KeyedHasher = {
  hash: (value) => createHash('sha256').update(value).digest('hex'),
  matches: (value, stored) => createHash('sha256').update(value).digest('hex') === stored,
};

interface Harness {
  storage: FirstAdminStorage & {
    tokens: { id: string; tokenHash: string; expiresAt: Date; used: boolean }[];
    users: { email: string; role: string }[];
    credentials: { secret: string }[];
  };
  audit: AuditEvent[];
  clock: { now: number; nowMs(): EpochMs };
  limiter: { decision: 'allow' | 'limit' | 'down'; calls: string[] };
  service: ReturnType<typeof createSetupService>;
}

function harness(overrides: { tokenTtlMs?: number } = {}): Harness {
  const tokens: { id: string; tokenHash: string; expiresAt: Date; used: boolean }[] = [];
  const users: { email: string; role: string }[] = [];
  const credentials: { secret: string }[] = [];
  const audit: AuditEvent[] = [];
  const clock = {
    now: Date.parse('2026-11-04T10:00:00Z'),
    nowMs: () => clock.now as EpochMs,
  };
  const limiter = { decision: 'allow' as 'allow' | 'limit' | 'down', calls: [] as string[] };

  const storage: Harness['storage'] = {
    tokens,
    users,
    credentials,
    async isSetupRequired() {
      return users.length === 0;
    },
    async replaceSetupToken(token) {
      for (let i = tokens.length - 1; i >= 0; i--) if (!tokens[i]!.used) tokens.splice(i, 1);
      tokens.push({ ...token, used: false });
    },
    async hasUsableToken(tokenHash, now) {
      return tokens.some((t) => t.tokenHash === tokenHash && !t.used && t.expiresAt > now);
    },
    async completeFirstAdmin({ tokenHash, now, user, credential }) {
      const token = tokens.find((t) => t.tokenHash === tokenHash && !t.used && t.expiresAt > now);
      if (!token) return 'invalid_token';
      if (users.length > 0) return 'already_set_up';
      token.used = true;
      users.push({ email: user.email, role: user.role });
      credentials.push({ secret: credential.secret });
      return 'created';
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
      limiter.calls.push(request.bucket);
      if (limiter.decision === 'down') return { allowed: false, reason: 'store_unavailable' };
      if (limiter.decision === 'limit')
        return { allowed: false, reason: 'limit_exceeded', retryAfterMs: 60_000 };
      return { allowed: true, remaining: 1, resetAfterMs: 60_000 };
    },
  };

  const service = createSetupService({
    tenantId: TENANT,
    storage,
    tokenHasher: testHasher,
    passwordHasher: fast,
    audit: auditSink,
    rateLimiter,
    clock,
    ...(overrides.tokenTtlMs === undefined ? {} : { tokenTtlMs: overrides.tokenTtlMs }),
  });

  return { storage, audit, clock, limiter, service };
}

describe('setup service: issuing the one-time token (SEC-080)', () => {
  it('generates a prefixed 256-bit token, stores only its hash, and shows the token once', async () => {
    const h = harness();
    const issued = await h.service.issueToken();

    expect(issued.status).toBe('issued');
    if (issued.status !== 'issued' || issued.source !== 'generated')
      throw new Error('expected a generated token');
    const token = issued.token.reveal();
    expect(token.startsWith(SETUP_TOKEN_PREFIX)).toBe(true);
    expect(token.length).toBeGreaterThanOrEqual(SETUP_TOKEN_PREFIX.length + 43);

    expect(h.storage.tokens).toHaveLength(1);
    expect(h.storage.tokens[0]!.tokenHash).toBe(testHasher.hash(token));
    expect(JSON.stringify(h.storage.tokens)).not.toContain(token);
  });

  it('replaces every earlier unused token, so only the newest one can work', async () => {
    const h = harness();
    const first = await h.service.issueToken();
    const second = await h.service.issueToken();
    if (first.status !== 'issued' || second.status !== 'issued') throw new Error('expected tokens');
    if (first.source !== 'generated' || second.source !== 'generated')
      throw new Error('expected generated');

    const result = await h.service.completeFirstAdmin({
      token: first.token,
      email: 'owner@example.com',
      password: new Secret(GOOD_PASSWORD),
      source: '203.0.113.7',
    });
    expect(result).toEqual({ status: 'invalid_token' });
    expect(h.storage.users).toHaveLength(0);
  });

  it('does nothing once an administrator exists', async () => {
    const h = harness();
    h.storage.users.push({ email: 'x@example.com', role: 'owner' });
    expect(await h.service.issueToken()).toEqual({ status: 'not_required' });
    expect(h.storage.tokens).toHaveLength(0);
  });

  it('accepts a supplied token from the secret mechanism when it is strong enough', async () => {
    const h = harness();
    const supplied = 'Abcdefghijklmnopqrstuvwxyz0123456789+/=';
    const issued = await h.service.issueToken({ supplied: new Secret(supplied) });
    expect(issued.status).toBe('issued');
    expect(h.storage.tokens[0]!.tokenHash).toBe(testHasher.hash(supplied));
  });

  it('rejects a weak supplied token without echoing it', async () => {
    const h = harness();
    const weak = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    await expect(h.service.issueToken({ supplied: new Secret(weak) })).rejects.toThrow(
      SetupTokenError,
    );
    await h.service.issueToken({ supplied: new Secret('short') }).catch((error: Error) => {
      expect(error.message).not.toContain('short');
    });
  });

  it('audits the issue event without the token', async () => {
    const h = harness();
    const issued = await h.service.issueToken();
    if (issued.status !== 'issued' || issued.source !== 'generated')
      throw new Error('expected token');
    expect(h.audit).toEqual([
      expect.objectContaining({ action: 'setup.token.issued', actor: 'system:setup' }),
    ]);
    expect(JSON.stringify(h.audit)).not.toContain(issued.token.reveal());
  });
});

describe('setup service: creating the first Owner (FR-2)', () => {
  it('creates the Owner with a hashed password, consumes the token and audits it', async () => {
    const h = harness();
    const issued = await h.service.issueToken();
    if (issued.status !== 'issued' || issued.source !== 'generated')
      throw new Error('expected token');

    const result = await h.service.completeFirstAdmin({
      token: issued.token,
      email: '  Owner@Example.COM ',
      password: new Secret(GOOD_PASSWORD),
      source: '203.0.113.7',
    });

    expect(result.status).toBe('created');
    expect(h.storage.users).toEqual([{ email: 'owner@example.com', role: 'owner' }]);
    expect(h.storage.credentials[0]!.secret).toMatch(/^\$argon2id\$/);
    expect(h.storage.credentials[0]!.secret).not.toContain(GOOD_PASSWORD);
    expect(h.storage.tokens[0]!.used).toBe(true);
    expect(h.audit.map((e) => e.action)).toEqual(['setup.token.issued', 'setup.admin.created']);
    expect(JSON.stringify(h.audit)).not.toContain(GOOD_PASSWORD);
  });

  it('refuses a second use of the token and a second setup, even with a valid token', async () => {
    const h = harness();
    const issued = await h.service.issueToken();
    if (issued.status !== 'issued' || issued.source !== 'generated')
      throw new Error('expected token');
    const input = {
      token: issued.token,
      email: 'owner@example.com',
      password: new Secret(GOOD_PASSWORD),
      source: 'ip',
    };

    expect((await h.service.completeFirstAdmin(input)).status).toBe('created');
    expect(await h.service.completeFirstAdmin(input)).toEqual({ status: 'already_set_up' });
    expect(h.storage.users).toHaveLength(1);
  });

  it('refuses a wrong token and creates nothing', async () => {
    const h = harness();
    await h.service.issueToken();
    const result = await h.service.completeFirstAdmin({
      token: new Secret(`${SETUP_TOKEN_PREFIX}wrong-token-value`),
      email: 'owner@example.com',
      password: new Secret(GOOD_PASSWORD),
      source: 'ip',
    });
    expect(result).toEqual({ status: 'invalid_token' });
    expect(h.storage.users).toHaveLength(0);
  });

  it('refuses an expired token', async () => {
    const h = harness({ tokenTtlMs: 60_000 });
    const issued = await h.service.issueToken();
    if (issued.status !== 'issued' || issued.source !== 'generated')
      throw new Error('expected token');
    h.clock.now += 60_001;

    const result = await h.service.completeFirstAdmin({
      token: issued.token,
      email: 'owner@example.com',
      password: new Secret(GOOD_PASSWORD),
      source: 'ip',
    });
    expect(result).toEqual({ status: 'invalid_token' });
  });

  it('reports which fields are invalid, without touching the token', async () => {
    const h = harness();
    const issued = await h.service.issueToken();
    if (issued.status !== 'issued' || issued.source !== 'generated')
      throw new Error('expected token');

    const result = await h.service.completeFirstAdmin({
      token: issued.token,
      email: 'not-an-email',
      password: new Secret('too short'),
      source: 'ip',
    });
    expect(result).toEqual({ status: 'invalid_input', fields: ['email', 'password'] });
    expect(h.storage.tokens[0]!.used).toBe(false);
  });

  it('checks the token before the expensive password hash', async () => {
    const h = harness();
    await h.service.issueToken();
    let hashed = false;
    const service = createSetupService({
      tenantId: TENANT,
      storage: h.storage,
      tokenHasher: testHasher,
      passwordHasher: {
        ...fast,
        hash: async (p) => {
          hashed = true;
          return fast.hash(p);
        },
      },
      audit: { record: async () => ({ seq: 1, hash: 'h' }) },
      rateLimiter: { consume: async () => ({ allowed: true, remaining: 1, resetAfterMs: 1 }) },
      clock: h.clock,
    });

    await service.completeFirstAdmin({
      token: new Secret('wrong-token-value-that-is-long-enough'),
      email: 'owner@example.com',
      password: new Secret(GOOD_PASSWORD),
      source: 'ip',
    });
    expect(hashed).toBe(false);
  });
});

describe('setup service: rate limits (SEC-022, SEC-080)', () => {
  it('limits per source and for the whole instance, through the rate limiter port', async () => {
    const h = harness();
    await h.service.completeFirstAdmin({
      token: new Secret('x'.repeat(40)),
      email: 'owner@example.com',
      password: new Secret(GOOD_PASSWORD),
      source: '203.0.113.7',
    });
    expect(h.limiter.calls).toEqual([`setup:src:203.0.113.7`, 'setup:all']);
    expect(SETUP_RATE_LIMIT.perSource).toBeLessThan(SETUP_RATE_LIMIT.global);
  });

  it('returns rate_limited with the retry time when the limit is reached', async () => {
    const h = harness();
    h.limiter.decision = 'limit';
    const result = await h.service.completeFirstAdmin({
      token: new Secret('x'.repeat(40)),
      email: 'owner@example.com',
      password: new Secret(GOOD_PASSWORD),
      source: 'ip',
    });
    expect(result).toEqual({ status: 'rate_limited', retryAfterMs: 60_000 });
    expect(h.storage.users).toHaveLength(0);
  });

  it('fails closed when the limit store is down', async () => {
    const h = harness();
    h.limiter.decision = 'down';
    const result = await h.service.completeFirstAdmin({
      token: new Secret('x'.repeat(40)),
      email: 'owner@example.com',
      password: new Secret(GOOD_PASSWORD),
      source: 'ip',
    });
    expect(result).toEqual({ status: 'unavailable' });
  });
});

describe('input helpers', () => {
  it('normalizes e-mail addresses and rejects malformed ones', () => {
    expect(normalizeEmail(' A@B.co ')).toBe('a@b.co');
    expect(normalizeEmail('no-at-sign.example')).toBeUndefined();
    expect(normalizeEmail('two@@example.com')).toBeUndefined();
    expect(normalizeEmail('')).toBeUndefined();
  });

  it('accepts passwords of 12 to 128 characters with no composition rule', () => {
    expect(isAcceptablePassword('x'.repeat(11))).toBe(false);
    expect(isAcceptablePassword('x'.repeat(12))).toBe(true);
    expect(isAcceptablePassword('x'.repeat(129))).toBe(false);
    expect(isAcceptablePassword('            ')).toBe(true);
  });
});
