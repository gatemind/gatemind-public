import { argon2 } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createPasswordHasher } from './password-hasher';
import { Secret } from '@gatemind/types';

// Small settings keep the unit tests fast. The product default is tested separately below.
const fast = { memoryKiB: 64, passes: 1, parallelism: 1 };
const PASSWORD = 'correct horse battery staple';

describe('createPasswordHasher (Argon2id, ADR 0006)', () => {
  it('stores a PHC string that carries its parameters and never the password', async () => {
    const hasher = createPasswordHasher(fast);
    const stored = await hasher.hash(new Secret(PASSWORD));

    expect(stored).toMatch(/^\$argon2id\$v=19\$m=64,t=1,p=1\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/);
    expect(stored).not.toContain(PASSWORD);
  });

  it('uses a fresh salt, so the same password gives different stored values', async () => {
    const hasher = createPasswordHasher(fast);
    const a = await hasher.hash(new Secret(PASSWORD));
    const b = await hasher.hash(new Secret(PASSWORD));
    expect(a).not.toBe(b);
  });

  it('verifies the right password and rejects a wrong one', async () => {
    const hasher = createPasswordHasher(fast);
    const stored = await hasher.hash(new Secret(PASSWORD));

    expect(await hasher.verify(stored, new Secret(PASSWORD))).toBe(true);
    expect(await hasher.verify(stored, new Secret(`${PASSWORD}!`))).toBe(false);
  });

  it('verifies a hash made with other parameters, because the parameters are stored with it', async () => {
    const weak = createPasswordHasher(fast);
    const strong = createPasswordHasher({ memoryKiB: 128, passes: 2, parallelism: 1 });
    const stored = await weak.hash(new Secret(PASSWORD));

    expect(await strong.verify(stored, new Secret(PASSWORD))).toBe(true);
  });

  it('returns false, not an error, for a stored value that is not an Argon2id PHC string', async () => {
    const hasher = createPasswordHasher(fast);
    expect(await hasher.verify('plain-text-password', new Secret(PASSWORD))).toBe(false);
    expect(
      await hasher.verify(
        '$argon2i$v=19$m=64,t=1,p=1$abcdefghijk$abcdefghijklmnopqrstuv',
        new Secret(PASSWORD),
      ),
    ).toBe(false);
  });

  it('reports needsRehash when the stored settings are weaker than the configured ones', async () => {
    const weak = createPasswordHasher(fast);
    const stored = await weak.hash(new Secret(PASSWORD));

    expect(weak.needsRehash(stored)).toBe(false);
    expect(
      createPasswordHasher({ memoryKiB: 128, passes: 2, parallelism: 1 }).needsRehash(stored),
    ).toBe(true);
    expect(
      createPasswordHasher({ memoryKiB: 64, passes: 1, parallelism: 2 }).needsRehash(stored),
    ).toBe(true);
  });

  it('reports needsRehash for a value it cannot parse', () => {
    expect(createPasswordHasher(fast).needsRehash('not-a-hash')).toBe(true);
  });

  it('rejects out-of-range parameters at construction', () => {
    expect(() => createPasswordHasher({ memoryKiB: 4, passes: 1, parallelism: 1 })).toThrow(
      TypeError,
    );
    expect(() => createPasswordHasher({ memoryKiB: 64, passes: 0, parallelism: 1 })).toThrow(
      TypeError,
    );
  });

  it('the product default follows the OWASP first option (19 MiB, 2 passes, 1 lane)', async () => {
    const hasher = createPasswordHasher();
    const stored = await hasher.hash(new Secret(PASSWORD));
    expect(stored).toContain('$m=19456,t=2,p=1$');
    expect(hasher.needsRehash(stored)).toBe(false);
  });

  it('the built-in Argon2id matches the RFC 9106 known-answer vector (ADR 0006 evidence)', async () => {
    const tag = await new Promise<Buffer>((resolve, reject) =>
      argon2(
        'argon2id',
        {
          message: Buffer.alloc(32, 1),
          nonce: Buffer.alloc(16, 2),
          secret: Buffer.alloc(8, 3),
          associatedData: Buffer.alloc(12, 4),
          memory: 32,
          passes: 3,
          parallelism: 4,
          tagLength: 32,
        },
        (error, key) => (error === null ? resolve(Buffer.from(key)) : reject(error)),
      ),
    );
    expect(tag.toString('hex')).toBe(
      '0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659',
    );
  });
});
