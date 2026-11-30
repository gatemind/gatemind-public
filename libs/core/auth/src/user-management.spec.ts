import { createHash } from 'node:crypto';
import type { AuditEvent, AuditSink } from '@gatemind/ports';
import { describe, expect, it } from 'vitest';
import { createPasswordHasher } from './password-hasher';
import type { Role } from './roles';
import { createUserManagement, type UserManagementStorage } from './user-management';

const fast = createPasswordHasher({ memoryKiB: 64, passes: 1, parallelism: 1 });

interface Stored {
  id: string;
  email: string;
  role: Role;
  passwordHash: string;
}

function harness(seed: Stored[] = []) {
  const users = new Map(seed.map((u) => [u.id, { ...u }]));
  const audit: AuditEvent[] = [];
  let listCalls = 0;
  const storage: UserManagementStorage = {
    async listUsers() {
      listCalls += 1;
      // Deliberately hands back the stored password hash too: the service must not pass it on.
      return [...users.values()].map((u, index) => ({
        ...u,
        createdAt: new Date(Date.UTC(2026, 10, 1 + index)),
      }));
    },
    async createUserWithCredential(row) {
      if ([...users.values()].some((u) => u.email === row.email)) return false;
      users.set(row.id, { ...row });
      return true;
    },
    async applyRoleChange(userId, nextRole, guard) {
      const user = users.get(userId);
      if (user === undefined) return { status: 'not_found' };
      const ownerCount = [...users.values()].filter((u) => u.role === 'owner').length;
      const verdict = guard({ currentRole: user.role, ownerCount });
      if (verdict !== 'ok') return { status: verdict === 'forbidden' ? 'forbidden' : 'last_owner' };
      const fromRole = user.role;
      if (nextRole === 'removed') users.delete(userId);
      else user.role = nextRole;
      return { status: 'changed', fromRole };
    },
  };
  const auditSink: AuditSink = {
    async record(event) {
      audit.push(event);
      return {
        seq: audit.length,
        hash: createHash('sha256').update(String(audit.length)).digest('hex'),
      };
    },
  };
  const service = createUserManagement({
    tenantId: 'default',
    storage,
    passwordHasher: fast,
    audit: auditSink,
  });
  return { users, audit, service, listCalls: () => listCalls };
}

const OWNER = {
  id: 'owner-1',
  email: 'owner@example.com',
  role: 'owner' as const,
  passwordHash: 'x',
};
const ADMIN = {
  id: 'admin-1',
  email: 'admin@example.com',
  role: 'admin' as const,
  passwordHash: 'x',
};
const MEMBER = {
  id: 'member-1',
  email: 'member@example.com',
  role: 'member' as const,
  passwordHash: 'x',
};

describe('listing users (Story 1.13, gap G2)', () => {
  it.each(['owner', 'admin'] as const)('lets an %s list the users of the tenant', async (role) => {
    const { service } = harness([OWNER, ADMIN, MEMBER]);
    const result = await service.listUsers({ actorRole: role });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.users.map((u) => u.id)).toEqual([OWNER.id, ADMIN.id, MEMBER.id]);
    expect(result.users.map((u) => u.role)).toEqual(['owner', 'admin', 'member']);
    expect(result.users[0]?.email).toBe('owner@example.com');
    expect(result.users[0]?.createdAt).toBeInstanceOf(Date);
  });

  it('denies a Member and never reads the store for them', async () => {
    const { service, listCalls } = harness([OWNER, MEMBER]);
    expect(await service.listUsers({ actorRole: 'member' })).toEqual({ status: 'forbidden' });
    expect(listCalls()).toBe(0);
  });

  it('returns only id, e-mail, role and creation time, never a password hash', async () => {
    const { service } = harness([{ ...OWNER, passwordHash: 'argon2-secret-hash' }]);
    const result = await service.listUsers({ actorRole: 'owner' });
    if (result.status !== 'ok') throw new Error('expected ok');
    expect(Object.keys(result.users[0]!).sort()).toEqual(['createdAt', 'email', 'id', 'role']);
    expect(JSON.stringify(result)).not.toContain('argon2-secret-hash');
  });

  it('writes no audit entry for a read-only list', async () => {
    const { service, audit } = harness([OWNER]);
    await service.listUsers({ actorRole: 'owner' });
    expect(audit).toHaveLength(0);
  });
});

