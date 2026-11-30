import {
  type TenantContext,
  type TenantDb,
  TenantRepository,
  createTenantContext,
} from '@gatemind/tenancy';
import { and, eq, isNull } from 'drizzle-orm';
import { sessions } from '../schema/sessions';
import { userCredentials } from '../schema/user-credentials';
import { users } from '../schema/users';

export class SessionRepository extends TenantRepository<typeof sessions> {
  constructor(db: TenantDb, tenant: TenantContext) {
    super(db, sessions, tenant);
  }

  /** The session with this token hash, or nothing. Revoked sessions are returned too. */
  async findByTokenHash(tokenHash: string) {
    const rows = await this.db
      .select()
      .from(sessions)
      .where(this.scope(eq(sessions.tokenHash, tokenHash)))
      .limit(1);
    return rows[0];
  }

  /** Marks a live session revoked. Returns `true` only when this call revoked it. */
  async revoke(id: string, now: Date): Promise<boolean> {
    const [header] = await this.db
      .update(sessions)
      .set({ revokedAt: now })
      .where(this.scope(and(eq(sessions.id, id), isNull(sessions.revokedAt)) as never));
    return header.affectedRows === 1;
  }
}

export class CredentialRepository extends TenantRepository<typeof userCredentials> {
  constructor(db: TenantDb, tenant: TenantContext) {
    super(db, userCredentials, tenant);
  }
}

export class SignInUserRepository extends TenantRepository<typeof users> {
  constructor(db: TenantDb, tenant: TenantContext) {
    super(db, users, tenant);
  }

  /** The user with this (lower-case) e-mail address, with the stored password hash if any. */
  async findPasswordAccount(email: string) {
    const rows = await this.db
      .select({
        userId: users.id,
        role: users.role,
        passwordHash: userCredentials.secret,
        credentialId: userCredentials.id,
        failedSignIns: userCredentials.failedSignIns,
        lockedUntil: userCredentials.lockedUntil,
      })
      .from(users)
      .leftJoin(
        userCredentials,
        and(
          eq(userCredentials.tenantId, users.tenantId),
          eq(userCredentials.userId, users.id),
          eq(userCredentials.type, 'password'),
        ),
      )
      .where(this.scope(eq(users.email, email)))
      .limit(1);
    const row = rows[0];
    if (row === undefined) return undefined;
    return {
      userId: row.userId,
      role: row.role,
      passwordHash: row.passwordHash ?? null,
      credentialId: row.credentialId ?? null,
      failedSignIns: row.failedSignIns ?? 0,
      lockedUntil: row.lockedUntil ?? null,
    };
  }
}

export interface NewSessionRow {
  readonly id: string;
  readonly userId: string;
  readonly tokenHash: string;
  readonly now: Date;
  readonly idleExpiresAt: Date;
  readonly absoluteExpiresAt: Date;
}

/**
 * Storage for password sign-in and sessions of one tenant (Story 1.10). Every statement goes
 * through a tenant-scoped repository (ARC-020). It never sees a password or a session token.
 */
export class SignInStore {
  private readonly tenant: TenantContext;

  constructor(
    private readonly db: TenantDb,
    tenantId: string,
  ) {
    this.tenant = createTenantContext(tenantId);
  }

  findPasswordAccount(email: string) {
    return new SignInUserRepository(this.db, this.tenant).findPasswordAccount(email);
  }

  async recordFailedSignIn(
    credentialId: string,
    failedSignIns: number,
    lockedUntil: Date | null,
  ): Promise<void> {
    await new CredentialRepository(this.db, this.tenant).update(credentialId, {
      failedSignIns,
      lockedUntil,
    });
  }

  async resetFailedSignIns(credentialId: string): Promise<void> {
    await new CredentialRepository(this.db, this.tenant).update(credentialId, {
      failedSignIns: 0,
      lockedUntil: null,
    });
  }

  async findAccountById(userId: string): Promise<{ readonly role: string } | undefined> {
    const row = await new SignInUserRepository(this.db, this.tenant).findById(userId);
    return row === undefined ? undefined : { role: row.role };
  }

  async createSession(row: NewSessionRow): Promise<void> {
    await new SessionRepository(this.db, this.tenant).insert({
      id: row.id,
      userId: row.userId,
      tokenHash: row.tokenHash,
      createdAt: row.now,
      lastSeenAt: row.now,
      idleExpiresAt: row.idleExpiresAt,
      absoluteExpiresAt: row.absoluteExpiresAt,
      revokedAt: null,
    });
  }

  findSessionByTokenHash(tokenHash: string) {
    return new SessionRepository(this.db, this.tenant).findByTokenHash(tokenHash);
  }

  async touchSession(id: string, now: Date, idleExpiresAt: Date): Promise<void> {
    await new SessionRepository(this.db, this.tenant).update(id, {
      lastSeenAt: now,
      idleExpiresAt,
    });
  }

  revokeSession(id: string, now: Date): Promise<boolean> {
    return new SessionRepository(this.db, this.tenant).revoke(id, now);
  }
}
