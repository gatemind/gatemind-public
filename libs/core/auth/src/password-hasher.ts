import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Secret } from '@gatemind/types';

/**
 * Password hashing with Argon2id through the Node.js built-in `crypto.argon2` (ADR 0006, SEC-001).
 * The hash is stored as a PHC string, so the parameters travel with it:
 *   $argon2id$v=19$m=<KiB>,t=<passes>,p=<lanes>$<salt>$<hash>   (base64 without padding)
 * Nothing here logs, throws or returns a password, and no error text contains one.
 */
export interface PasswordHashParams {
  /** Memory cost in KiB. */
  readonly memoryKiB: number;
  readonly passes: number;
  readonly parallelism: number;
}

/**
 * Default cost `[PROPOSED]`: the first option of the OWASP Password Storage Cheat Sheet (19 MiB,
 * 2 passes, 1 lane). ADR 0006 keeps the final value [OPEN] until it is measured under load.
 */
export const DEFAULT_PASSWORD_HASH_PARAMS: PasswordHashParams = Object.freeze({
  memoryKiB: 19_456,
  passes: 2,
  parallelism: 1,
});

const SALT_BYTES = 16;
const HASH_BYTES = 32;
const ARGON2_VERSION = 19;
// Bounds that protect the process from a bad setting or a corrupted stored value.
const MAX_MEMORY_KIB = 1_048_576; // 1 GiB
const MAX_PASSES = 20;
const MAX_PARALLELISM = 16;

const PHC =
  /^\$argon2id\$v=(\d+)\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]{11,})\$([A-Za-z0-9+/]{22,})$/;

interface ParsedHash {
  readonly params: PasswordHashParams;
  readonly salt: Buffer;
  readonly hash: Buffer;
}

export interface PasswordHasher {
  /** A new PHC string with a fresh random salt. */
  hash(password: Secret): Promise<string>;
  /** False for a wrong password and for any stored value that is not a valid Argon2id PHC string. */
  verify(stored: string, password: Secret): Promise<boolean>;
  /** True when the stored hash was made with weaker settings than the configured ones. */
  needsRehash(stored: string): boolean;
}

function validateParams(params: PasswordHashParams): void {
  const { memoryKiB, passes, parallelism } = params;
  const ok =
    Number.isInteger(memoryKiB) &&
    Number.isInteger(passes) &&
    Number.isInteger(parallelism) &&
    parallelism >= 1 &&
    parallelism <= MAX_PARALLELISM &&
    passes >= 1 &&
    passes <= MAX_PASSES &&
    memoryKiB >= 8 * parallelism &&
    memoryKiB <= MAX_MEMORY_KIB;
  if (!ok) throw new TypeError('The password hash parameters are out of range');
}

function derive(
  password: Buffer,
  salt: Buffer,
  params: PasswordHashParams,
  tagLength: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    argon2(
      'argon2id',
      {
        message: password,
        nonce: salt,
        parallelism: params.parallelism,
        tagLength,
        memory: params.memoryKiB,
        passes: params.passes,
      },
      (error, key) => (error === null ? resolve(Buffer.from(key)) : reject(error)),
    );
  });
}

function parse(stored: string): ParsedHash | undefined {
  const match = PHC.exec(stored);
  if (match === null) return undefined;
  const [, version, memory, passes, lanes, salt, hash] = match;
  const params: PasswordHashParams = {
    memoryKiB: Number(memory),
    passes: Number(passes),
    parallelism: Number(lanes),
  };
  try {
    validateParams(params);
  } catch {
    return undefined;
  }
  if (Number(version) !== ARGON2_VERSION) return undefined;
  const saltBytes = Buffer.from(salt ?? '', 'base64');
  const hashBytes = Buffer.from(hash ?? '', 'base64');
  if (saltBytes.length < 8 || hashBytes.length < 16) return undefined;
  return { params, salt: saltBytes, hash: hashBytes };
}

const unpadded = (bytes: Buffer): string => bytes.toString('base64').replace(/=+$/, '');

export function createPasswordHasher(
  params: PasswordHashParams = DEFAULT_PASSWORD_HASH_PARAMS,
): PasswordHasher {
  validateParams(params);

  return {
    async hash(password) {
      const message = Buffer.from(password.reveal(), 'utf8');
      const salt = randomBytes(SALT_BYTES);
      try {
        const hash = await derive(message, salt, params, HASH_BYTES);
        const { memoryKiB, passes, parallelism } = params;
        return (
          `$argon2id$v=${ARGON2_VERSION}$m=${memoryKiB},t=${passes},p=${parallelism}` +
          `$${unpadded(salt)}$${unpadded(hash)}`
        );
      } finally {
        message.fill(0);
      }
    },

    async verify(stored, password) {
      const parsed = parse(stored);
      if (parsed === undefined) return false;
      const message = Buffer.from(password.reveal(), 'utf8');
      try {
        // The tag length comes from the stored value, so a hash made with another length verifies.
        const candidate = await derive(message, parsed.salt, parsed.params, parsed.hash.length);
        return candidate.length === parsed.hash.length && timingSafeEqual(candidate, parsed.hash);
      } finally {
        message.fill(0);
      }
    },

    needsRehash(stored) {
      const parsed = parse(stored);
      if (parsed === undefined) return true;
      return (
        parsed.params.memoryKiB < params.memoryKiB ||
        parsed.params.passes < params.passes ||
        parsed.params.parallelism !== params.parallelism ||
        parsed.hash.length < HASH_BYTES
      );
    },
  };
}
