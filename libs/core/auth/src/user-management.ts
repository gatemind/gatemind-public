import { randomBytes, randomUUID } from 'node:crypto';
import type { AuditSink } from '@gatemind/ports';
import { Secret, asTenantId } from '@gatemind/types';
import { ownerChangeAllowed } from './last-owner';
import type { PasswordHasher } from './password-hasher';
import { type Role, USER_MANAGEMENT_ROLES, isRole } from './roles';
import { normalizeEmail } from './setup-service';

/**
 * The rule a role change must pass. The store calls it while holding the locks on the affected
 * rows, so the owner count it sees cannot change before the write (Story 1.11, AC4).
 */
export type RoleChangeGuard = (input: {
  readonly currentRole: Role;
  readonly ownerCount: number;
}) => 'ok' | 'forbidden' | 'last_owner';

export type RoleChangeOutcome =
  | { readonly status: 'changed'; readonly fromRole: Role }
  | { readonly status: 'not_found' }
  | { readonly status: 'forbidden' }
  | { readonly status: 'last_owner' };

/** What the users screen may show about one user. Never a hash, a secret or a token. */
export interface UserSummary {
  readonly id: string;
  readonly email: string;
  readonly role: Role;
  readonly createdAt: Date;
}

/** What user management needs from storage. The implementation must be tenant-scoped. */
export interface UserManagementStorage {
  /** Lists the users of the tenant, oldest first. Read-only. */
  listUsers(): Promise<
    readonly {
      readonly id: string;
      readonly email: string;
      readonly role: string;
      readonly createdAt: Date;
    }[]
  >;
  /** Creates the user and its password credential together. Returns `false` when the e-mail is taken. */
  createUserWithCredential(row: {
    readonly id: string;
    readonly email: string;
    readonly role: Role;
    readonly passwordHash: string;
  }): Promise<boolean>;
  /**
   * Changes a role, or deletes the user when `nextRole` is `'removed'`. The store reads the current
   * role and the owner count under locks, calls `guard`, and writes only when it returns `'ok'`.
   */
  applyRoleChange(
    userId: string,
    nextRole: Role | 'removed',
    guard: RoleChangeGuard,
  ): Promise<RoleChangeOutcome>;
}

export interface UserManagementOptions {
  readonly tenantId: string;
  readonly storage: UserManagementStorage;
  readonly passwordHasher: PasswordHasher;
  readonly audit: AuditSink;
}

export type CreateUserResult =
  | { readonly status: 'created'; readonly userId: string; readonly initialPassword: Secret }
  | { readonly status: 'forbidden' }
  | { readonly status: 'invalid_email' }
  | { readonly status: 'invalid_role' }
  | { readonly status: 'email_taken' };

export type ListUsersResult =
  | { readonly status: 'ok'; readonly users: readonly UserSummary[] }
  | { readonly status: 'forbidden' };

export type ChangeRoleResult =
  | { readonly status: 'changed' }
  | { readonly status: 'forbidden' }
  | { readonly status: 'not_found' }
  | { readonly status: 'invalid_role' }
  | { readonly status: 'last_owner' };

export interface UserManagementService {
  /** Story 1.13, gap G2. Owners and Admins only. A read-only list is not audited. */
  listUsers(input: { actorRole: Role }): Promise<ListUsersResult>;
  createUser(input: {
    actorUserId: string;
    actorRole: Role;
    email: string;
    role: string;
  }): Promise<CreateUserResult>;
  changeRole(input: {
    actorUserId: string;
    actorRole: Role;
    targetUserId: string;
    nextRole: string;
  }): Promise<ChangeRoleResult>;
  removeUser(input: {
    actorUserId: string;
    actorRole: Role;
    targetUserId: string;
  }): Promise<ChangeRoleResult>;
}

/**
 * Creating users and changing roles (Story 1.11). Facts this service guarantees:
 * - only Owners and Admins act (server-side; Members are denied);
 * - a new user gets a random one-time initial password, returned once and never stored in clear
 *   or written to the audit log;
 * - an Admin cannot create, change or remove an Owner, and cannot make anyone an Owner;
 * - the last Owner cannot be removed or demoted, checked under lock in the store;
 * - every change is audited.
 */
export function createUserManagement(options: UserManagementOptions): UserManagementService {
  const { storage, passwordHasher, audit } = options;
  const tenantId = asTenantId(options.tenantId);

  const record = (actor: string, action: string, target: string) =>
    audit.record({ tenantId, actor: `user:${actor}`, action, target });

  async function changeTarget(
    actorUserId: string,
    actorRole: Role,
    targetUserId: string,
    nextRole: Role | 'removed',
  ): Promise<ChangeRoleResult> {
    const outcome = await storage.applyRoleChange(
      targetUserId,
      nextRole,
      ({ currentRole, ownerCount }) => {
        // An Admin may not touch an Owner, and may not make anyone an Owner.
        if (actorRole !== 'owner' && (currentRole === 'owner' || nextRole === 'owner'))
          return 'forbidden';
        return ownerChangeAllowed({ currentRole, nextRole, ownerCount }) ? 'ok' : 'last_owner';
      },
    );
    if (outcome.status !== 'changed') return outcome;
    await record(
      actorUserId,
      nextRole === 'removed' ? 'user.removed' : 'user.role_changed',
      `user:${targetUserId}:from:${outcome.fromRole}:to:${nextRole}`,
    );
    return { status: 'changed' };
  }

  return {
    async listUsers({ actorRole }) {
      if (!USER_MANAGEMENT_ROLES.includes(actorRole)) return { status: 'forbidden' };
      const rows = await storage.listUsers();
      // Copy field by field: whatever else a storage row carries must never reach the caller.
      const users: UserSummary[] = [];
      for (const row of rows) {
        if (!isRole(row.role)) continue;
        users.push({ id: row.id, email: row.email, role: row.role, createdAt: row.createdAt });
      }
      return { status: 'ok', users };
    },

    async createUser({ actorUserId, actorRole, email, role }) {
      if (!USER_MANAGEMENT_ROLES.includes(actorRole)) return { status: 'forbidden' };
      if (!isRole(role)) return { status: 'invalid_role' };
      // An Admin may create Owners only if they are an Owner; the role list above already allows Admins.
      if (role === 'owner' && actorRole !== 'owner') return { status: 'forbidden' };
      const normalized = normalizeEmail(email);
      if (normalized === undefined) return { status: 'invalid_email' };

      const initialPassword = randomBytes(18).toString('base64url');
      const userId = randomUUID();
      const created = await storage.createUserWithCredential({
        id: userId,
        email: normalized,
        role,
        passwordHash: await passwordHasher.hash(new Secret(initialPassword)),
      });
      if (!created) return { status: 'email_taken' };

      await record(actorUserId, 'user.created', `user:${userId}:role:${role}`);
      return { status: 'created', userId, initialPassword: new Secret(initialPassword) };
    },

    async changeRole({ actorUserId, actorRole, targetUserId, nextRole }) {
      if (!USER_MANAGEMENT_ROLES.includes(actorRole)) return { status: 'forbidden' };
      if (!isRole(nextRole)) return { status: 'invalid_role' };
      return changeTarget(actorUserId, actorRole, targetUserId, nextRole);
    },

    async removeUser({ actorUserId, actorRole, targetUserId }) {
      if (!USER_MANAGEMENT_ROLES.includes(actorRole)) return { status: 'forbidden' };
      return changeTarget(actorUserId, actorRole, targetUserId, 'removed');
    },
  };
}
