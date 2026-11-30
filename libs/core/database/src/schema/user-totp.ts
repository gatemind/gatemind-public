import { sql } from 'drizzle-orm';
import {
  bigint,
  foreignKey,
  mysqlTable,
  primaryKey,
  timestamp,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/mysql-core';
import { organizations } from './organizations';
import { users } from './users';

/**
 * The optional TOTP second factor of one user (Story 1.12, SEC-081). `secret_envelope` is the
 * TOTP secret encrypted with the tenant's data key (Story 1.5, envelope `gme1`); the secret itself
 * is never stored in plain text. A row is `pending` until the user proves the secret with a valid
 * code, then `active`. `last_used_step` is the newest 30-second time step already accepted, so a
 * code can be used once (replay protection). A user has at most one row.
 */
export const userTotp = mysqlTable(
  'user_totp',
  {
    tenantId: varchar('tenant_id', { length: 64 }).notNull(),
    id: varchar('id', { length: 64 }).notNull(),
    userId: varchar('user_id', { length: 64 }).notNull(),
    secretEnvelope: varchar('secret_envelope', { length: 512 }).notNull(),
    status: varchar('status', { length: 16 }).notNull(),
    lastUsedStep: bigint('last_used_step', { mode: 'number' }),
    createdAt: timestamp('created_at', { fsp: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP(3)`),
    confirmedAt: timestamp('confirmed_at', { fsp: 3 }),
  },
  (t) => [
    primaryKey({ name: 'user_totp_pk', columns: [t.tenantId, t.id] }),
    foreignKey({
      name: 'user_totp_tenant_fk',
      columns: [t.tenantId],
      foreignColumns: [organizations.id],
    }),
    foreignKey({
      name: 'user_totp_user_fk',
      columns: [t.tenantId, t.userId],
      foreignColumns: [users.tenantId, users.id],
    }),
    uniqueIndex('user_totp_tenant_user_uq').on(t.tenantId, t.userId),
  ],
);
