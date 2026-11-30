import type { Role } from './roles';

/**
 * The last Owner cannot be removed or demoted (Story 1.11). `ownerCount` counts every Owner of the
 * tenant, including the one being changed. The store must count and change inside one transaction,
 * or two concurrent demotions could each see two owners and leave none.
 */
export function ownerChangeAllowed(input: {
  readonly currentRole: Role;
  /** The new role, or `'removed'` when the user is deleted. */
  readonly nextRole: Role | 'removed';
  readonly ownerCount: number;
}): boolean {
  if (input.currentRole !== 'owner') return true;
  if (input.nextRole === 'owner') return true;
  return input.ownerCount > 1;
}
