import { flushPromises } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import { CSRF_HEADER } from '../api/client';
import { fill, openApp, press, signedInAs, submitForm } from '../test-support';

/** Story 1.13, AC1 to AC3: the account-security, session and user-management screens. */
const SESSION_ROWS = {
  sessions: [
    {
      id: 's-current',
      createdAt: '2026-12-01T09:00:00.000Z',
      lastSeenAt: '2026-12-01T10:00:00.000Z',
      expiresAt: '2026-12-08T09:00:00.000Z',
      current: true,
    },
    {
      id: 's-other',
      createdAt: '2026-11-30T09:00:00.000Z',
      lastSeenAt: '2026-11-30T10:00:00.000Z',
      expiresAt: '2026-12-07T09:00:00.000Z',
      current: false,
    },
  ],
};

describe('Account screen', () => {
  it('sets up two-step verification: QR code and key, then backup codes shown once', async () => {
    const { wrapper, calls } = await openApp(
      {
        ...signedInAs('member'),
        'POST /v1/account/totp': {
          status: 201,
          body: {
            status: 'pending',
            secret: 'JBSWY3DPEHPK3PXP',
            otpauthUri: 'otpauth://totp/Gatemind:a@b.c?secret=JBSWY3DPEHPK3PXP',
          },
        },
        'POST /v1/account/totp/confirm': {
          status: 200,
          body: { status: 'enabled', backupCodes: ['code-one', 'code-two'] },
        },
      },
      '/account',
    );
    await press(wrapper, 'Set up two-step verification');
    expect(wrapper.get('svg[role="img"]').attributes('aria-label')).toContain('QR code');
    expect(wrapper.text()).toContain('JBSWY3DPEHPK3PXP');

    await fill(wrapper, 'Code from the app', '654321');
    await submitForm(wrapper);
    const confirm = calls.find((call) => call.path === '/v1/account/totp/confirm');
    expect(confirm?.body).toEqual({ code: '654321' });
    expect(confirm?.headers[CSRF_HEADER]).toBe('csrf-1');
    expect(wrapper.text()).toContain('code-one');
    expect(wrapper.text()).not.toContain('JBSWY3DPEHPK3PXP');

    await press(wrapper, 'I have saved this');
    expect(wrapper.text()).not.toContain('code-one');
    expect(wrapper.html()).not.toContain('code-two');
  });

  it('says so, without detail, when the confirmation code is wrong', async () => {
    const { wrapper } = await openApp(
      {
        ...signedInAs('member'),
        'POST /v1/account/totp': {
          status: 201,
          body: {
            status: 'pending',
            secret: 'ABCDEFGH',
            otpauthUri: 'otpauth://totp/x?secret=ABCDEFGH',
          },
        },
        'POST /v1/account/totp/confirm': { status: 400, body: { error: 'invalid_code' } },
      },
      '/account',
    );
    await press(wrapper, 'Set up two-step verification');
    await fill(wrapper, 'Code from the app', '000000');
    await submitForm(wrapper);
    expect(wrapper.get('[role="alert"]').text()).toContain('That code was not accepted.');
    expect((wrapper.get('input').element as HTMLInputElement).value).toBe('');
  });

  it('offers backup codes and turning off when two-step verification is on', async () => {
    const { wrapper } = await openApp(
      {
        ...signedInAs('member'),
        'GET /v1/account/totp': {
          status: 200,
          body: { enabled: true, pending: false, backupCodesRemaining: 7 },
        },
      },
      '/account',
    );
    expect(wrapper.text()).toContain('Backup codes left: 7.');
    expect(wrapper.text()).toContain('Code to turn off two-step verification');
  });

  it('lists the sessions, ends another one, and signs out when the current one is ended', async () => {
    const { wrapper, calls, router } = await openApp(
      {
        ...signedInAs('member'),
        'GET /v1/account/sessions': { status: 200, body: SESSION_ROWS },
        'DELETE /v1/account/sessions/s-other': { status: 204 },
        'DELETE /v1/account/sessions/s-current': { status: 204 },
      },
      '/account',
    );
    expect(wrapper.findAll('tbody tr')).toHaveLength(2);
    expect(wrapper.get('caption').text()).not.toBe('');
    expect(wrapper.findAll('th[scope="col"]').length).toBeGreaterThan(0);
    expect(wrapper.text()).toContain('(this session)');

    const buttons = wrapper.findAll('tbody button');
    await buttons[1]!.trigger('click');
    await flushPromises();
    expect(calls.some((call) => call.method === 'DELETE' && call.path.endsWith('/s-other'))).toBe(
      true,
    );
    expect(wrapper.text()).toContain('That session was ended.');

    await wrapper.findAll('tbody button')[0]!.trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.name).toBe('sign-in');
    expect(wrapper.find('nav').exists()).toBe(false);
  });

  it('returns to sign-in when the server says the session is gone', async () => {
    const { wrapper, router } = await openApp(
      {
        ...signedInAs('member'),
        'POST /v1/account/totp': { status: 401, body: { error: 'unauthenticated' } },
      },
      '/account',
    );
    await press(wrapper, 'Set up two-step verification');
    expect(router.currentRoute.value.name).toBe('sign-in');
    expect(router.currentRoute.value.query.expired).toBe('1');
  });
});

