import { createHash, randomBytes } from 'node:crypto';
import type { AuditEvent, AuditSink, RateLimiterPort } from '@gatemind/ports';
import {
  type KeyedHasher,
  MASTER_KEY_NAME,
  createEnvelopeEncryption,
  createLocalKeyManagement,
  createMemoryTenantKeyDirectory,
} from '@gatemind/secrets';
import { type EpochMs, Secret } from '@gatemind/types';
import * as OTPAuth from 'otpauth';
import { describe, expect, it } from 'vitest';
import { BACKUP_CODE_COUNT } from './backup-codes';
import {
  TOTP_PENDING_TTL_MS,
  TOTP_PERIOD_SECONDS,
  TOTP_RATE_LIMIT,
  type TotpRecord,
  type TotpService,
  type TotpStorage,
  createTotpService,
} from './totp';

/** Story 1.12: optional TOTP with backup codes (FR-3, SEC-081, SEC-011, SEC-022, SEC-050). */
const TENANT = 'default';
const USER = 'user-1';
const OTHER_USER = 'user-2';
const EMAIL = 'owner@example.com';
const STEP_MS = TOTP_PERIOD_SECONDS * 1000;

const sha = (value: string): string => createHash('sha256').update(value).digest('hex');
const backupHasher: KeyedHasher = {
  hash: (value) => sha(`backup-code:${value}`),
  matches: (value, stored) => sha(`backup-code:${value}`) === stored,
};

/** The code an authenticator app would show for `base32` at `timestamp`. */
function codeAt(base32: string, timestamp: number): string {
  return new OTPAuth.TOTP({
    algorithm: 'SHA1',
    digits: 6,
    period: TOTP_PERIOD_SECONDS,
    secret: OTPAuth.Secret.fromBase32(base32),
  }).generate({ timestamp });
}

interface StoredRow extends TotpRecord {
  confirmedAt: Date | null;
}
interface StoredCode {
  readonly hash: string;
  usedAt: Date | null;
}

/** In-memory storage with the same guarantees as `TotpStore` (atomic claims, one row per user). */
function fakeStorage() {
  const rows = new Map<string, StoredRow>();
  const codes = new Map<string, StoredCode[]>();
  let nextId = 1;

  const storage: TotpStorage = {
    async findTotp(userId) {
      return rows.get(userId);
    },
    async findUserEmail(userId) {
      return userId === USER ? EMAIL : undefined;
    },
    async savePending({ userId, secretEnvelope, now }) {
      const existing = rows.get(userId);
      if (existing?.status === 'active') return false;
      rows.set(userId, {
        id: `totp-${nextId++}`,
        status: 'pending',
        secretEnvelope,
        lastUsedStep: null,
        createdAt: now,
        confirmedAt: null,
      });
      return true;
    },
    async activate({ userId, step, backupCodeHashes, now }) {
      const row = rows.get(userId);
      if (row?.status !== 'pending') return false;
      rows.set(userId, { ...row, status: 'active', lastUsedStep: step, confirmedAt: now });
      codes.set(
        userId,
        backupCodeHashes.map((hash) => ({ hash, usedAt: null })),
      );
      return true;
    },
    async claimStep(userId, step) {
      const row = rows.get(userId);
      if (row?.status !== 'active') return false;
      if (row.lastUsedStep !== null && row.lastUsedStep >= step) return false;
      rows.set(userId, { ...row, lastUsedStep: step });
      return true;
    },
    async spendBackupCode(userId, hash, now) {
      const code = codes.get(userId)?.find((c) => c.hash === hash && c.usedAt === null);
      if (code === undefined) return false;
      code.usedAt = now;
      return true;
    },
    async countUnusedBackupCodes(userId) {
      return (codes.get(userId) ?? []).filter((c) => c.usedAt === null).length;
    },
    async replaceBackupCodes(userId, hashes) {
      if (rows.get(userId)?.status !== 'active') return false;
      codes.set(
        userId,
        hashes.map((hash) => ({ hash, usedAt: null })),
      );
      return true;
    },
    async remove(userId) {
      codes.delete(userId);
      return rows.delete(userId);
    },
  };
  return { storage, rows, codes };
}

