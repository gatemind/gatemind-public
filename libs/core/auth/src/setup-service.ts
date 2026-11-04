import { randomBytes, randomUUID } from 'node:crypto';
import type { AuditSink, Clock, RateLimiterPort } from '@gatemind/ports';
import type { KeyedHasher } from '@gatemind/secrets';
import { Secret, asTenantId } from '@gatemind/types';
import type { PasswordHasher } from './password-hasher';

/**
 * What the setup service needs from storage. `FirstAdminStore` in `@gatemind/database` satisfies
 * it; a test can use an in-memory fake. It is narrow on purpose: the service never builds SQL.
 */
export interface FirstAdminStorage {
  isSetupRequired(): Promise<boolean>;
  replaceSetupToken(token: {
    readonly id: string;
    readonly tokenHash: string;
    readonly expiresAt: Date;
  }): Promise<void>;
  hasUsableToken(tokenHash: string, now: Date): Promise<boolean>;
  completeFirstAdmin(input: {
    readonly tokenHash: string;
    readonly now: Date;
    readonly user: { readonly id: string; readonly email: string; readonly role: string };
    readonly credential: { readonly id: string; readonly type: string; readonly secret: string };
  }): Promise<'created' | 'invalid_token' | 'already_set_up'>;
}

/** Setup token lifetime `[PROPOSED]`: 24 hours from the start that issued it. */
export const DEFAULT_SETUP_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
/** Attempts per window `[PROPOSED]`: 10 per source and 50 for the whole instance, per 15 minutes. */
export const SETUP_RATE_LIMIT = Object.freeze({
  perSource: 10,
  global: 50,
  windowMs: 15 * 60 * 1000,
});

export const SETUP_TOKEN_PREFIX = 'gms_';
const GENERATED_TOKEN_BYTES = 32; // 256 bits from the CSPRNG
export const MIN_SUPPLIED_TOKEN_LENGTH = 32;
export const MAX_SUPPLIED_TOKEN_LENGTH = 256;
const SUPPLIED_TOKEN_PATTERN = /^[A-Za-z0-9._~+/=-]+$/;
const MIN_DISTINCT_TOKEN_CHARACTERS = 10;

export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 128;
const MAX_EMAIL_LENGTH = 254;
// Deliberately simple: one "@", something on both sides, no whitespace. A full RFC check rejects
// real addresses and proves nothing; delivery is the only real test, and v1 sends no e-mail.
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const FIRST_ADMIN_ROLE = 'owner';
export const PASSWORD_CREDENTIAL_TYPE = 'password';
const SYSTEM_ACTOR = 'system:setup';

/** Raised when a supplied setup token is not acceptable. The message never contains the value. */
export class SetupTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SetupTokenError';
  }
}

export type IssuedSetupToken =
  | { readonly status: 'not_required' }
  | {
      readonly status: 'issued';
      readonly source: 'generated';
      /** Show it to the Operator once. It is never stored and cannot be read back. */
      readonly token: Secret;
      readonly expiresAt: Date;
    }
  | {
      readonly status: 'issued';
      readonly source: 'supplied';
      readonly expiresAt: Date;
    };

export interface CompleteFirstAdminInput {
  readonly token: Secret;
  readonly email: string;
  readonly password: Secret;
  /**
   * Who is calling, as a short identifier such as an IP address, used only to rate limit.
   * Never put a secret here.
   */
  readonly source: string;
}

export type InvalidField = 'email' | 'password';

export type CompleteFirstAdminResult =
  | { readonly status: 'created'; readonly userId: string }
  /** An Admin already exists. Setup stays disabled for good, whatever the token. */
  | { readonly status: 'already_set_up' }
  | { readonly status: 'invalid_token' }
  | { readonly status: 'invalid_input'; readonly fields: readonly InvalidField[] }
  | { readonly status: 'rate_limited'; readonly retryAfterMs: number }
  /** The limit store is down: the control fails closed (SEC-022). */
  | { readonly status: 'unavailable' };

export interface SetupServiceOptions {
  readonly tenantId: string;
  readonly storage: FirstAdminStorage;
  readonly tokenHasher: KeyedHasher;
  readonly passwordHasher: PasswordHasher;
  readonly audit: AuditSink;
  readonly rateLimiter: RateLimiterPort;
  readonly clock: Clock;
  readonly tokenTtlMs?: number;
}

export interface SetupService {
  /** True while no user exists. The dashboard shows the setup form only then (Story 1.13). */
  isSetupRequired(): Promise<boolean>;
  /**
   * Call once per start. If no administrator exists, stores the keyed hash of a one-time token and
   * invalidates every earlier unused one. Generates the token, or takes `supplied` (read from the
   * secret mechanism) and validates it. Does nothing once an administrator exists.
   */
  issueToken(options?: { readonly supplied?: Secret }): Promise<IssuedSetupToken>;
  /** Creates the first Owner (FR-2, SEC-080). The token works once; afterwards setup is disabled. */
  completeFirstAdmin(input: CompleteFirstAdminInput): Promise<CompleteFirstAdminResult>;
}

/** Normalizes an e-mail address for storage and lookup, or `undefined` if it is not acceptable. */
export function normalizeEmail(raw: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const email = raw.trim().toLowerCase();
  if (email.length === 0 || email.length > MAX_EMAIL_LENGTH) return undefined;
  return EMAIL_PATTERN.test(email) ? email : undefined;
}

