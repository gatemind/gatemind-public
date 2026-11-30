import { createHash, randomUUID } from 'node:crypto';
import { DEV_DATABASES, openConnection, readDevDatabaseConfig } from '@gatemind/tenancy-testing';
import type { Connection, RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Database, createDatabase } from '../connection';
import { runCoreMigrations } from '../migrate';
import { DEFAULT_ORGANIZATION_ID, ensureDefaultHierarchy } from '../hierarchy/default-hierarchy';
import { FirstAdminStore } from './first-admin-store';

/**
 * Story 1.9 against the real database (FR-2, SEC-080): the first Admin is created exactly once,
 * the one-time token is consumed in the same transaction, and concurrent attempts cannot create
 * two Owners.
 */
const config = readDevDatabaseConfig();
const database = DEV_DATABASES.test;
let migrator: Connection;
let app: Database;

const sha = (value: string): string => createHash('sha256').update(value).digest('hex');
const future = (): Date => new Date(Date.now() + 60 * 60 * 1000);

async function wipeIdentity(): Promise<void> {
  // Child tables first: credentials reference users.
  for (const table of [
    'user_backup_codes',
    'user_totp',
    'user_credentials',
    'users',
    'setup_tokens',
  ]) {
    await migrator.query(`DELETE FROM ${table}`);
  }
}

function newStore(): FirstAdminStore {
  return new FirstAdminStore(app.db, DEFAULT_ORGANIZATION_ID);
}

function completion(tokenHash: string) {
  const userId = randomUUID();
  return {
    tokenHash,
    now: new Date(),
    user: { id: userId, email: `${userId}@example.com`, role: 'owner' },
    credential: {
      id: randomUUID(),
      type: 'password',
      secret: '$argon2id$v=19$m=64,t=1,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNo',
    },
  };
}

beforeAll(async () => {
  migrator = await openConnection(config.migratorUrl(database));
  await runCoreMigrations({ url: config.migratorUrl(database) });
  app = createDatabase({ url: config.appUrl(database), connectionLimit: 8 });
  await ensureDefaultHierarchy(app.db);
});

afterAll(async () => {
  await wipeIdentity();
  await app?.close();
  await migrator?.end();
});

describe('FirstAdminStore on MySQL (FR-2, SEC-080)', () => {
  beforeEach(wipeIdentity);

  it('reports setup as required until a user exists', async () => {
    expect(await newStore().isSetupRequired()).toBe(true);
  });

  it('creates the first Owner and consumes the token', async () => {
    const store = newStore();
    const tokenHash = sha('token-one');
    await store.replaceSetupToken({ id: randomUUID(), tokenHash, expiresAt: future() });

    const input = completion(tokenHash);
    expect(await store.completeFirstAdmin(input)).toBe('created');
    expect(await store.isSetupRequired()).toBe(false);
    expect(await store.hasUsableToken(tokenHash, new Date())).toBe(false);
  });

  it('refuses a token that has already been used', async () => {
    const store = newStore();
    const tokenHash = sha('token-two');
    await store.replaceSetupToken({ id: randomUUID(), tokenHash, expiresAt: future() });
    expect(await store.completeFirstAdmin(completion(tokenHash))).toBe('created');

    // A new token is issued by someone else after setup: setup stays closed (FR-2).
    const other = sha('token-three');
    await store.replaceSetupToken({ id: randomUUID(), tokenHash: other, expiresAt: future() });
    expect(await store.completeFirstAdmin(completion(other))).toBe('already_set_up');
  });

  it('refuses an unknown token and writes nothing', async () => {
    const store = newStore();
    await store.replaceSetupToken({
      id: randomUUID(),
      tokenHash: sha('real'),
      expiresAt: future(),
    });
    expect(await store.completeFirstAdmin(completion(sha('forged')))).toBe('invalid_token');
    expect(await store.isSetupRequired()).toBe(true);
  });

  it('refuses an expired token', async () => {
    const store = newStore();
    const tokenHash = sha('expired');
    await store.replaceSetupToken({
      id: randomUUID(),
      tokenHash,
      expiresAt: new Date(Date.now() - 1000),
    });
    expect(await store.completeFirstAdmin(completion(tokenHash))).toBe('invalid_token');
  });

  it('replacing the token removes every earlier unused token', async () => {
    const store = newStore();
    const first = sha('first');
    const second = sha('second');
    await store.replaceSetupToken({ id: randomUUID(), tokenHash: first, expiresAt: future() });
    await store.replaceSetupToken({ id: randomUUID(), tokenHash: second, expiresAt: future() });
    expect(await store.hasUsableToken(first, new Date())).toBe(false);
    expect(await store.hasUsableToken(second, new Date())).toBe(true);
  });

  it('lets exactly one of several concurrent attempts create the Owner', async () => {
    const store = newStore();
    const tokenHash = sha('race');
    await store.replaceSetupToken({ id: randomUUID(), tokenHash, expiresAt: future() });

    const results = await Promise.all(
      Array.from({ length: 8 }, () => store.completeFirstAdmin(completion(tokenHash))),
    );
    expect(results.filter((r) => r === 'created')).toHaveLength(1);

    const [rows] = await migrator.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM users');
    expect(Number(rows[0]?.['n'])).toBe(1);
  });

  it('stores only what the store is given: no plaintext token column exists', async () => {
    const [rows] = await migrator.query<RowDataPacket[]>(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'setup_tokens'`,
    );
    const columns = rows.map((r) => String(r['COLUMN_NAME']));
    expect(columns).toContain('token_hash');
    expect(columns).not.toContain('token');
  });
});