describe('creating users (Story 1.11)', () => {
  it('denies a Member on the user-management path', async () => {
    const { service } = harness([MEMBER]);
    const result = await service.createUser({
      actorUserId: MEMBER.id,
      actorRole: 'member',
      email: 'new@example.com',
      role: 'member',
    });
    expect(result).toEqual({ status: 'forbidden' });
  });

  it('lets an Admin create a Member and an Owner create an Owner', async () => {
    const { service, users } = harness([OWNER, ADMIN]);
    const member = await service.createUser({
      actorUserId: ADMIN.id,
      actorRole: 'admin',
      email: 'new@example.com',
      role: 'member',
    });
    const owner = await service.createUser({
      actorUserId: OWNER.id,
      actorRole: 'owner',
      email: 'second@example.com',
      role: 'owner',
    });
    expect(member.status).toBe('created');
    expect(owner.status).toBe('created');
    expect(users.get((member as { userId: string }).userId)?.role).toBe('member');
  });

  it('refuses an Admin creating an Owner', async () => {
    const { service } = harness([ADMIN]);
    const result = await service.createUser({
      actorUserId: ADMIN.id,
      actorRole: 'admin',
      email: 'boss@example.com',
      role: 'owner',
    });
    expect(result).toEqual({ status: 'forbidden' });
  });

  it('rejects an unknown role and a malformed address', async () => {
    const { service } = harness([OWNER]);
    const base = { actorUserId: OWNER.id, actorRole: 'owner' as const };
    expect(
      await service.createUser({ ...base, email: 'a@example.com', role: 'superuser' }),
    ).toEqual({
      status: 'invalid_role',
    });
    expect(await service.createUser({ ...base, email: 'not-an-email', role: 'member' })).toEqual({
      status: 'invalid_email',
    });
  });

  it('reports a taken e-mail without creating anything', async () => {
    const { service, users } = harness([OWNER]);
    const result = await service.createUser({
      actorUserId: OWNER.id,
      actorRole: 'owner',
      email: 'OWNER@example.com',
      role: 'member',
    });
    expect(result).toEqual({ status: 'email_taken' });
    expect(users.size).toBe(1);
  });

  it('returns a one-time initial password that the stored hash verifies, and never audits it', async () => {
    const { service, users, audit } = harness([OWNER]);
    const result = await service.createUser({
      actorUserId: OWNER.id,
      actorRole: 'owner',
      email: 'new@example.com',
      role: 'member',
    });
    if (result.status !== 'created') throw new Error('expected created');
    const stored = users.get(result.userId)!;
    expect(await fast.verify(stored.passwordHash, result.initialPassword)).toBe(true);
    expect(stored.passwordHash).not.toContain(result.initialPassword.reveal());
    const audited = JSON.stringify(audit);
    expect(audited).toContain('user.created');
    expect(audited).not.toContain(result.initialPassword.reveal());
  });
});

