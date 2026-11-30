import type { AuditSink, Clock, RateLimiterPort } from '@gatemind/ports';
import type { EnvelopeEncryption, KeyedHasher } from '@gatemind/secrets';
import { Secret, asTenantId } from '@gatemind/types';
import * as OTPAuth from 'otpauth';
import { BACKUP_CODE_COUNT, generateBackupCode, normalizeBackupCode } from './backup-codes';

/** Standard authenticator parameters `[PROPOSED]`: SHA-1, 6 digits, 30 seconds. Every app supports them. */
export const TOTP_DIGITS = 6;
export const TOTP_PERIOD_SECONDS = 30;
/** A code is accepted one step before or after the current one, to allow for clock drift. */
export const TOTP_WINDOW_STEPS = 1;
export const TOTP_ISSUER = 'Gatemind';
/** An enrolment that is not confirmed within this time is forgotten. */
export const TOTP_PENDING_TTL_MS = 15 * 60 * 1000;
/** Failed or repeated code checks per user and window, for confirm, disable and new backup codes. */
export const TOTP_RATE_LIMIT = Object.freeze({ perUser: 10, windowMs: 15 * 60 * 1000 });

export interface TotpRecord {
  readonly id: string;
  /** `pending` until the user proves the secret, then `active`. */
  readonly status: string;
  readonly secretEnvelope: string;
  readonly lastUsedStep: number | null;
  readonly createdAt: Date;
}

/** What the TOTP service needs from storage. `TotpStore` in `@gatemind/database` satisfies it. */
export interface TotpStorage {
  findTotp(userId: string): Promise<TotpRecord | undefined>;
  findUserEmail(userId: string): Promise<string | undefined>;
  /** Returns `false` when TOTP is already active for the user. */
  savePending(row: {
    readonly userId: string;
    readonly secretEnvelope: string;
    readonly now: Date;
  }): Promise<boolean>;
  /** Pending to active plus the first backup codes, in one transaction. `false` when nothing was pending. */
  activate(row: {
    readonly userId: string;
    readonly step: number;
    readonly backupCodeHashes: readonly string[];
    readonly now: Date;
  }): Promise<boolean>;
  /** Atomic: of two requests with the same step, exactly one gets `true`. */
  claimStep(userId: string, step: number): Promise<boolean>;
  /** Atomic: a code is spent exactly once. */
  spendBackupCode(userId: string, codeHash: string, now: Date): Promise<boolean>;
  countUnusedBackupCodes(userId: string): Promise<number>;
  replaceBackupCodes(userId: string, codeHashes: readonly string[], now: Date): Promise<boolean>;
  remove(userId: string): Promise<boolean>;
}

/** The part of the envelope service the TOTP service uses. The secret is never returned by it. */
export type TotpVault = Pick<EnvelopeEncryption, 'encrypt' | 'withSecret'>;

/** What sign-in needs to check a second factor. */
export type SecondFactorResult = 'totp' | 'backup_code' | 'invalid';
export interface SecondFactorVerifier {
  /**
   * Checks a TOTP code or a backup code for a user whose TOTP is active. A TOTP code is accepted
   * once (its time step is recorded) and a backup code is spent when it is accepted.
   */
  verify(userId: string, code: string): Promise<SecondFactorResult>;
}

export interface TotpStatus {
  readonly enabled: boolean;
  /** An enrolment that was started and not yet confirmed. */
  readonly pending: boolean;
  readonly backupCodesRemaining: number;
}

type Limited =
  | { readonly status: 'rate_limited'; readonly retryAfterMs: number }
  /** The limit store is down: the action is refused (fail closed, SEC-022). */
  | { readonly status: 'unavailable' };

export type BeginTotpResult =
  | { readonly status: 'pending'; readonly secret: Secret; readonly uri: Secret }
  | { readonly status: 'already_enabled' };

export type ConfirmTotpResult =
  | { readonly status: 'enabled'; readonly backupCodes: readonly Secret[] }
  | { readonly status: 'invalid_code' }
  | { readonly status: 'no_pending' }
  | { readonly status: 'already_enabled' }
  | Limited;

export type DisableTotpResult =
  | { readonly status: 'disabled' }
  | { readonly status: 'invalid_code' }
  | { readonly status: 'not_enabled' }
  | Limited;

export type RegenerateBackupCodesResult =
  | { readonly status: 'regenerated'; readonly backupCodes: readonly Secret[] }
  | { readonly status: 'invalid_code' }
  | { readonly status: 'not_enabled' }
  | Limited;

