import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import type { SecretStore } from '@gatemind/ports';
import { KEY_BYTES, wipe } from './aes-gcm';
import { EncryptionError } from './errors';
import { MASTER_KEY_NAME, decodeMasterKey } from './local-key-management';

const HKDF_SALT = Buffer.from('gatemind-keyed-hash-v1', 'utf8');
const PURPOSE_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

/**
 * A keyed hash for secrets that must be looked up or compared but never stored, such as a setup
 * token (SEC-080) or, later, a session token or a gateway key (SEC-013). It is HMAC-SHA-256, so
 * the stored value is useless to someone who only has the database: they also need the master key.
 * The result is lower-case hex, 64 characters.
 */
export interface KeyedHasher {
  /** Deterministic: the same input and purpose always give the same output. */
  hash(value: string): string;
  /** Constant-time comparison of a value with a stored hash. */
  matches(value: string, storedHash: string): boolean;
}

/**
 * Builds a keyed hasher for one `purpose`. The key is derived from the master key with HKDF and
 * the purpose, so a hash made for one purpose never equals a hash made for another, and the master
 * key itself is never used to hash. Rotating the master key changes every hash: use this only for
 * short-lived values that can be issued again (setup tokens), or keep `MASTER_KEY_PREVIOUS` until
 * they are replaced.
 *
 * `purpose` is a fixed identifier chosen by the code (lower case letters, digits, `-`).
 */
export async function createKeyedHasher(
  secretStore: SecretStore,
  purpose: string,
): Promise<KeyedHasher> {
  if (!PURPOSE_PATTERN.test(purpose)) {
    throw new TypeError('A keyed hash purpose is 1 to 64 lower case letters, digits or "-"');
  }
  const master = await secretStore.get(MASTER_KEY_NAME);
  if (master === undefined) {
    throw new EncryptionError('missing_master_key', 'The master key is not configured');
  }
  const material = decodeMasterKey(master, 'The master key');
  let key: Buffer;
  try {
    key = Buffer.from(
      hkdfSync('sha256', material, HKDF_SALT, `gatemind:keyed-hash:v1:${purpose}`, KEY_BYTES),
    );
  } finally {
    wipe(material);
  }

  const hash = (value: string): string =>
    createHmac('sha256', key).update(value, 'utf8').digest('hex');

  return {
    hash,
    matches(value, storedHash) {
      const actual = Buffer.from(hash(value), 'utf8');
      const expected = Buffer.from(storedHash, 'utf8');
      return actual.length === expected.length && timingSafeEqual(actual, expected);
    },
  };
}
