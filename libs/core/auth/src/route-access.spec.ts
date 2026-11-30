import { describe, expect, it } from 'vitest';
import { ownerChangeAllowed } from './last-owner';
import { declareRoute, decideAccess, UndeclaredAccessError } from './route-access';

describe('route access is denied by default (Story 1.11)', () => {
  it('refuses a route that declares no access', () => {
    expect(() => declareRoute({ method: 'POST', path: '/v1/users' })).toThrow(
      UndeclaredAccessError,
    );
  });

  it('refuses a role list that is empty, so it cannot mean "anyone"', () => {
    expect(() =>
      declareRoute({ method: 'POST', path: '/v1/users', access: { kind: 'roles', roles: [] } }),
    ).toThrow(UndeclaredAccessError);
  });

  it('lets a Member through only where the route names Members', () => {
    const route = declareRoute({
      method: 'POST',
      path: '/v1/users',
      access: { kind: 'roles', roles: ['owner', 'admin'] },
    });
    expect(decideAccess(route, { role: 'member' })).toEqual({
      allowed: false,
      reason: 'forbidden',
    });
    expect(decideAccess(route, { role: 'admin' })).toEqual({ allowed: true });
  });

  it('refuses an anonymous caller on a role-protected route, and allows a public one', () => {
    const guarded = declareRoute({
      method: 'GET',
      path: '/v1/users',
      access: { kind: 'roles', roles: ['owner'] },
    });
    const open = declareRoute({ method: 'GET', path: '/v1/health', access: { kind: 'public' } });
    expect(decideAccess(guarded, undefined)).toEqual({
      allowed: false,
      reason: 'not_authenticated',
    });
    expect(decideAccess(open, undefined)).toEqual({ allowed: true });
  });
});

describe('the last Owner cannot be removed or demoted', () => {
  it('refuses to demote or remove the only Owner', () => {
    expect(ownerChangeAllowed({ currentRole: 'owner', nextRole: 'admin', ownerCount: 1 })).toBe(
      false,
    );
    expect(ownerChangeAllowed({ currentRole: 'owner', nextRole: 'removed', ownerCount: 1 })).toBe(
      false,
    );
  });

  it('allows the change when another Owner remains', () => {
    expect(ownerChangeAllowed({ currentRole: 'owner', nextRole: 'member', ownerCount: 2 })).toBe(
      true,
    );
  });

  it('never blocks changes to non-Owners or to Owner itself', () => {
    expect(ownerChangeAllowed({ currentRole: 'member', nextRole: 'removed', ownerCount: 1 })).toBe(
      true,
    );
    expect(ownerChangeAllowed({ currentRole: 'owner', nextRole: 'owner', ownerCount: 1 })).toBe(
      true,
    );
  });
});