/** Password rule `[PROPOSED]`: 12 to 128 characters, no other composition rule (NIST 800-63B). */
export function isAcceptablePassword(password: string): boolean {
  if (typeof password !== 'string') return false;
  const length = [...password].length;
  return length >= MIN_PASSWORD_LENGTH && length <= MAX_PASSWORD_LENGTH;
}

function validateSuppliedToken(value: string): void {
  if (
    value.length < MIN_SUPPLIED_TOKEN_LENGTH ||
    value.length > MAX_SUPPLIED_TOKEN_LENGTH ||
    !SUPPLIED_TOKEN_PATTERN.test(value) ||
    new Set(value).size < MIN_DISTINCT_TOKEN_CHARACTERS
  ) {
    throw new SetupTokenError(
      `The supplied setup token must be ${MIN_SUPPLIED_TOKEN_LENGTH} to ` +
        `${MAX_SUPPLIED_TOKEN_LENGTH} characters of letters, digits and . _ ~ + / = - ` +
        '(generate one with: openssl rand -base64 32)',
    );
  }
}

/**
 * First-admin setup (FR-2, SEC-080). Facts this class guarantees:
 * - the setup token and the password never reach a log, an error or an audit entry;
 * - only a keyed hash of the token is stored;
 * - the token works exactly once, and nothing works once a user exists;
 * - attempts are rate limited, and refused when the limit store is down.
 */
export function createSetupService(options: SetupServiceOptions): SetupService {
  const { storage, tokenHasher, passwordHasher, audit, rateLimiter, clock } = options;
  const tenantId = asTenantId(options.tenantId);
  const ttlMs = options.tokenTtlMs ?? DEFAULT_SETUP_TOKEN_TTL_MS;
  if (!Number.isInteger(ttlMs) || ttlMs < 1000) {
    throw new TypeError('The setup token lifetime must be a whole number of milliseconds >= 1000');
  }
  const now = (): Date => new Date(clock.nowMs());

  async function rateLimit(source: string): Promise<CompleteFirstAdminResult | undefined> {
    const checks = [
      { bucket: `setup:src:${source}`, limit: SETUP_RATE_LIMIT.perSource },
      { bucket: 'setup:all', limit: SETUP_RATE_LIMIT.global },
    ];
    for (const check of checks) {
      const decision = await rateLimiter.consume({
        tenantId,
        bucket: check.bucket,
        limit: check.limit,
        windowMs: SETUP_RATE_LIMIT.windowMs,
      });
      if (decision.allowed) continue;
      if (decision.reason === 'store_unavailable') return { status: 'unavailable' };
      return { status: 'rate_limited', retryAfterMs: decision.retryAfterMs };
    }
    return undefined;
  }

  return {
    isSetupRequired: () => storage.isSetupRequired(),

    async issueToken(issueOptions = {}) {
      if (!(await storage.isSetupRequired())) return { status: 'not_required' };

      const supplied = issueOptions.supplied;
      let value: string;
      let generated: Secret | undefined;
      if (supplied === undefined) {
        value = `${SETUP_TOKEN_PREFIX}${randomBytes(GENERATED_TOKEN_BYTES).toString('base64url')}`;
        generated = new Secret(value);
      } else {
        value = supplied.reveal();
        validateSuppliedToken(value);
      }

      const id = randomUUID();
      const expiresAt = new Date(clock.nowMs() + ttlMs);
      await storage.replaceSetupToken({ id, tokenHash: tokenHasher.hash(value), expiresAt });
      await audit.record({
        tenantId,
        actor: SYSTEM_ACTOR,
        action: 'setup.token.issued',
        target: `setup-token:${id}`,
      });

      return generated === undefined
        ? { status: 'issued', source: 'supplied', expiresAt }
        : { status: 'issued', source: 'generated', token: generated, expiresAt };
    },

    async completeFirstAdmin(input) {
      const limited = await rateLimit(input.source);
      if (limited !== undefined) return limited;

      // Once an administrator exists, setup is closed whatever the token (FR-2).
      if (!(await storage.isSetupRequired())) return { status: 'already_set_up' };

      const email = normalizeEmail(input.email);
      const password = input.password.reveal();
      const fields: InvalidField[] = [];
      if (email === undefined) fields.push('email');
      if (!isAcceptablePassword(password)) fields.push('password');
      if (email === undefined || fields.length > 0) return { status: 'invalid_input', fields };

      // Check the token before the expensive password hash, so a wrong token cannot be used to
      // make the server spend memory and CPU.
      const tokenHash = tokenHasher.hash(input.token.reveal());
      if (!(await storage.hasUsableToken(tokenHash, now()))) return { status: 'invalid_token' };

      const userId = randomUUID();
      const stored = await passwordHasher.hash(input.password);
      const result = await storage.completeFirstAdmin({
        tokenHash,
        now: now(),
        user: { id: userId, email, role: FIRST_ADMIN_ROLE },
        credential: { id: randomUUID(), type: PASSWORD_CREDENTIAL_TYPE, secret: stored },
      });
      if (result !== 'created') return { status: result };

      await audit.record({
        tenantId,
        actor: SYSTEM_ACTOR,
        action: 'setup.admin.created',
        target: `user:${userId}`,
      });
      return { status: 'created', userId };
    },
  };
}
