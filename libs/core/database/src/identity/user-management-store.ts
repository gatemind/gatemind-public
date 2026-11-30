import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { TenantDb } from '@gatemind/tenancy';
import { sessions } from '../schema/sessions';
import { userBackupCodes } from '../schema/user-backup-codes';
import { userCredentials } from '../schema/user-credentials';
import { userTotp } from '../schema/user-totp';
import { users } from '../schema/users';

/** The rule types from `@gatemind/auth`, repeated structurally so this package stays independent of it. */
export type StoredRole = 'owner' | 'admin' | 'member';
export type GuardVerdict = 'ok' | 'forbidden' | 'last_owner';
export type RoleGuard = (input: { currentRole: StoredRole; ownerCount: number }) => GuardVerdict;

export type RoleChangeOutcome =
  | { readonly status: 'changed'; readonly fromRole: StoredRole }
  | { readonly status: 'not_found' }
  | { readonly status: 'forbidden' }
  | { readonly status: 'last_owner' };

/** MySQL duplicate-key error, as the driver reports it directly or wrapped by drizzle. */
function isDuplicateKey(error: unknown): boolean {
  const code =
    (error as { code?: string }).code ?? (error as { cause?: { code?: string } }).cause?.code;
  return code === 'ER_DUP_ENTRY';
}

/**
 * Storage for user management of one tenant (Story 1.11). Every statement is scoped to the tenant.
 * Creating a user and changing a role each run in one transaction; a role change locks the
 * affected user row and every Owner row before it reads the owner count, so the last-Owner rule
 * holds under concurrency.
 */
export class UserManagementStore {
  constructor(
    private readonly db: TenantDb,
    private readonly tenantId: string,
  ) {}

  /**
   * Story 1.13, gap G2: the users of this tenant, oldest first. Scoped by `tenant_id` (ARC-022).
   * Selects only id, e-mail, role and creation time; credentials are never read.
   */
  async listUsers(): Promise<
    {
      readonly id: string;
      readonly email: string;
      readonly role: StoredRole;
      readonly createdAt: Date;
    }[]
  > {
    const rows = await this.db
      .select({
        id: users.id,
        email: users.email,
        role: users.role,
        createdAt: users.createdAt,
      })
      .from(users)
      .where(eq(users.tenantId, this.tenantId))
      .orderBy(users.createdAt, users.id);
    return rows.map((row) => ({ ...row, role: row.role as StoredRole }));
  }

  /** Returns `false` when the e-mail address already exists in this tenant. */
  async createUserWithCredential(row: {
    readonly id: string;
    readonly email: string;
    readonly role: StoredRole;
    readonly passwordHash: string;
  }): Promise<boolean> {
    try {
      await this.db.transaction(async (tx) => {
        await tx.insert(users).values({
          tenantId: this.tenantId,
          id: row.id,
          email: row.email,
          role: row.role,
        });
        await tx.insert(userCredentials).values({
          tenantId: this.tenantId,
          id: randomUUID(),
          userId: row.id,
          type: 'password',
          secret: row.passwordHash,
        });
      });
      return true;
    } catch (error) {
      if (isDuplicateKey(error)) return false;
      throw error;
    }
  }

  async applyRoleChange(
    userId: string,
    nextRole: StoredRole | 'removed',
    guard: RoleGuard,
  ): Promise<RoleChangeOutcome> {
    return this.db.transaction(async (tx) => {
      // Lock every Owner first, always in id order, so two transactions cannot deadlock on each
      // other. The owner count they read cannot change until this transaction ends.
      const owners = await tx
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.tenantId, this.tenantId), eq(users.role, 'owner')))
        .orderBy(users.id)
        .for('update');

      const [target] = await tx
        .select({ role: users.role })
        .from(users)
        .where(and(eq(users.tenantId, this.tenantId), eq(users.id, userId)))
        .for('update');
      if (target === undefined) return { status: 'not_found' as const };
      const currentRole = target.role as StoredRole;

      const verdict = guard({ currentRole, ownerCount: owners.length });
      if (verdict === 'forbidden') return { status: 'forbidden' as const };
      if (verdict === 'last_owner') return { status: 'last_owner' as const };

      if (nextRole === 'removed') {
        await tx
          .delete(sessions)
          .where(and(eq(sessions.tenantId, this.tenantId), eq(sessions.userId, userId)));
        await tx
          .delete(userBackupCodes)
          .where(
            and(eq(userBackupCodes.tenantId, this.tenantId), eq(userBackupCodes.userId, userId)),
          );
        await tx
          .delete(userTotp)
          .where(and(eq(userTotp.tenantId, this.tenantId), eq(userTotp.userId, userId)));
        await tx
          .delete(userCredentials)
          .where(
            and(eq(userCredentials.tenantId, this.tenantId), eq(userCredentials.userId, userId)),
          );
        await tx.delete(users).where(and(eq(users.tenantId, this.tenantId), eq(users.id, userId)));
      } else {
        await tx
          .update(users)
          .set({ role: nextRole })
          .where(and(eq(users.tenantId, this.tenantId), eq(users.id, userId)));
      }
      return { status: 'changed' as const, fromRole: currentRole };
    });
  }
}
