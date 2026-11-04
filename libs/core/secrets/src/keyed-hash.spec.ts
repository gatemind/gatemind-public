import { randomBytes } from 'node:crypto';
import type { SecretStore } from '@gatemind/ports';
import { Secret } from '@gatemind/types';
import { describe, expect, it } from 'vitest';
import { EncryptionError } from './errors';
import { createKeyedHasher } from './keyed-hash';

const storeWith = (values: Record<string, string>): SecretStore => ({
  async get(name) {
    const value = values[name];
    return value === undefined ? undefined : new Secret(value);
  },
});
const newKey = (): string => randomBytes(32).toString('base64');

describe('createKeyedHasher (SEC-013 pattern)', () => {
  it('is deterministic and gives 64 lower-case hex characters', async () => {
    const hasher = await createKeyedHasher(storeWith({ MASTER_KEY: newKey() }), 'setup-token');
    const a = hasher.hash('a-token');
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(hasher.hash('a-token')).toBe(a);
    expect(hasher.hash('another-token')).not.toBe(a);
  });

  it('does not contain the input', async () => {
    const hasher = await createKeyedHasher(storeWith({ MASTER_KEY: newKey() }), 'setup-token');
    expect(hasher.hash('plainly-visible-token')).not.toContain('plainly-visible-token');
  });

  it('depends on the master key', async () => {
    const one = await createKeyedHasher(storeWith({ MASTER_KEY: newKey() }), 'setup-token');
    const two = await createKeyedHasher(storeWith({ MASTER_KEY: newKey() }), 'setup-token');
    expect(one.hash('same')).not.toBe(two.hash('same'));
  });

  it('depends on the purpose, so one purpose cannot stand in for another', async () => {
    const store = storeWith({ MASTER_KEY: newKey() });
    const setup = await createKeyedHasher(store, 'setup-token');
    const session = await createKeyedHasher(store, 'session-token');
    expect(setup.hash('same')).not.toBe(session.hash('same'));
  });

  it('matches only the right value', async () => {
    const hasher = await createKeyedHasher(storeWith({ MASTER_KEY: newKey() }), 'setup-token');
    const stored = hasher.hash('right');
    expect(hasher.matches('right', stored)).toBe(true);
    expect(hasher.matches('wrong', stored)).toBe(false);
    expect(hasher.matches('right', 'short')).toBe(false);
  });

  it('refuses to start without a master key, and rejects a bad purpose', async () => {
    await expect(createKeyedHasher(storeWith({}), 'setup-token')).rejects.toBeInstanceOf(
      EncryptionError,
    );
    await expect(
      createKeyedHasher(storeWith({ MASTER_KEY: newKey() }), 'Bad Purpose'),
    ).rejects.toThrow(TypeError);
  });
});