describe('changing roles and removing users (Story 1.11)', () => {
  it('refuses an Admin acting on an Owner', async () => {
    const { service } = harness([OWNER, ADMIN]);
    const result = await service.changeRole({
      actorUserId: ADMIN.id,
      actorRole: 'admin',
      targetUserId: OWNER.id,
      nextRole: 'member',
    });
    expect(result).toEqual({ status: 'forbidden' });
  });

  it('refuses an Admin promoting someone to Owner', async () => {
    const { service } = harness([OWNER, ADMIN, MEMBER]);
    const result = await service.changeRole({
      actorUserId: ADMIN.id,
      actorRole: 'admin',
      targetUserId: MEMBER.id,
      nextRole: 'owner',
    });
    expect(result).toEqual({ status: 'forbidden' });
  });

  it('refuses to demote the last Owner, even when an Owner acts', async () => {
    const { service, users } = harness([OWNER]);
    const result = await service.changeRole({
      actorUserId: OWNER.id,
      actorRole: 'owner',
      targetUserId: OWNER.id,
      nextRole: 'admin',
    });
    expect(result).toEqual({ status: 'last_owner' });
    expect(users.get(OWNER.id)?.role).toBe('owner');
  });

  it('refuses to remove the last Owner', async () => {
    const { service, users } = harness([OWNER, ADMIN]);
    const result = await service.removeUser({
      actorUserId: ADMIN.id,
      actorRole: 'admin',
      targetUserId: OWNER.id,
    });
    expect(result).toEqual({ status: 'forbidden' });
    expect(users.has(OWNER.id)).toBe(true);
  });

  it('lets an Owner demote an Owner when another Owner remains, and audits it', async () => {
    const second = { ...OWNER, id: 'owner-2', email: 'two@example.com' };
    const { service, users, audit } = harness([OWNER, second]);
    const result = await service.changeRole({
      actorUserId: OWNER.id,
      actorRole: 'owner',
      targetUserId: second.id,
      nextRole: 'member',
    });
    expect(result).toEqual({ status: 'changed' });
    expect(users.get(second.id)?.role).toBe('member');
    expect(audit.map((e) => e.action)).toContain('user.role_changed');
  });

  it('removes a Member and audits the removal', async () => {
    const { service, users, audit } = harness([OWNER, MEMBER]);
    const result = await service.removeUser({
      actorUserId: OWNER.id,
      actorRole: 'owner',
      targetUserId: MEMBER.id,
    });
    expect(result).toEqual({ status: 'changed' });
    expect(users.has(MEMBER.id)).toBe(false);
    expect(audit.map((e) => e.action)).toContain('user.removed');
  });

  it('reports an unknown target and an invalid role', async () => {
    const { service } = harness([OWNER]);
    expect(
      await service.changeRole({
        actorUserId: OWNER.id,
        actorRole: 'owner',
        targetUserId: 'ghost',
        nextRole: 'member',
      }),
    ).toEqual({ status: 'not_found' });
    expect(
      await service.changeRole({
        actorUserId: OWNER.id,
        actorRole: 'owner',
        targetUserId: MEMBER.id,
        nextRole: 'root',
      }),
    ).toEqual({ status: 'invalid_role' });
  });

  it('denies a Member changing roles', async () => {
    const { service } = harness([OWNER, MEMBER]);
    const result = await service.changeRole({
      actorUserId: MEMBER.id,
      actorRole: 'member',
      targetUserId: OWNER.id,
      nextRole: 'member',
    });
    expect(result).toEqual({ status: 'forbidden' });
  });
});

describe('audit targets (Story 1.11, SEC-050)', () => {
  // The audit sink accepts only identifiers: letters, digits and `:_./-` (libs/core/audit validate).
  const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9:_./-]{0,127}$/;

  it('writes role-change and removal targets that the audit validator accepts', async () => {
    const { audit, service } = harness([
      { id: 'owner-1', email: 'one@example.com', role: 'owner', passwordHash: 'h' },
      { id: 'owner-2', email: 'two@example.com', role: 'owner', passwordHash: 'h' },
      { id: 'member-1', email: 'mem@example.com', role: 'member', passwordHash: 'h' },
    ]);
    await service.changeRole({
      actorUserId: 'owner-1',
      actorRole: 'owner',
      targetUserId: 'owner-2',
      nextRole: 'admin',
    });
    await service.removeUser({
      actorUserId: 'owner-1',
      actorRole: 'owner',
      targetUserId: 'member-1',
    });

    expect(audit.map((event) => event.action)).toEqual(['user.role_changed', 'user.removed']);
    for (const event of audit) expect(event.target).toMatch(IDENTIFIER);
  });
});
