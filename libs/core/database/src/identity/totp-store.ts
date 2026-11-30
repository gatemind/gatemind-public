import { randomUUID } from 'node:crypto';
import {
  type TenantContext,
  type TenantDb,
  TenantRepository,
  createTenantContext,
} from '@gatemind/tenancy';
import { and, eq, isNull, lt, or } from 'drizzle-orm';
import { userBackupCodes } from '../schema/user-backup-codes';
import { users } from '../schema/users';
import { userTotp } from '../schema/user-totp';

export class TotpRepository extends TenantRepository<typeof userTotp> {
  constructor(db: TenantDb, tenant: TenantContext) {
    super(db, userTotp, tenant);
  }

  /** The TOTP row of this user, or nothing. */
  async findByUser(userId: string) {
    const rows = await this.db
      .select()
      .from(userTotp)
      .where(this.scope(eq(userTotp.userId, userId)))
      .limit(1);
    return rows[0];
  }
}

export class BackupCodeRepository extends TenantRepository<typeof userBackupCodes> {
  constructor(db: TenantDb, tenant: TenantContext) {
    super(db, userBackupCodes, tenant);
  }

  /** The unused codes of this user. */
  async listUnused(userId: string) {
    return this.list({
      where: and(eq(userBackupCodes.userId, userId), isNull(userBackupCodes.usedAt)) as never,
    });
  }

  /** Marks one unused code spent. Returns `true` only when this call spent it. */
  async spend(userId: string, codeHash: string, now: Date): Promise<boolean> {
    const [header] = await this.db
      .update(userBackupCodes)
      .set({ usedAt: now })
      .where(
        this.scope(
          and(
            eq(userBackupCodes.userId, userId),
            eq(userBackupCodes.codeHash, codeHash),
            isNull(userBackupCodes.usedAt),
          ) as never,
        ),
      );
    return header.affectedRows === 1;
  }
}

export interface StoredTotp {
  readonly id: string;
  readonly status: string;
  readonly secretEnvelope: string;
  readonly lastUsedStep: number | null;
  readonly createdAt: Date;
}

/** MySQL duplicate-key error, as the driver reports it directly or wrapped by drizzle. */
function isDuplicateKey(error: unknown): boolean {
  const code =
    (error as { code?: string }).code ?? (error as { cause?: { code?: string } }).cause?.code;
  return code === 'ER_DUP_ENTRY';
}

/**
 * Storage for the optional TOTP factor and its backup codes in one tenant (Story 1.12). Every
 * statement is scoped to the tenant. It only ever sees the encrypted secret envelope and keyed
 * hashes of backup codes: no plain secret and no plain code reaches this class.
 */
export class TotpStore {
  private readonly tenant: TenantContext;

  constructor(
    private readonly db: TenantDb,
    private readonly tenantId: string,
  ) {
    this.tenant = createTenantContext(tenantId);
  }

  async findTotp(userId: string): Promise<StoredTotp | undefined> {
    const row = await new TotpRepository(this.db, this.tenant).findByUser(userId);
    if (row === undefined) return undefined;
    return {
      id: row.id,
      status: row.status,
      secretEnvelope: row.secretEnvelope,
      lastUsedStep: row.lastUsedStep ?? null,
      createdAt: row.createdAt,
    };
  }

  /** The user's e-mail address, used only as the label an authenticator app shows. */
  async findUserEmail(userId: string): Promise<string | undefined> {
    const rows = await this.db
      .select({ email: users.email })
      .from(users)
      .where(and(eq(users.tenantId, this.tenantId), eq(users.id, userId)))
      .limit(1);
    return rows[0]?.email;
  }

  /**
   * Stores a new pending secret, replacing an older pending one. Returns `false` when TOTP is
   * already active for the user (or another request just created a row), so an active factor can
   * only be replaced by disabling it first.
   */
  async savePending(row: {
    readonly userId: string;
    readonly secretEnvelope: string;
    readonly now: Date;
  }): Promise<boolean> {
    try {
      await this.db.transaction(async (tx) => {
        await tx
          .delete(userTotp)
          .where(
            and(
              eq(userTotp.tenantId, this.tenantId),
              eq(userTotp.userId, row.userId),
              eq(userTotp.status, 'pending'),
            ),
          );
        await tx.insert(userTotp).values({
          tenantId: this.tenantId,
          id: randomUUID(),
          userId: row.userId,
          secretEnvelope: row.secretEnvelope,
          status: 'pending',
          lastUsedStep: null,
          createdAt: row.now,
          confirmedAt: null,
        });
      });
      return true;
    } catch (error) {
      if (isDuplicateKey(error)) return false;
      throw error;
    }
  }