export interface TotpServiceOptions {
  readonly tenantId: string;
  readonly storage: TotpStorage;
  readonly vault: TotpVault;
  /** Keyed hash for backup codes: only the hash is stored. Purpose `backup-code`. */
  readonly backupCodeHasher: KeyedHasher;
  readonly audit: AuditSink;
  readonly rateLimiter: RateLimiterPort;
  readonly clock: Clock;
}

export interface TotpService extends SecondFactorVerifier {
  /** Starts enrolment. The secret and the otpauth URI are returned once and never again. */
  begin(userId: string): Promise<BeginTotpResult>;
  /** Proves the secret with a code, activates TOTP and returns the backup codes once. */
  confirm(userId: string, code: string): Promise<ConfirmTotpResult>;
  /** Turns TOTP off. Needs a valid TOTP code or an unused backup code. */
  disable(userId: string, code: string): Promise<DisableTotpResult>;
  /** Replaces all backup codes. Needs a valid TOTP code or an unused backup code. */
  regenerateBackupCodes(userId: string, code: string): Promise<RegenerateBackupCodesResult>;
  status(userId: string): Promise<TotpStatus>;
}

const SIX_DIGITS = /^[0-9]{6}$/;

function totpFor(secretBase32: string, label: string): OTPAuth.TOTP {
  return new OTPAuth.TOTP({
    issuer: TOTP_ISSUER,
    label,
    algorithm: 'SHA1',
    digits: TOTP_DIGITS,
    period: TOTP_PERIOD_SECONDS,
    secret: OTPAuth.Secret.fromBase32(secretBase32),
  });
}

/**
 * Optional TOTP second factor with backup codes (FR-3, SEC-081). Facts this service guarantees:
 * - the secret is stored only as an envelope encrypted with the tenant key, bound to the user
 *   (Story 1.5); it is shown once at enrolment and never returned again;
 * - TOTP becomes active only after the user proves the secret with a valid code;
 * - a TOTP code works once (its time step is recorded), and a backup code works once;
 * - only keyed hashes of backup codes are stored; codes and secrets never reach audit entries;
 * - confirm, disable and new backup codes are rate limited per user and refused when the limit
 *   store is down.
 */
