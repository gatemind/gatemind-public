import { randomUUID } from 'node:crypto';
import { DEV_DATABASES, openConnection, readDevDatabaseConfig } from '@gatemind/tenancy-testing';
import type { Connection, RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Database, createDatabase } from '../connection';
import { DEFAULT_ORGANIZATION_ID, ensureDefaultHierarchy } from '../hierarchy/default-hierarchy';
import { runCoreMigrations } from '../migrate';
import { SignInStore } from './sign-in-store';
import { TotpStore } from './totp-store';
import { UserManagementStore } from './user-management-store';

/**
 * Story 1.12 against the real database (AC1 to AC3): the secret is stored only as the envelope the
 * caller gives, a TOTP step and a backup code are each accepted exactly once even for concurrent
 * requests, and sessions are listed and revoked only for their own user.
 */
const config = readDevDatabaseConfig();
const database = DEV_DATABASES.test;
const OTHER_TENANT = 'totp-other-tenant';
let migrator: Connection;
let app: Database;

const PASSWORD_HASH = '$argon2id$v=19$m=64,t=1,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNo';
const ENVELOPE = 'gme1.1.bm9uY2U.Y2lwaGVydGV4dA';
const NOW = new Date('2026-11-04T10:00:00Z');

async function wipe(): Promise<void> {
  // Child tables first: sessions, TOTP and credentials reference users.
  for (const table of ['sessions', 'user_backup_codes', 'user_totp', 'user_credentials', 'users']) {
    await migrator.query(`DELETE FROM ${table}`);
  }
}

const totpStore = (tenantId = DEFAULT_ORGANIZATION_ID): TotpStore =>
  new TotpStore(app.db, tenantId);
const signInStore = (): SignInStore => new SignInStore(app.db, DEFAULT_ORGANIZATION_ID);

async function seedUser(email = `${randomUUID()}@example.com`): Promise<string> {
  const id = randomUUID();
  const created = await new UserManagementStore(
    app.db,
    DEFAULT_ORGANIZATION_ID,
  ).createUserWithCredential({ id, email, role: 'member', passwordHash: PASSWORD_HASH });
  expect(created).toBe(true);
  return id;
}

/** A user with TOTP started and confirmed at step 100 and `hashes` as backup codes. */
async function activeUser(hashes: string[] = ['h1', 'h2', 'h3']): Promise<string> {
  const userId = await seedUser();
  expect(await totpStore().savePending({ userId, secretEnvelope: ENVELOPE, now: NOW })).toBe(true);
  expect(
    await totpStore().activate({ userId, step: 100, backupCodeHashes: hashes, now: NOW }),
  ).toBe(true);
  return userId;
}

async function rowCount(table: string, userId: string): Promise<number> {
  const [rows] = await migrator.query<RowDataPacket[]>(
    `SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`,
    [userId],
  );
  return Number(rows[0]?.['n']);
}

beforeAll(async () => {
  migrator = await openConnection(config.migratorUrl(database));
  await runCoreMigrations({ url: config.migratorUrl(database) });
  app = createDatabase({ url: config.appUrl(database), connectionLimit: 8 });
  await ensureDefaultHierarchy(app.db);
  await migrator.query('INSERT IGNORE INTO organizations (id, name, region) VALUES (?, ?, ?)', [
    OTHER_TENANT,
    OTHER_TENANT,
    'local',
  ]);
});

afterAll(async () => {
  await wipe();
  await migrator?.query('DELETE FROM organizations WHERE id = ?', [OTHER_TENANT]);
  await app?.close();
  await migrator?.end();
});