  /**
   * Turns a pending secret active and stores the first set of backup code hashes, in one
   * transaction. `step` is the time step of the code that proved the secret, so that code cannot
   * be used again. Returns `false` when there is no pending secret (already active, or gone).
   */
  async activate(row: {
    readonly userId: string;
    readonly step: number;
    readonly backupCodeHashes: readonly string[];
    readonly now: Date;
  }): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [header] = await tx
        .update(userTotp)
        .set({ status: 'active', lastUsedStep: row.step, confirmedAt: row.now })
        .where(
          and(
            eq(userTotp.tenantId, this.tenantId),
            eq(userTotp.userId, row.userId),
            eq(userTotp.status, 'pending'),
          ),
        );
      if (header.affectedRows !== 1) return false;
      await this.writeBackupCodes(tx, row.userId, row.backupCodeHashes, row.now);
      return true;
    });
  }

  /**
   * Accepts a time step only if it is newer than the newest one accepted before (replay
   * protection). Atomic: of two requests with the same code, exactly one gets `true`.
   */
  async claimStep(userId: string, step: number): Promise<boolean> {
    const [header] = await this.db
      .update(userTotp)
      .set({ lastUsedStep: step })
      .where(
        and(
          eq(userTotp.tenantId, this.tenantId),
          eq(userTotp.userId, userId),
          eq(userTotp.status, 'active'),
          or(isNull(userTotp.lastUsedStep), lt(userTotp.lastUsedStep, step)),
        ),
      );
    return header.affectedRows === 1;
  }

  /** Spends one backup code. Atomic: a code works exactly once, even for concurrent requests. */
  spendBackupCode(userId: string, codeHash: string, now: Date): Promise<boolean> {
    return new BackupCodeRepository(this.db, this.tenant).spend(userId, codeHash, now);
  }

  async countUnusedBackupCodes(userId: string): Promise<number> {
    return (await new BackupCodeRepository(this.db, this.tenant).listUnused(userId)).length;
  }

  /** Replaces every backup code of an active user with a new set. */
  async replaceBackupCodes(
    userId: string,
    codeHashes: readonly string[],
    now: Date,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [active] = await tx
        .select({ id: userTotp.id })
        .from(userTotp)
        .where(
          and(
            eq(userTotp.tenantId, this.tenantId),
            eq(userTotp.userId, userId),
            eq(userTotp.status, 'active'),
          ),
        )
        .for('update');
      if (active === undefined) return false;
      await this.writeBackupCodes(tx, userId, codeHashes, now);
      return true;
    });
  }

  /** Removes the TOTP factor and every backup code of the user. Returns `true` if a factor existed. */
  async remove(userId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await tx
        .delete(userBackupCodes)
        .where(
          and(eq(userBackupCodes.tenantId, this.tenantId), eq(userBackupCodes.userId, userId)),
        );
      const [header] = await tx
        .delete(userTotp)
        .where(and(eq(userTotp.tenantId, this.tenantId), eq(userTotp.userId, userId)));
      return header.affectedRows > 0;
    });
  }

  private async writeBackupCodes(
    tx: Pick<TenantDb, 'delete' | 'insert'>,
    userId: string,
    codeHashes: readonly string[],
    now: Date,
  ): Promise<void> {
    await tx
      .delete(userBackupCodes)
      .where(and(eq(userBackupCodes.tenantId, this.tenantId), eq(userBackupCodes.userId, userId)));
    if (codeHashes.length === 0) return;
    await tx.insert(userBackupCodes).values(
      codeHashes.map((codeHash) => ({
        tenantId: this.tenantId,
        id: randomUUID(),
        userId,
        codeHash,
        createdAt: now,
        usedAt: null,
      })),
    );
  }
}