export function createTotpService(options: TotpServiceOptions): TotpService {
  const { storage, vault, backupCodeHasher, audit, rateLimiter, clock } = options;
  const tenantId = asTenantId(options.tenantId);
  const now = (): Date => new Date(clock.nowMs());
  const contextFor = (userId: string): string => `totp:${userId}`;
  const hashCode = (userId: string, normalized: string): string =>
    backupCodeHasher.hash(`${userId}:${normalized}`);

  async function consumeLimit(userId: string): Promise<Limited | undefined> {
    const decision = await rateLimiter.consume({
      tenantId,
      bucket: `totp:user:${userId}`,
      limit: TOTP_RATE_LIMIT.perUser,
      windowMs: TOTP_RATE_LIMIT.windowMs,
    });
    if (decision.allowed) return undefined;
    if (decision.reason === 'store_unavailable') return { status: 'unavailable' };
    return { status: 'rate_limited', retryAfterMs: decision.retryAfterMs };
  }

  /** The accepted time step of a six-digit code for this record, or `undefined` if it does not match. */
  async function stepOfCode(
    userId: string,
    record: TotpRecord,
    token: string,
  ): Promise<number | undefined> {
    const timestamp = clock.nowMs();
    const delta = await vault.withSecret(
      tenantId,
      record.secretEnvelope,
      (secret) =>
        totpFor(secret.reveal(), 'verify').validate({
          token,
          timestamp,
          window: TOTP_WINDOW_STEPS,
        }),
      { context: contextFor(userId) },
    );
    if (delta === null) return undefined;
    return Math.floor(timestamp / 1000 / TOTP_PERIOD_SECONDS) + delta;
  }

  async function checkCode(
    userId: string,
    record: TotpRecord,
    rawCode: string,
  ): Promise<SecondFactorResult> {
    if (record.status !== 'active') return 'invalid';
    const compact = rawCode.replace(/\s+/g, '');
    if (SIX_DIGITS.test(compact)) {
      const step = await stepOfCode(userId, record, compact);
      if (step === undefined) return 'invalid';
      return (await storage.claimStep(userId, step)) ? 'totp' : 'invalid';
    }
    const normalized = normalizeBackupCode(rawCode);
    if (normalized === undefined) return 'invalid';
    return (await storage.spendBackupCode(userId, hashCode(userId, normalized), now()))
      ? 'backup_code'
      : 'invalid';
  }

  async function newBackupCodes(userId: string): Promise<{
    readonly plain: Secret[];
    readonly hashes: string[];
  }> {
    const plain: Secret[] = [];
    const hashes: string[] = [];
    const seen = new Set<string>();
    while (plain.length < BACKUP_CODE_COUNT) {
      const code = generateBackupCode();
      const normalized = normalizeBackupCode(code)!;
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      plain.push(new Secret(code));
      hashes.push(hashCode(userId, normalized));
    }
    return { plain, hashes };
  }

  return {
    async begin(userId) {
      const existing = await storage.findTotp(userId);
      if (existing?.status === 'active') return { status: 'already_enabled' };

      const secret = new OTPAuth.Secret({ size: 20 });
      const base32 = secret.base32;
      const envelope = await vault.encrypt(tenantId, new Secret(base32), {
        context: contextFor(userId),
      });
      const saved = await storage.savePending({ userId, secretEnvelope: envelope, now: now() });
      if (!saved) return { status: 'already_enabled' };

      const label = (await storage.findUserEmail(userId)) ?? userId;
      return {
        status: 'pending',
        secret: new Secret(base32),
        uri: new Secret(totpFor(base32, label).toString()),
      };
    },

    async confirm(userId, code) {
      const limited = await consumeLimit(userId);
      if (limited !== undefined) return limited;

      const record = await storage.findTotp(userId);
      if (record === undefined) return { status: 'no_pending' };
      if (record.status === 'active') return { status: 'already_enabled' };
      if (now().getTime() - record.createdAt.getTime() > TOTP_PENDING_TTL_MS) {
        return { status: 'no_pending' };
      }
      const compact = code.replace(/\s+/g, '');
      if (!SIX_DIGITS.test(compact)) return { status: 'invalid_code' };
      const step = await stepOfCode(userId, record, compact);
      if (step === undefined) return { status: 'invalid_code' };

      const { plain, hashes } = await newBackupCodes(userId);
      const activated = await storage.activate({
        userId,
        step,
        backupCodeHashes: hashes,
        now: now(),
      });
      if (!activated) return { status: 'no_pending' };
      await audit.record({
        tenantId,
        actor: `user:${userId}`,
        action: 'auth.totp.enabled',
        target: `user:${userId}`,
      });
      return { status: 'enabled', backupCodes: plain };
    },

    async disable(userId, code) {
      const limited = await consumeLimit(userId);
      if (limited !== undefined) return limited;

      const record = await storage.findTotp(userId);
      if (record === undefined || record.status !== 'active') return { status: 'not_enabled' };
      if ((await checkCode(userId, record, code)) === 'invalid') return { status: 'invalid_code' };

      if (!(await storage.remove(userId))) return { status: 'not_enabled' };
      await audit.record({
        tenantId,
        actor: `user:${userId}`,
        action: 'auth.totp.disabled',
        target: `user:${userId}`,
      });
      return { status: 'disabled' };
    },

    async regenerateBackupCodes(userId, code) {
      const limited = await consumeLimit(userId);
      if (limited !== undefined) return limited;

      const record = await storage.findTotp(userId);
      if (record === undefined || record.status !== 'active') return { status: 'not_enabled' };
      if ((await checkCode(userId, record, code)) === 'invalid') return { status: 'invalid_code' };

      const { plain, hashes } = await newBackupCodes(userId);
      if (!(await storage.replaceBackupCodes(userId, hashes, now()))) {
        return { status: 'not_enabled' };
      }
      await audit.record({
        tenantId,
        actor: `user:${userId}`,
        action: 'auth.backup_codes.regenerated',
        target: `user:${userId}`,
      });
      return { status: 'regenerated', backupCodes: plain };
    },

    async status(userId) {
      const record = await storage.findTotp(userId);
      const enabled = record?.status === 'active';
      return {
        enabled,
        pending:
          record?.status === 'pending' &&
          now().getTime() - record.createdAt.getTime() <= TOTP_PENDING_TTL_MS,
        backupCodesRemaining: enabled ? await storage.countUnusedBackupCodes(userId) : 0,
      };
    },

    async verify(userId, code) {
      const record = await storage.findTotp(userId);
      if (record === undefined) return 'invalid';
      return checkCode(userId, record, code);
    },
  };
}
