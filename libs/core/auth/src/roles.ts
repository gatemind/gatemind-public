/**
 * The three roles of a tenant (Story 1.11). There is no fine-grained RBAC: this is the whole
 * permission model in the open-source edition, and it is deliberately small.
 */
export const ROLES = ['owner', 'admin', 'member'] as const;
export type Role = (typeof ROLES)[number];

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

/** Roles that may create users and change roles. Admins cannot touch Owners (see `user-management.ts`). */
export const USER_MANAGEMENT_ROLES: readonly Role[] = ['owner', 'admin'];