interface Harness {
  readonly service: TotpService;
  readonly clock: { now: number; nowMs(): EpochMs };
  readonly rows: Map<string, StoredRow>;
  readonly codes: Map<string, StoredCode[]>;
  readonly audit: AuditEvent[];
  readonly limiter: { mode: 'allow' | 'limit' | 'down'; buckets: string[] };
}

async function harness(): Promise<Harness> {
  const clock = {
    now: Date.parse('2026-11-04T10:00:00Z'),
    nowMs: () => clock.now as EpochMs,
  };
  const { storage, rows, codes } = fakeStorage();
  const audit: AuditEvent[] = [];
  const limiter = { mode: 'allow' as 'allow' | 'limit' | 'down', buckets: [] as string[] };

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
      if (limiter.mode === 'limit') {
        return { allowed: false, reason: 'limit_exceeded', retryAfterMs: 90_000 };
      }
      return { allowed: true, remaining: 1, resetAfterMs: 60_000 };
    },
  };

  // The real envelope service with an in-memory key directory: what is stored is real ciphertext.
  const keyManagement = await createLocalKeyManagement({
    async get(name) {
      return name === MASTER_KEY_NAME ? new Secret(randomBytes(32).toString('base64')) : undefined;
    },
  });
  const vault = createEnvelopeEncryption({
    keyManagement,
    keyStores: createMemoryTenantKeyDirectory([TENANT]),
  });

  const service = createTotpService({
    tenantId: TENANT,
    storage,
    vault,
    backupCodeHasher: backupHasher,
    audit: auditSink,
    rateLimiter,
    clock,
  });
  return { service, clock, rows, codes, audit, limiter };
}

/** Starts and confirms TOTP for `USER`. Returns the secret, the backup codes and the confirm code. */
async function enable(h: Harness) {
  const begun = await h.service.begin(USER);
  if (begun.status !== 'pending') throw new Error('expected pending');
  const base32 = begun.secret.reveal();
  const confirmCode = codeAt(base32, h.clock.now);
  const confirmed = await h.service.confirm(USER, confirmCode);
  if (confirmed.status !== 'enabled') throw new Error(`expected enabled, got ${confirmed.status}`);
  return {
    base32,
    confirmCode,
    backupCodes: confirmed.backupCodes.map((code) => code.reveal()),
  };
}