describe('Users screen', () => {
  const USERS = {
    users: [
      {
        id: 'u1',
        email: 'owner@example.com',
        role: 'owner',
        createdAt: '2026-11-01T09:00:00.000Z',
      },
      {
        id: 'u2',
        email: 'member@example.com',
        role: 'member',
        createdAt: '2026-11-02T09:00:00.000Z',
      },
    ],
  };
  const adminRoutes = {
    ...signedInAs('admin'),
    'GET /v1/users': { status: 200, body: USERS },
  };

  it('is not reachable for a Member: the router sends them to their account', async () => {
    const { wrapper } = await openApp(
      { ...signedInAs('member'), 'GET /v1/users': { status: 403, body: { error: 'forbidden' } } },
      '/users',
    );
    expect(wrapper.get('h1').text()).toBe('Account security');
  });

  it('shows a server refusal in words even when the screen was reached', async () => {
    const { wrapper } = await openApp(
      { ...signedInAs('owner'), 'GET /v1/users': { status: 403, body: { error: 'forbidden' } } },
      '/users',
    );
    expect(wrapper.get('[role="alert"]').text()).toBe('You are not allowed to do that.');
  });

  it('lists users in a table with a caption and column headers', async () => {
    const { wrapper } = await openApp(adminRoutes, '/users');
    expect(wrapper.get('h1').text()).toBe('Users');
    expect(wrapper.findAll('tbody tr')).toHaveLength(2);
    expect(wrapper.text()).toContain('owner@example.com');
    expect(wrapper.text()).toMatch(/owner@example\.com\s+\(you\)/);
    expect(wrapper.get('caption').text()).not.toBe('');
    expect(wrapper.findAll('th[scope="col"]')).toHaveLength(4);
  });

  it('adds a user and shows the initial password once', async () => {
    const { wrapper, calls } = await openApp(
      {
        ...adminRoutes,
        'POST /v1/users': {
          status: 201,
          body: {
            status: 'created',
            userId: 'u3',
            role: 'member',
            initialPassword: 'initial-pass-xyz',
          },
        },
      },
      '/users',
    );
    await fill(wrapper, 'Email', 'new@example.com');
    await wrapper.get('#new-role').setValue('admin');
    await submitForm(wrapper);
    const post = calls.find((call) => call.method === 'POST');
    expect(post?.body).toEqual({ email: 'new@example.com', role: 'admin' });
    expect(post?.headers[CSRF_HEADER]).toBe('csrf-1');
    expect(wrapper.text()).toContain('initial-pass-xyz');
    await press(wrapper, 'I have saved this');
    expect(wrapper.html()).not.toContain('initial-pass-xyz');
  });

  it('explains a duplicate email and the last-owner rule in plain words', async () => {
    const { wrapper } = await openApp(
      {
        ...adminRoutes,
        'POST /v1/users': { status: 409, body: { error: 'email_taken' } },
        'PUT /v1/users/u1/role': { status: 409, body: { error: 'last_owner' } },
      },
      '/users',
    );
    await fill(wrapper, 'Email', 'member@example.com');
    await submitForm(wrapper);
    expect(wrapper.get('[role="alert"]').text()).toBe('A user with that email already exists.');

    await wrapper.get('#role-u1').setValue('member');
    await press(wrapper, 'Save role');
    expect(wrapper.get('[role="alert"]').text()).toBe(
      'The last Owner cannot be changed or removed.',
    );
  });

  it('changes a role only after it was edited', async () => {
    const { wrapper, calls } = await openApp(
      { ...adminRoutes, 'PUT /v1/users/u2/role': { status: 200, body: { status: 'changed' } } },
      '/users',
    );
    const saves = wrapper.findAll('button').filter((button) => button.text() === 'Save role');
    expect(saves.every((button) => button.attributes('disabled') !== undefined)).toBe(true);
    await wrapper.get('#role-u2').setValue('admin');
    await saves[1]!.trigger('click');
    await flushPromises();
    const put = calls.find((call) => call.method === 'PUT');
    expect(put?.body).toEqual({ role: 'admin' });
    expect(put?.headers[CSRF_HEADER]).toBe('csrf-1');
  });

  it('asks before removing a user and removes only after confirmation', async () => {
    const { wrapper, calls } = await openApp(
      { ...adminRoutes, 'DELETE /v1/users/u2': { status: 204 } },
      '/users',
    );
    const trigger = wrapper.findAll('button').find((b) => b.text() === 'Remove member@example.com');
    await trigger!.trigger('click');
    await flushPromises();
    expect(document.body.textContent).toContain('Remove this user?');
    expect(calls.some((call) => call.method === 'DELETE')).toBe(false);

    const confirm = [...document.body.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Remove user',
    );
    confirm!.click();
    await flushPromises();
    expect(calls.some((call) => call.method === 'DELETE' && call.path === '/v1/users/u2')).toBe(
      true,
    );
  });
});
