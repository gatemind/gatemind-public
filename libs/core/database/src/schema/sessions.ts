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
 * A signed-in dashboard session (SEC-001, SEC-081). The browser holds an opaque random token; only
 * a keyed hash of it is stored (`token_hash`), so a database dump cannot be replayed. A session
 * ends at `absolute_expires_at`, after `idle_expires_at` without use, or when `revoked_at` is set.
 * Each sign-in creates a new row, so the session id rotates on login.
 */
export const sessions = mysqlTable(
  'sessions',
  {
    tenantId: varchar('tenant_id', { length: 64 }).notNull(),
    id: varchar('id', { length: 64 }).notNull(),
    userId: varchar('user_id', { length: 64 }).notNull(),
    tokenHash: varchar('token_hash', { length: 64 }).notNull(),
    createdAt: timestamp('created_at', { fsp: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP(3)`),
    lastSeenAt: timestamp('last_seen_at', { fsp: 3 }).notNull(),
    idleExpiresAt: timestamp('idle_expires_at', { fsp: 3 }).notNull(),
    absoluteExpiresAt: timestamp('absolute_expires_at', { fsp: 3 }).notNull(),
    revokedAt: timestamp('revoked_at', { fsp: 3 }),
  },
  (t) => [
    primaryKey({ name: 'sessions_pk', columns: [t.tenantId, t.id] }),
    foreignKey({
      name: 'sessions_tenant_fk',
      columns: [t.tenantId],
      foreignColumns: [organizations.id],
    }),
    foreignKey({
      name: 'sessions_user_fk',
      columns: [t.tenantId, t.userId],
      foreignColumns: [users.tenantId, users.id],
    }),
    uniqueIndex('sessions_tenant_token_uq').on(t.tenantId, t.tokenHash),
  ],
);