describe('TOTP enrolment: secret shown once, stored encrypted (AC1, SEC-011)', () => {
  it('returns the secret and the otpauth URI once, with standard authenticator parameters', async () => {
    const h = await harness();
    const begun = await h.service.begin(USER);
    expect(begun.status).toBe('pending');
    if (begun.status !== 'pending') return;

    const uri = new URL(begun.uri.reveal());
    expect(uri.protocol).toBe('otpauth:');
    expect(uri.host).toBe('totp');
    expect(decodeURIComponent(uri.pathname)).toContain(EMAIL);
    expect(uri.searchParams.get('secret')).toBe(begun.secret.reveal());
    expect(uri.searchParams.get('issuer')).toBe('Gatemind');
    expect(uri.searchParams.get('algorithm')).toBe('SHA1');
    expect(uri.searchParams.get('digits')).toBe('6');
    expect(uri.searchParams.get('period')).toBe('30');
  });

  it('keeps the secret out of logs and JSON: it is a Secret value', async () => {
    const h = await harness();
    const begun = await h.service.begin(USER);
    if (begun.status !== 'pending') throw new Error('expected pending');
    const base32 = begun.secret.reveal();
    expect(JSON.stringify(begun)).not.toContain(base32);
    expect(String(begun.secret)).not.toContain(base32);
  });

  it('stores only an envelope: no plain secret is in the stored row', async () => {
    const h = await harness();
    const begun = await h.service.begin(USER);
    if (begun.status !== 'pending') throw new Error('expected pending');
    const row = h.rows.get(USER)!;
    expect(row.secretEnvelope.startsWith('gme1.')).toBe(true);
    expect(JSON.stringify(row)).not.toContain(begun.secret.reveal());
    expect(row.status).toBe('pending');
  });

  it('is not active after begin: a pending secret does not change sign-in', async () => {
    const h = await harness();
    await h.service.begin(USER);
    expect(await h.service.status(USER)).toEqual({
      enabled: false,
      pending: true,
      backupCodesRemaining: 0,
    });
    expect(await h.service.verify(USER, '123456')).toBe('invalid');
  });

  it('replaces an older pending secret when enrolment starts again', async () => {
    const h = await harness();
    const first = await h.service.begin(USER);
    const second = await h.service.begin(USER);
    if (first.status !== 'pending' || second.status !== 'pending') throw new Error('expected');
    expect(second.secret.reveal()).not.toBe(first.secret.reveal());

    const stale = await h.service.confirm(USER, codeAt(first.secret.reveal(), h.clock.now));
    expect(stale.status).toBe('invalid_code');
    const good = await h.service.confirm(USER, codeAt(second.secret.reveal(), h.clock.now));
    expect(good.status).toBe('enabled');
  });

  it('activates only after a valid code, and returns the backup codes once', async () => {
    const h = await harness();
    const { backupCodes } = await enable(h);
    expect(backupCodes).toHaveLength(BACKUP_CODE_COUNT);
    expect(new Set(backupCodes).size).toBe(BACKUP_CODE_COUNT);
    for (const code of backupCodes)
      expect(code).toMatch(/^[0-9a-hjkmnp-tv-z]{5}-[0-9a-hjkmnp-tv-z]{5}$/);
    expect(await h.service.status(USER)).toEqual({
      enabled: true,
      pending: false,
      backupCodesRemaining: BACKUP_CODE_COUNT,
    });
  });

  it('rejects a wrong or malformed code and stays pending', async () => {
    const h = await harness();
    const begun = await h.service.begin(USER);
    if (begun.status !== 'pending') throw new Error('expected pending');
    const right = codeAt(begun.secret.reveal(), h.clock.now);
    const wrong = right === '000000' ? '000001' : '000000';

    expect((await h.service.confirm(USER, wrong)).status).toBe('invalid_code');
    expect((await h.service.confirm(USER, 'abcdef')).status).toBe('invalid_code');
    expect((await h.service.confirm(USER, '12345')).status).toBe('invalid_code');
    expect((await h.service.confirm(USER, `${right}0`)).status).toBe('invalid_code');
    expect(h.rows.get(USER)!.status).toBe('pending');
    expect(h.audit).toHaveLength(0);
  });

  it('accepts a code with spaces, as authenticator apps show it', async () => {
    const h = await harness();
    const begun = await h.service.begin(USER);
    if (begun.status !== 'pending') throw new Error('expected pending');
    const code = codeAt(begun.secret.reveal(), h.clock.now);
    const spaced = `${code.slice(0, 3)} ${code.slice(3)}`;
    expect((await h.service.confirm(USER, spaced)).status).toBe('enabled');
  });

  it('forgets a pending enrolment that is not confirmed in time', async () => {
    const h = await harness();
    const begun = await h.service.begin(USER);
    if (begun.status !== 'pending') throw new Error('expected pending');
    h.clock.now += TOTP_PENDING_TTL_MS + 1000;
    expect((await h.service.status(USER)).pending).toBe(false);
    const late = await h.service.confirm(USER, codeAt(begun.secret.reveal(), h.clock.now));
    expect(late.status).toBe('no_pending');
    expect(h.rows.get(USER)!.status).toBe('pending');
  });

  it('answers no_pending without a started enrolment and already_enabled when active', async () => {
    const h = await harness();
    expect((await h.service.confirm(USER, '123456')).status).toBe('no_pending');
    const { base32 } = await enable(h);
    expect((await h.service.begin(USER)).status).toBe('already_enabled');
    expect((await h.service.confirm(USER, codeAt(base32, h.clock.now + STEP_MS))).status).toBe(
      'already_enabled',
    );
  });

  it('accepts the code of the previous or next step, not two steps away (clock drift window)', async () => {
    const early = await harness();
    const begunEarly = await early.service.begin(USER);
    if (begunEarly.status !== 'pending') throw new Error('expected pending');
    const tooOld = codeAt(begunEarly.secret.reveal(), early.clock.now - 2 * STEP_MS);
    expect((await early.service.confirm(USER, tooOld)).status).toBe('invalid_code');
    const previous = codeAt(begunEarly.secret.reveal(), early.clock.now - STEP_MS);
    expect((await early.service.confirm(USER, previous)).status).toBe('enabled');

    const late = await harness();
    const begunLate = await late.service.begin(USER);
    if (begunLate.status !== 'pending') throw new Error('expected pending');
    const tooNew = codeAt(begunLate.secret.reveal(), late.clock.now + 2 * STEP_MS);
    expect((await late.service.confirm(USER, tooNew)).status).toBe('invalid_code');
    const next = codeAt(begunLate.secret.reveal(), late.clock.now + STEP_MS);
    expect((await late.service.confirm(USER, next)).status).toBe('enabled');
  });

  it('audits enabling without any secret, code or URI (AC4, SEC-050)', async () => {
    const h = await harness();
    const { base32, confirmCode, backupCodes } = await enable(h);
    expect(h.audit).toHaveLength(1);
    expect(h.audit[0]).toMatchObject({
      tenantId: TENANT,
      actor: `user:${USER}`,
      action: 'auth.totp.enabled',
      target: `user:${USER}`,
    });
    const text = JSON.stringify(h.audit);
    for (const value of [base32, confirmCode, ...backupCodes, 'otpauth']) {
      expect(text).not.toContain(value);
    }
  });
});

