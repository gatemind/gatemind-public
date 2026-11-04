import {
  type TenantContext,
  type TenantDb,
  TenantRepository,
  createTenantContext,
} from '@gatemind/tenancy';
import { type SQL, and, eq, gt, isNull } from 'drizzle-orm';
import { isDuplicateKeyError } from '../db-errors';
import { setupTokens } from '../schema/setup-tokens';
import { userCredentials } from '../schema/user-credentials';
import { users } from '../schema/users';

export class UserRepository extends TenantRepository<typeof users> {
  constructor(db: TenantDb, tenant: TenantContext) {
    super(db, users, tenant);
  }

  /** True when the tenant has at least one user. */
  async anyExists(): Promise<boolean> {
    const rows = await this.db.select({ id: users.id }).from(users).where(this.scope()).limit(1);
    return rows.length > 0;
  }
}

export class UserCredentialRepository extends TenantRepository<typeof userCredentials> {
  constructor(db: TenantDb, tenant: TenantContext) {
    super(db, userCredentials, tenant);
  }
}

export class SetupTokenRepository extends TenantRepository<typeof setupTokens> {
  constructor(db: TenantDb, tenant: TenantContext) {
    super(db, setupTokens, tenant);
  }

  /** Is there an unused, unexpired token with this hash? Does not change anything. */
  async hasUsable(tokenHash: string, now: Date): Promise<boolean> {
    const rows = await this.db
      .select({ id: setupTokens.id })
      .from(setupTokens)
      .where(this.scope(usable(tokenHash, now)))
      .limit(1);
    return rows.length > 0;
  }

  /**
   * Marks the token used, only if it is still unused and unexpired. Exactly one of several
   * concurrent callers gets `true`: the others wait for the row lock, then match no row.
   */
  async claim(tokenHash: string, now: Date): Promise<boolean> {
    const [header] = await this.db
      .update(setupTokens)
      .set({ consumedAt: now })
      .where(this.scope(usable(tokenHash, now)));
    return header.affectedRows === 1;
  }

  /** Removes every token that was never used, so only the newest one can ever work. */
  async deleteUnused(): Promise<void> {
    await this.db.delete(setupTokens).where(this.scope(isNull(setupTokens.consumedAt)));
  }
}

function usable(tokenHash: string, now: Date): SQL {
  return and(
    eq(setupTokens.tokenHash, tokenHash),
    isNull(setupTokens.consumedAt),
    gt(setupTokens.expiresAt, now),
  ) as SQL;
}

export interface NewSetupToken {
  readonly id: string;
  /** Keyed hash of the token as hex. The token itself is never stored. */
  readonly tokenHash: string;
  readonly expiresAt: Date;
}

export interface FirstAdminInput {
  readonly tokenHash: string;
  readonly now: Date;
  readonly user: { readonly id: string; readonly email: string; readonly role: string };
  readonly credential: {
    readonly id: string;
    readonly type: string;
    /** For a password: the Argon2id hash as a PHC string. */
    readonly secret: string;
  };
}

export type FirstAdminResult = 'created' | 'invalid_token' | 'already_set_up';

/** Thrown inside the transaction to roll it back with a known reason. */
class Rollback extends Error {
  constructor(readonly result: Exclude<FirstAdminResult, 'created'>) {
    super('rollback');
  }
}

/**
 * Storage for first-admin setup of one tenant (FR-2, SEC-080). Every statement goes through a
 * tenant-scoped repository (ARC-020).
 */
export class FirstAdminStore {
  private readonly tenant: TenantContext;

  constructor(
    private readonly db: TenantDb,
    tenantId: string,
  ) {
    this.tenant = createTenantContext(tenantId);
  }

  /** Setup is needed while the tenant has no user. */
  async isSetupRequired(): Promise<boolean> {
    return !(await new UserRepository(this.db, this.tenant).anyExists());
  }

  /** Stores a new token and removes every earlier unused one, in one transaction. */
  async replaceSetupToken(token: NewSetupToken): Promise<void> {
    try {
      await this.db.transaction(async (tx) => {
        const tokens = new SetupTokenRepository(tx as unknown as TenantDb, this.tenant);
        await tokens.deleteUnused();
        await tokens.insert({
          id: token.id,
          tokenHash: token.tokenHash,
          expiresAt: token.expiresAt,
        });
      });
    } catch (error) {
      // Two processes that start together with the same supplied token: the other one stored the
      // same hash first, so the token is already in place.
      if (!isDuplicateKeyError(error)) throw error;
    }
  }

  hasUsableToken(tokenHash: string, now: Date): Promise<boolean> {
    return new SetupTokenRepository(this.db, this.tenant).hasUsable(tokenHash, now);
  }

  /**
   * Uses the token and creates the first user and its credential in one transaction. If the token
   * is unusable, or a user already exists, nothing is written.
   */
  async completeFirstAdmin(input: FirstAdminInput): Promise<FirstAdminResult> {
    try {
      await this.db.transaction(async (tx) => {
        const scoped = tx as unknown as TenantDb;
        const tokens = new SetupTokenRepository(scoped, this.tenant);
        const accounts = new UserRepository(scoped, this.tenant);
        const credentials = new UserCredentialRepository(scoped, this.tenant);

        if (!(await tokens.claim(input.tokenHash, input.now))) throw new Rollback('invalid_token');
        if (await accounts.anyExists()) throw new Rollback('already_set_up');

        await accounts.insert({
          id: input.user.id,
          email: input.user.email,
          role: input.user.role,
        });
        await credentials.insert({
          id: input.credential.id,
          userId: input.user.id,
          type: input.credential.type,
          secret: input.credential.secret,
        });
      });
      return 'created';
    } catch (error) {
      if (error instanceof Rollback) return error.result;
      throw error;
    }
  }
}
