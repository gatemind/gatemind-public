import { sql } from 'drizzle-orm';
import {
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
 * A one-time recovery code for a user who lost their authenticator (Story 1.12, SEC-081). Only a
 * keyed hash of the code is stored (`code_hash`), so a database dump does not contain usable
 * codes. `used_at` is set when the code is spent; a spent code never works again.
 */
export const userBackupCodes = mysqlTable(
  'user_backup_codes',
  {
    tenantId: varchar('tenant_id', { length: 64 }).notNull(),
    id: varchar('id', { length: 64 }).notNull(),
    userId: varchar('user_id', { length: 64 }).notNull(),
    codeHash: varchar('code_hash', { length: 64 }).notNull(),
    createdAt: timestamp('created_at', { fsp: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP(3)`),
    usedAt: timestamp('used_at', { fsp: 3 }),
  },
  (t) => [
    primaryKey({ name: 'user_backup_codes_pk', columns: [t.tenantId, t.id] }),
    foreignKey({
      name: 'user_backup_codes_tenant_fk',
      columns: [t.tenantId],
      foreignColumns: [organizations.id],
    }),
    foreignKey({
      name: 'user_backup_codes_user_fk',
      columns: [t.tenantId, t.userId],
      foreignColumns: [users.tenantId, users.id],
    }),
    uniqueIndex('user_backup_codes_tenant_user_hash_uq').on(t.tenantId, t.userId, t.codeHash),
  ],
);