describe('TOTP verification at sign-in: one use per code (AC2)', () => {
  it('accepts a current code once and rejects the same code again (replay)', async () => {
    const h = await harness();
    const { base32 } = await enable(h);
    h.clock.now += STEP_MS;
    const code = codeAt(base32, h.clock.now);
    expect(await h.service.verify(USER, code)).toBe('totp');
    expect(await h.service.verify(USER, code)).toBe('invalid');
  });

  it('does not accept the code that confirmed enrolment a second time', async () => {
    const h = await harness();
    const { confirmCode } = await enable(h);
    expect(await h.service.verify(USER, confirmCode)).toBe('invalid');
  });

  it('rejects an older step once a newer one was used, even inside the drift window', async () => {
    const h = await harness();
    const { base32 } = await enable(h);
    h.clock.now += 5 * STEP_MS;
    const older = codeAt(base32, h.clock.now - STEP_MS);
    const newer = codeAt(base32, h.clock.now + STEP_MS);
    expect(await h.service.verify(USER, newer)).toBe('totp');
    expect(await h.service.verify(USER, older)).toBe('invalid');
  });

  it('lets only one of two concurrent requests with the same code through', async () => {
    const h = await harness();
    const { base32 } = await enable(h);
    h.clock.now += STEP_MS;
    const code = codeAt(base32, h.clock.now);
    const results = await Promise.all([h.service.verify(USER, code), h.service.verify(USER, code)]);
    expect(results.filter((r) => r === 'totp')).toHaveLength(1);
  });

  it('rejects wrong, malformed and empty codes', async () => {
    const h = await harness();
    const { base32 } = await enable(h);
    h.clock.now += STEP_MS;
    const right = codeAt(base32, h.clock.now);
    const wrong = right === '000000' ? '000001' : '000000';
    for (const code of [wrong, '', '12345', '1234567', 'abcdef', 'x'.repeat(200)]) {
      expect(await h.service.verify(USER, code)).toBe('invalid');
    }
  });

  it('is not usable for another user, and a user without TOTP always fails', async () => {
    const h = await harness();
    const { base32 } = await enable(h);
    h.clock.now += STEP_MS;
    expect(await h.service.verify(OTHER_USER, codeAt(base32, h.clock.now))).toBe('invalid');
  });

  it('spends a backup code exactly once and accepts it in any readable form', async () => {
    const h = await harness();
    const { backupCodes } = await enable(h);
    const [first, second] = backupCodes as [string, string];

    expect(await h.service.verify(USER, first)).toBe('backup_code');
    expect(await h.service.verify(USER, first)).toBe('invalid');

    const readable = second.toUpperCase().replace('-', ' ');
    expect(await h.service.verify(USER, readable)).toBe('backup_code');
    expect((await h.service.status(USER)).backupCodesRemaining).toBe(BACKUP_CODE_COUNT - 2);
  });

  it('lets only one of two concurrent requests spend the same backup code', async () => {
    const h = await harness();
    const { backupCodes } = await enable(h);
    const code = backupCodes[0]!;
    const results = await Promise.all([h.service.verify(USER, code), h.service.verify(USER, code)]);
    expect(results.filter((r) => r === 'backup_code')).toHaveLength(1);
  });

  it('stores only keyed hashes of backup codes', async () => {
    const h = await harness();
    const { backupCodes } = await enable(h);
    const stored = JSON.stringify(h.codes.get(USER));
    for (const code of backupCodes) {
      expect(stored).not.toContain(code);
      expect(stored).not.toContain(code.replace('-', ''));
    }
  });

  it('does not accept a backup code of another user', async () => {
    const h = await harness();
    const { backupCodes } = await enable(h);
    expect(await h.service.verify(OTHER_USER, backupCodes[0]!)).toBe('invalid');
  });
});

