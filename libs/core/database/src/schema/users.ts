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

/**
 * A person who signs in to the dashboard (SEC-001). Tenant-owned: `tenant_id` is the organization
 * (ARC-024). The e-mail address is stored lower-cased and is unique inside the tenant. It is
 * personal data: it never goes into an audit entry, a log line or a metric label (SEC-050).
 *
 * Credentials live in `user_credentials`, apart from the user record, so a new credential type
 * (a passkey, an external login) can be added without changing this table (ADR 0006).
 * `role` is `owner`, `admin` or `member` (SEC-002 basic); Story 1.9 creates the first owner.
 */
export const users = mysqlTable(
  'users',
  {
    tenantId: varchar('tenant_id', { length: 64 }).notNull(),
    id: varchar('id', { length: 64 }).notNull(),
    email: varchar('email', { length: 254 }).notNull(),
    role: varchar('role', { length: 16 }).notNull(),
    createdAt: timestamp('created_at', { fsp: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP(3)`),
  },
  (t) => [
    primaryKey({ name: 'users_pk', columns: [t.tenantId, t.id] }),
    foreignKey({
      name: 'users_tenant_fk',
      columns: [t.tenantId],
      foreignColumns: [organizations.id],
    }),
    uniqueIndex('users_tenant_email_uq').on(t.tenantId, t.email),
  ],
);
