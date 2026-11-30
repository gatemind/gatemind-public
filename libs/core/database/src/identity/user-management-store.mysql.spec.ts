import { randomUUID } from 'node:crypto';
import { DEV_DATABASES, openConnection, readDevDatabaseConfig } from '@gatemind/tenancy-testing';
import type { Connection, RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Database, createDatabase } from '../connection';
import { DEFAULT_ORGANIZATION_ID, ensureDefaultHierarchy } from '../hierarchy/default-hierarchy';
import { runCoreMigrations } from '../migrate';
import { type RoleGuard, UserManagementStore } from './user-management-store';

/**
 * Story 1.11 against the real database (AC4): the last Owner cannot be removed or demoted, even
 * when two demotions run at the same time. The guard here is the rule from `ownerChangeAllowed`,
 * written out so this package does not depend on `@gatemind/auth`.
 */
const config = readDevDatabaseConfig();
const database = DEV_DATABASES.test;
let migrator: Connection;
let app: Database;

const PASSWORD_HASH = '$argon2id$v=19$m=64,t=1,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNo';

async function wipeIdentity(): Promise<void> {
  // Child tables first: sessions, TOTP and credentials reference users.
  for (const table of ['sessions', 'user_backup_codes', 'user_totp', 'user_credentials', 'users']) {
    await migrator.query(`DELETE FROM ${table}`);
  }
}

function newStore(): UserManagementStore {
  return new UserManagementStore(app.db, DEFAULT_ORGANIZATION_ID);
}

async function seed(id: string, role: 'owner' | 'admin' | 'member'): Promise<void> {
  const created = await newStore().createUserWithCredential({
    id,
    email: `${id}@example.com`,
    role,
    passwordHash: PASSWORD_HASH,
  });
  expect(created).toBe(true);
}

function guardFor(nextRole: 'owner' | 'admin' | 'member' | 'removed'): RoleGuard {
  return ({ currentRole, ownerCount }) => {
    if (currentRole !== 'owner') return 'ok';
    if (nextRole === 'owner') return 'ok';
    return ownerCount > 1 ? 'ok' : 'last_owner';
  };
}

async function ownerIds(): Promise<string[]> {
  const [rows] = await migrator.query<RowDataPacket[]>(
    `SELECT id FROM users WHERE tenant_id = ? AND role = 'owner' ORDER BY id`,
    [DEFAULT_ORGANIZATION_ID],
  );
  return rows.map((row) => String(row.id));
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

describe('UserManagementStore on MySQL (Story 1.11, AC4)', () => {
  beforeEach(wipeIdentity);

  it('creates a user with its credential and refuses a duplicate e-mail', async () => {
    const id = randomUUID();
    await seed(id, 'member');
    const duplicate = await newStore().createUserWithCredential({
      id: randomUUID(),
      email: `${id}@example.com`,
      role: 'member',
      passwordHash: PASSWORD_HASH,
    });
    expect(duplicate).toBe(false);
  });

  it('refuses to demote the only Owner and leaves the row unchanged', async () => {
    const owner = randomUUID();
    await seed(owner, 'owner');

    const outcome = await newStore().applyRoleChange(owner, 'member', guardFor('member'));

    expect(outcome).toEqual({ status: 'last_owner' });
    expect(await ownerIds()).toEqual([owner]);
  });

  it('lets exactly one of two concurrent demotions through', async () => {
    const first = randomUUID();
    const second = randomUUID();
    await seed(first, 'owner');
    await seed(second, 'owner');

    const [a, b] = await Promise.all([
      newStore().applyRoleChange(first, 'member', guardFor('member')),
      newStore().applyRoleChange(second, 'member', guardFor('member')),
    ]);

    expect([a.status, b.status].sort()).toEqual(['changed', 'last_owner']);
    expect(await ownerIds()).toHaveLength(1);
  });

  it('removes a user together with the sessions and credentials that belong to them', async () => {
    const owner = randomUUID();
    const member = randomUUID();
    await seed(owner, 'owner');
    await seed(member, 'member');

    const outcome = await newStore().applyRoleChange(member, 'removed', guardFor('removed'));

    expect(outcome).toEqual({ status: 'changed', fromRole: 'member' });
    const [rows] = await migrator.query<RowDataPacket[]>(
      'SELECT COUNT(*) AS n FROM user_credentials WHERE user_id = ?',
      [member],
    );
    expect(Number(rows[0]?.n)).toBe(0);
  });

  it('reports not_found for an unknown user id', async () => {
    const outcome = await newStore().applyRoleChange(randomUUID(), 'admin', guardFor('admin'));
    expect(outcome).toEqual({ status: 'not_found' });
  });
});
