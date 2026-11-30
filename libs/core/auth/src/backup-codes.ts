import { randomBytes } from 'node:crypto';

/** How many backup codes a user gets each time they are generated `[PROPOSED]`. */
export const BACKUP_CODE_COUNT = 10;

/** Crockford base32 without padding: 32 symbols, no `i`, `l`, `o` or `u`, so a code is easy to read aloud. */
const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const CODE_CHARS = 10;
const NORMALIZED = /^[0-9a-hjkmnp-tv-z]{10}$/;

/**
 * A new backup code: 10 random symbols (50 bits), shown as `xxxxx-xxxxx`. Each byte is masked to
 * 5 bits, which maps evenly onto the 32 symbols, so there is no modulo bias.
 */
export function generateBackupCode(): string {
  const bytes = randomBytes(CODE_CHARS);
  let chars = '';
  for (const byte of bytes) chars += ALPHABET[byte & 31];
  return `${chars.slice(0, 5)}-${chars.slice(5)}`;
}

/**
 * The form of a code that is hashed and compared: lower case, without dashes or spaces. Following
 * the Crockford rule, `i` and `l` read as `1` and `o` reads as `0`. Returns `undefined` when the
 * input cannot be a backup code.
 */
export function normalizeBackupCode(input: string): string | undefined {
  if (input.length > 64) return undefined;
  const value = input.toLowerCase().replace(/[\s-]/g, '').replace(/[il]/g, '1').replace(/o/g, '0');
  return NORMALIZED.test(value) ? value : undefined;
}
