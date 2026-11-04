import { sql } from 'drizzle-orm';
import {
  foreignKey,
  int,
  mysqlTable,
  primaryKey,
  timestamp,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/mysql-core';
import { organizations } from './organizations';
import { users } from './users';

/**
 * One way a user proves who they are (ADR 0006: passwordless-ready). `type` is `password` today.
 * For a password, `secret` holds the Argon2id hash as a PHC string (algorithm, parameters, salt
 * and hash); the password itself is never stored. A user has at most one credential of each type.
 */
export const userCredentials = mysqlTable(
  'user_credentials',
  {
    tenantId: varchar('tenant_id', { length: 64 }).notNull(),
    id: varchar('id', { length: 64 }).notNull(),
    userId: varchar('user_id', { length: 64 }).notNull(),
    type: varchar('type', { length: 16 }).notNull(),
    secret: varchar('secret', { length: 512 }).notNull(),
    /** Consecutive failed password sign-ins; reset on success (escalating lockout, AC3). */
    failedSignIns: int('failed_sign_ins').notNull().default(0),
    /** Account refuses sign-in until this instant when set. */
    lockedUntil: timestamp('locked_until', { fsp: 3 }),
    createdAt: timestamp('created_at', { fsp: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP(3)`),
  },
  (t) => [
    primaryKey({ name: 'user_credentials_pk', columns: [t.tenantId, t.id] }),
    foreignKey({
      name: 'user_credentials_tenant_fk',
      columns: [t.tenantId],
      foreignColumns: [organizations.id],
    }),
    foreignKey({
      name: 'user_credentials_user_fk',
      columns: [t.tenantId, t.userId],
      foreignColumns: [users.tenantId, users.id],
    }),
    uniqueIndex('user_credentials_tenant_user_type_uq').on(t.tenantId, t.userId, t.type),
  ],
);