describe('disabling TOTP and regenerating backup codes (AC4)', () => {
  it('needs a valid code to disable, and keeps TOTP on after a wrong one', async () => {
    const h = await harness();
    const { base32 } = await enable(h);
    h.clock.now += STEP_MS;
    const right = codeAt(base32, h.clock.now);
    const wrong = right === '000000' ? '000001' : '000000';

    expect((await h.service.disable(USER, wrong)).status).toBe('invalid_code');
    expect((await h.service.status(USER)).enabled).toBe(true);
    expect((await h.service.disable(USER, right)).status).toBe('disabled');
    expect(await h.service.status(USER)).toEqual({
      enabled: false,
      pending: false,
      backupCodesRemaining: 0,
    });
    expect(h.rows.has(USER)).toBe(false);
    expect(h.codes.has(USER)).toBe(false);
  });

  it('can be disabled with an unused backup code when the authenticator is lost', async () => {
    const h = await harness();
    const { backupCodes } = await enable(h);
    expect((await h.service.disable(USER, backupCodes[0]!)).status).toBe('disabled');
  });

  it('does not accept a replayed code to disable', async () => {
    const h = await harness();
    const { confirmCode } = await enable(h);
    expect((await h.service.disable(USER, confirmCode)).status).toBe('invalid_code');
    expect((await h.service.status(USER)).enabled).toBe(true);
  });

  it('answers not_enabled when there is nothing to disable', async () => {
    const h = await harness();
    expect((await h.service.disable(USER, '123456')).status).toBe('not_enabled');
    await h.service.begin(USER);
    expect((await h.service.disable(USER, '123456')).status).toBe('not_enabled');
  });

  it('audits disabling without any code (AC4, SEC-050)', async () => {
    const h = await harness();
    const { backupCodes } = await enable(h);
    const code = backupCodes[0]!;
    await h.service.disable(USER, code);
    const entry = h.audit.find((e) => e.action === 'auth.totp.disabled')!;
    expect(entry).toMatchObject({ actor: `user:${USER}`, target: `user:${USER}` });
    expect(JSON.stringify(h.audit)).not.toContain(code);
  });

  it('lets the user enrol again after disabling, with a new secret', async () => {
    const h = await harness();
    const first = await enable(h);
    await h.service.disable(USER, first.backupCodes[0]!);
    h.clock.now += STEP_MS;
    const second = await enable(h);
    expect(second.base32).not.toBe(first.base32);
  });

  it('replaces all backup codes after a valid code, and the old ones stop working', async () => {
    const h = await harness();
    const { base32, backupCodes: old } = await enable(h);
    h.clock.now += STEP_MS;
    const result = await h.service.regenerateBackupCodes(USER, codeAt(base32, h.clock.now));
    expect(result.status).toBe('regenerated');
    if (result.status !== 'regenerated') return;

    const fresh = result.backupCodes.map((c) => c.reveal());
    expect(fresh).toHaveLength(BACKUP_CODE_COUNT);
    expect(fresh.filter((c) => old.includes(c))).toEqual([]);
    expect(await h.service.verify(USER, old[0]!)).toBe('invalid');
    expect(await h.service.verify(USER, fresh[0]!)).toBe('backup_code');
    expect(h.audit.some((e) => e.action === 'auth.backup_codes.regenerated')).toBe(true);
    expect(JSON.stringify(h.audit)).not.toContain(fresh[0]!);
  });

  it('does not regenerate on a wrong code, and old codes keep working', async () => {
    const h = await harness();
    const { backupCodes } = await enable(h);
    expect((await h.service.regenerateBackupCodes(USER, '000000')).status).toBe('invalid_code');
    expect(await h.service.verify(USER, backupCodes[0]!)).toBe('backup_code');
  });

  it('answers not_enabled for regenerating without an active factor', async () => {
    const h = await harness();
    expect((await h.service.regenerateBackupCodes(USER, '123456')).status).toBe('not_enabled');
  });
});

