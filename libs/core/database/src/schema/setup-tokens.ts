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
 * The one-time token that lets the Operator create the first Admin (FR-2, SEC-080). Only a keyed
 * hash of the token is stored (`token_hash`, HMAC-SHA-256 as hex); the token itself exists only in
 * the Operator's hands. A token is usable until `expires_at` and exactly once: `consumed_at` is set
 * in the same transaction that creates the first user.
 */
export const setupTokens = mysqlTable(
  'setup_tokens',
  {
    tenantId: varchar('tenant_id', { length: 64 }).notNull(),
    id: varchar('id', { length: 64 }).notNull(),
    tokenHash: varchar('token_hash', { length: 64 }).notNull(),
    expiresAt: timestamp('expires_at', { fsp: 3 }).notNull(),
    consumedAt: timestamp('consumed_at', { fsp: 3 }),
    createdAt: timestamp('created_at', { fsp: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP(3)`),
  },
  (t) => [
    primaryKey({ name: 'setup_tokens_pk', columns: [t.tenantId, t.id] }),
    foreignKey({
      name: 'setup_tokens_tenant_fk',
      columns: [t.tenantId],
      foreignColumns: [organizations.id],
    }),
    uniqueIndex('setup_tokens_tenant_hash_uq').on(t.tenantId, t.tokenHash),
  ],
);