describe('TotpStore on MySQL: enrolment (AC1)', () => {
  beforeEach(wipe);

  it('stores the envelope exactly as given, never a plain secret', async () => {
    const userId = await seedUser();
    expect(await totpStore().savePending({ userId, secretEnvelope: ENVELOPE, now: NOW })).toBe(
      true,
    );

    const found = await totpStore().findTotp(userId);
    expect(found).toMatchObject({
      status: 'pending',
      secretEnvelope: ENVELOPE,
      lastUsedStep: null,
    });
    expect(found?.createdAt.getTime()).toBe(NOW.getTime());
    const [columns] = await migrator.query<RowDataPacket[]>(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'user_totp'`,
    );
    expect(columns.map((c) => String(c['COLUMN_NAME']))).not.toContain('secret');
  });

  it('replaces an older pending secret with a new one', async () => {
    const userId = await seedUser();
    await totpStore().savePending({ userId, secretEnvelope: 'gme1.first', now: NOW });
    const first = await totpStore().findTotp(userId);
    expect(await totpStore().savePending({ userId, secretEnvelope: 'gme1.second', now: NOW })).toBe(
      true,
    );
    const second = await totpStore().findTotp(userId);
    expect(second?.secretEnvelope).toBe('gme1.second');
    expect(second?.id).not.toBe(first?.id);
    expect(await rowCount('user_totp', userId)).toBe(1);
  });

  it('activates a pending secret together with its backup codes, once', async () => {
    const userId = await seedUser();
    await totpStore().savePending({ userId, secretEnvelope: ENVELOPE, now: NOW });
    expect(
      await totpStore().activate({ userId, step: 55, backupCodeHashes: ['a', 'b'], now: NOW }),
    ).toBe(true);

    expect(await totpStore().findTotp(userId)).toMatchObject({
      status: 'active',
      lastUsedStep: 55,
    });
    expect(await totpStore().countUnusedBackupCodes(userId)).toBe(2);
    expect(
      await totpStore().activate({ userId, step: 56, backupCodeHashes: ['c'], now: NOW }),
    ).toBe(false);
    expect(await totpStore().countUnusedBackupCodes(userId)).toBe(2);
  });

  it('does not activate when nothing is pending', async () => {
    const userId = await seedUser();
    expect(await totpStore().activate({ userId, step: 1, backupCodeHashes: ['a'], now: NOW })).toBe(
      false,
    );
    expect(await rowCount('user_backup_codes', userId)).toBe(0);
  });

  it('refuses to start a new enrolment while TOTP is active', async () => {
    const userId = await activeUser();
    expect(await totpStore().savePending({ userId, secretEnvelope: 'gme1.new', now: NOW })).toBe(
      false,
    );
    expect((await totpStore().findTotp(userId))?.secretEnvelope).toBe(ENVELOPE);
  });

  it('reads the e-mail address used as the authenticator label', async () => {
    const userId = await seedUser('label@example.com');
    expect(await totpStore().findUserEmail(userId)).toBe('label@example.com');
    expect(await totpStore().findUserEmail('nobody')).toBeUndefined();
  });

  it('shows an active factor to sign-in, and a pending one not', async () => {
    const userId = await seedUser('flag@example.com');
    await totpStore().savePending({ userId, secretEnvelope: ENVELOPE, now: NOW });
    expect(await signInStore().findPasswordAccount('flag@example.com')).toMatchObject({
      totpActive: false,
    });
    await totpStore().activate({ userId, step: 1, backupCodeHashes: ['a'], now: NOW });
    expect(await signInStore().findPasswordAccount('flag@example.com')).toMatchObject({
      totpActive: true,
    });
  });
});

describe('TotpStore on MySQL: replay protection (AC2)', () => {
  beforeEach(wipe);

  it('accepts only a step newer than the newest one accepted', async () => {
    const userId = await activeUser();
    expect(await totpStore().claimStep(userId, 100)).toBe(false);
    expect(await totpStore().claimStep(userId, 99)).toBe(false);
    expect(await totpStore().claimStep(userId, 101)).toBe(true);
    expect(await totpStore().claimStep(userId, 101)).toBe(false);
    expect((await totpStore().findTotp(userId))?.lastUsedStep).toBe(101);
  });

  it('lets exactly one of many concurrent requests with the same step through', async () => {
    const userId = await activeUser();
    const results = await Promise.all(
      Array.from({ length: 8 }, () => totpStore().claimStep(userId, 200)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('does not claim a step for a pending or missing factor', async () => {
    const userId = await seedUser();
    expect(await totpStore().claimStep(userId, 5)).toBe(false);
    await totpStore().savePending({ userId, secretEnvelope: ENVELOPE, now: NOW });
    expect(await totpStore().claimStep(userId, 5)).toBe(false);
  });

  it('spends a backup code exactly once, even for concurrent requests', async () => {
    const userId = await activeUser(['x1', 'x2', 'x3']);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => totpStore().spendBackupCode(userId, 'x1', NOW)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await totpStore().spendBackupCode(userId, 'x1', NOW)).toBe(false);
    expect(await totpStore().spendBackupCode(userId, 'unknown', NOW)).toBe(false);
    expect(await totpStore().countUnusedBackupCodes(userId)).toBe(2);
  });

  it('does not spend a backup code of another user', async () => {
    const owner = await activeUser(['same-hash']);
    const other = await activeUser(['other-hash']);
    expect(await totpStore().spendBackupCode(other, 'same-hash', NOW)).toBe(false);
    expect(await totpStore().countUnusedBackupCodes(owner)).toBe(1);
  });

  it('replaces every backup code, including spent ones, for an active factor only', async () => {
    const userId = await activeUser(['o1', 'o2']);
    await totpStore().spendBackupCode(userId, 'o1', NOW);
    expect(await totpStore().replaceBackupCodes(userId, ['n1', 'n2', 'n3'], NOW)).toBe(true);
    expect(await totpStore().countUnusedBackupCodes(userId)).toBe(3);
    expect(await totpStore().spendBackupCode(userId, 'o2', NOW)).toBe(false);
    expect(await totpStore().spendBackupCode(userId, 'n1', NOW)).toBe(true);

    const pending = await seedUser();
    await totpStore().savePending({ userId: pending, secretEnvelope: ENVELOPE, now: NOW });
    expect(await totpStore().replaceBackupCodes(pending, ['p1'], NOW)).toBe(false);
    expect(await rowCount('user_backup_codes', pending)).toBe(0);
  });
});

describe('TotpStore on MySQL: removal and tenant scope', () => {
  beforeEach(wipe);

  it("removes the factor and all backup codes of the user, and nobody else's", async () => {
    const userId = await activeUser(['r1', 'r2']);
    const other = await activeUser(['k1']);
    expect(await totpStore().remove(userId)).toBe(true);
    expect(await totpStore().findTotp(userId)).toBeUndefined();
    expect(await rowCount('user_backup_codes', userId)).toBe(0);
    expect(await totpStore().remove(userId)).toBe(false);
    expect((await totpStore().findTotp(other))?.status).toBe('active');
    expect(await totpStore().countUnusedBackupCodes(other)).toBe(1);
  });

  it('lets the user enrol again after removal', async () => {
    const userId = await activeUser();
    await totpStore().remove(userId);
    expect(await totpStore().savePending({ userId, secretEnvelope: 'gme1.again', now: NOW })).toBe(
      true,
    );
  });

  it('is invisible and unchangeable from another tenant', async () => {
    const userId = await activeUser(['t1']);
    const stranger = totpStore(OTHER_TENANT);
    expect(await stranger.findTotp(userId)).toBeUndefined();
    expect(await stranger.claimStep(userId, 999)).toBe(false);
    expect(await stranger.spendBackupCode(userId, 't1', NOW)).toBe(false);
    expect(await stranger.countUnusedBackupCodes(userId)).toBe(0);
    expect(await stranger.replaceBackupCodes(userId, ['z'], NOW)).toBe(false);
    expect(await stranger.remove(userId)).toBe(false);
    expect((await totpStore().findTotp(userId))?.lastUsedStep).toBe(100);
    expect(await totpStore().countUnusedBackupCodes(userId)).toBe(1);
  });

  it('is removed with the user, so no orphan secret stays behind', async () => {
    const userId = await activeUser();
    const outcome = await new UserManagementStore(app.db, DEFAULT_ORGANIZATION_ID).applyRoleChange(
      userId,
      'removed',
      () => 'ok',
    );
    expect(outcome.status).toBe('changed');
    expect(await rowCount('user_totp', userId)).toBe(0);
    expect(await rowCount('user_backup_codes', userId)).toBe(0);
  });
});

describe('SignInStore on MySQL: own sessions only (AC3)', () => {
  beforeEach(wipe);

  async function session(userId: string, overrides: Partial<{ idle: Date; absolute: Date }> = {}) {
    const id = randomUUID();
    const future = new Date(Date.now() + 60 * 60 * 1000);
    await signInStore().createSession({
      id,
      userId,
      tokenHash: randomUUID().replaceAll('-', ''),
      now: new Date(),
      idleExpiresAt: overrides.idle ?? future,
      absoluteExpiresAt: overrides.absolute ?? future,
    });
    return id;
  }

  it("lists only live sessions of the user: not revoked, not expired, not someone else's", async () => {
    const me = await seedUser();
    const other = await seedUser();
    const live = await session(me);
    const revoked = await session(me);
    const idleExpired = await session(me, { idle: new Date(Date.now() - 1000) });
    const absoluteExpired = await session(me, { absolute: new Date(Date.now() - 1000) });
    const theirs = await session(other);
    await signInStore().revokeSession(revoked, new Date());

    const listed = (await signInStore().listSessions(me, new Date())).map((row) => row.id);
    expect(listed).toEqual([live]);
    expect(listed).not.toContain(revoked);
    expect(listed).not.toContain(idleExpired);
    expect(listed).not.toContain(absoluteExpired);
    expect(listed).not.toContain(theirs);
  });

  it('returns no token hash in a listed session', async () => {
    const me = await seedUser();
    await session(me);
    const [row] = await signInStore().listSessions(me, new Date());
    expect(Object.keys(row!).sort()).toEqual([
      'absoluteExpiresAt',
      'createdAt',
      'id',
      'idleExpiresAt',
      'lastSeenAt',
    ]);
  });

  it('revokes a session of its own user: the next lookup finds it revoked', async () => {
    const me = await seedUser();
    const id = await session(me);
    expect(await signInStore().revokeSessionForUser(id, me, new Date())).toBe(true);
    expect(await signInStore().listSessions(me, new Date())).toEqual([]);
    expect(await signInStore().revokeSessionForUser(id, me, new Date())).toBe(false);
  });

  it('never revokes the session of another user, even with the right session id', async () => {
    const me = await seedUser();
    const other = await seedUser();
    const theirs = await session(other);
    expect(await signInStore().revokeSessionForUser(theirs, me, new Date())).toBe(false);
    expect(await signInStore().listSessions(other, new Date())).toHaveLength(1);
  });
});