describe('rate limits and fail closed (AC2, SEC-022)', () => {
  it('limits confirm, disable and new backup codes per user through the rate limiter port', async () => {
    const h = await harness();
    await h.service.begin(USER);
    await h.service.confirm(USER, '000000');
    await h.service.disable(USER, '000000');
    await h.service.regenerateBackupCodes(USER, '000000');
    expect(h.limiter.buckets).toEqual([
      `totp:user:${USER}`,
      `totp:user:${USER}`,
      `totp:user:${USER}`,
    ]);
    expect(TOTP_RATE_LIMIT.perUser).toBeGreaterThan(0);
  });

  it('returns rate_limited with the retry time and changes nothing', async () => {
    const h = await harness();
    const { base32 } = await enable(h);
    h.clock.now += STEP_MS;
    h.limiter.mode = 'limit';
    const code = codeAt(base32, h.clock.now);

    expect(await h.service.disable(USER, code)).toEqual({
      status: 'rate_limited',
      retryAfterMs: 90_000,
    });
    expect(await h.service.regenerateBackupCodes(USER, code)).toEqual({
      status: 'rate_limited',
      retryAfterMs: 90_000,
    });
    h.limiter.mode = 'allow';
    expect((await h.service.status(USER)).enabled).toBe(true);
    // The limited attempts did not use up the code.
    expect((await h.service.disable(USER, code)).status).toBe('disabled');
  });

  it('refuses confirm, disable and new backup codes when the limit store is down (fail closed)', async () => {
    const h = await harness();
    const begun = await h.service.begin(USER);
    if (begun.status !== 'pending') throw new Error('expected pending');
    h.limiter.mode = 'down';
    const code = codeAt(begun.secret.reveal(), h.clock.now);

    expect(await h.service.confirm(USER, code)).toEqual({ status: 'unavailable' });
    expect(await h.service.disable(USER, code)).toEqual({ status: 'unavailable' });
    expect(await h.service.regenerateBackupCodes(USER, code)).toEqual({ status: 'unavailable' });
    expect(h.rows.get(USER)!.status).toBe('pending');
  });
});

describe('the secret stays encrypted at rest (SEC-011)', () => {
  it("binds the envelope to the user: another user's context cannot read it", async () => {
    const h = await harness();
    await enable(h);
    // Move the stored envelope to another user. The encryption context no longer matches, so the
    // service cannot read the secret and refuses every code instead of accepting any.
    const row = h.rows.get(USER)!;
    h.rows.set(OTHER_USER, { ...row });
    await expect(h.service.verify(OTHER_USER, '123456')).rejects.toThrow();
  });
});
