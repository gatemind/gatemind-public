import { describe, expect, it } from 'vitest';
import {
  SETUP_DONE,
  SETUP_PENDING,
  SIGNED_OUT,
  fill,
  openApp,
  press,
  signedInAs,
  submitForm,
} from '../test-support';

/** Story 1.13, AC1: the setup form shows only while setup is pending. Sign-in with TOTP. */
describe('Setup screen (AC1)', () => {
  it('is shown on a fresh instance, whatever address is opened', async () => {
    const { wrapper } = await openApp(SETUP_PENDING, '/sign-in');
    expect(wrapper.get('h1').text()).toBe('Set up Gatemind');
    expect(wrapper.find('nav').exists()).toBe(false);
  });

  it('is never shown again once an administrator exists', async () => {
    const { wrapper } = await openApp(SIGNED_OUT, '/setup');
    expect(wrapper.get('h1').text()).toBe('Sign in');
  });

  it('creates the administrator, clears the secrets and moves to sign-in', async () => {
    const { wrapper, calls, services } = await openApp(
      {
        ...SETUP_PENDING,
        'POST /v1/setup/first-admin': { status: 201, body: { status: 'created' } },
        'GET /v1/session': { status: 401, body: { error: 'unauthenticated' } },
      },
      '/',
    );
    await fill(wrapper, 'Setup token', 'the-token');
    await fill(wrapper, 'Email', 'owner@example.com');
    await fill(wrapper, 'Password', 'a-long-password-1');
    await submitForm(wrapper);
    expect(calls.find((call) => call.method === 'POST')?.body).toEqual({
      token: 'the-token',
      email: 'owner@example.com',
      password: 'a-long-password-1',
    });
    expect(services.setupRequired.value).toBe(false);
    expect(wrapper.get('h1').text()).toBe('Sign in');
    expect(wrapper.text()).toContain('The administrator account is ready');
  });

  it('keeps the form, empties the secrets and never repeats the token after a refusal', async () => {
    const { wrapper } = await openApp(
      {
        ...SETUP_PENDING,
        'POST /v1/setup/first-admin': { status: 401, body: { error: 'invalid_token' } },
      },
      '/',
    );
    await fill(wrapper, 'Setup token', 'wrong-token-value');
    await fill(wrapper, 'Email', 'owner@example.com');
    await fill(wrapper, 'Password', 'a-long-password-1');
    await submitForm(wrapper);
    expect(wrapper.get('[role="alert"]').text()).toContain('setup token was not accepted');
    expect(wrapper.html()).not.toContain('wrong-token-value');
    const values = wrapper
      .findAll('input')
      .map((input) => (input.element as HTMLInputElement).value);
    expect(values).toEqual(['', 'owner@example.com', '']);
  });

  it('marks the fields the server refused', async () => {
    const { wrapper } = await openApp(
      {
        ...SETUP_PENDING,
        'POST /v1/setup/first-admin': {
          status: 400,
          body: { error: 'invalid_input', fields: ['email', 'password'] },
        },
      },
      '/',
    );
    await submitForm(wrapper);
    expect(wrapper.text()).toContain('Enter a valid email address.');
    expect(wrapper.text()).toContain('Use 12 to 128 characters.');
    expect(wrapper.findAll('[aria-invalid="true"]')).toHaveLength(2);
  });
});

describe('Sign-in screen', () => {
  const signedInReply = {
    status: 200,
    body: { status: 'signed_in', userId: 'u1', role: 'owner', csrfToken: 'csrf-1' },
  };

  it('signs in and opens the account screen', async () => {
    const { wrapper } = await openApp(
      {
        ...signedInAs('owner'),
        'GET /v1/session': { status: 401, body: { error: 'unauthenticated' } },
        'POST /v1/session': signedInReply,
      },
      '/',
    );
    await fill(wrapper, 'Email', 'owner@example.com');
    await fill(wrapper, 'Password', 'a-long-password-1');
    await submitForm(wrapper);
    expect(wrapper.get('h1').text()).toBe('Account security');
    expect(wrapper.get('nav').text()).toContain('Users');
  });

  it('gives one answer for a wrong password and clears the password field', async () => {
    const { wrapper } = await openApp(
      {
        ...SIGNED_OUT,
        'POST /v1/session': { status: 401, body: { error: 'invalid_credentials' } },
      },
      '/',
    );
    await fill(wrapper, 'Email', 'someone@example.com');
    await fill(wrapper, 'Password', 'not-the-password');
    await submitForm(wrapper);
    expect(wrapper.get('[role="alert"]').text()).toBe('The email or password is incorrect.');
    expect((wrapper.get('input[type="password"]').element as HTMLInputElement).value).toBe('');
  });

  it('asks for a code after a correct password and signs in with it', async () => {
    const { wrapper, calls } = await openApp(
      {
        ...signedInAs('member'),
        'GET /v1/session': { status: 401, body: { error: 'unauthenticated' } },
        'POST /v1/session': (call) =>
          (call.body as { code?: string }).code === '123456'
            ? signedInReply
            : { status: 401, body: { error: 'totp_required' } },
      },
      '/',
    );
    await fill(wrapper, 'Email', 'user@example.com');
    await fill(wrapper, 'Password', 'a-long-password-1');
    await submitForm(wrapper);
    expect(wrapper.text()).toContain('Two-step verification is on for this account');
    expect(document.activeElement?.id).toBe(
      wrapper
        .findAll('label')
        .find((l) => l.text() === 'Code')
        ?.attributes('for'),
    );
    await fill(wrapper, 'Code', '123456');
    await submitForm(wrapper);
    const posts = calls.filter((call) => call.method === 'POST');
    expect(posts.map((call) => call.body)).toEqual([
      { email: 'user@example.com', password: 'a-long-password-1' },
      { email: 'user@example.com', password: 'a-long-password-1', code: '123456' },
    ]);
    expect(wrapper.get('h1').text()).toBe('Account security');
  });

  it('allows starting over from the code step and forgets the password', async () => {
    const { wrapper } = await openApp(
      {
        ...SIGNED_OUT,
        'POST /v1/session': { status: 401, body: { error: 'totp_required' } },
      },
      '/',
    );
    await fill(wrapper, 'Email', 'user@example.com');
    await fill(wrapper, 'Password', 'a-long-password-1');
    await submitForm(wrapper);
    await press(wrapper, 'Start over');
    expect((wrapper.get('input[type="password"]').element as HTMLInputElement).value).toBe('');
  });

  it('tells the person how long to wait when sign-in is rate limited', async () => {
    const { wrapper } = await openApp(
      {
        ...SIGNED_OUT,
        'POST /v1/session': {
          status: 429,
          body: { error: 'rate_limited' },
          headers: { 'retry-after': '45' },
        },
      },
      '/',
    );
    await submitForm(wrapper);
    expect(wrapper.get('[role="alert"]').text()).toBe(
      'Too many attempts. Try again in 45 seconds.',
    );
  });

  it('sends a signed-in person away from the sign-in address', async () => {
    const { wrapper } = await openApp(signedInAs('member'), '/sign-in');
    expect(wrapper.get('h1').text()).toBe('Account security');
  });

  it('sends a signed-out visitor from a protected address to sign-in', async () => {
    const { wrapper } = await openApp(
      { ...SETUP_DONE, 'GET /v1/session': { status: 401 } },
      '/users',
    );
    expect(wrapper.get('h1').text()).toBe('Sign in');
  });
});
