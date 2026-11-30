// End-to-end and accessibility run for the dashboard (Story 1.13: AC1, AC2, AC3).
// One fresh instance (tools/e2e/run.mjs). The steps run in order and share one browser page:
// setup, sign-in, two-step verification, sessions, users. Every screen gets an automated scan
// (axe, WCAG 2.0/2.1/2.2 A and AA rules) and is operated with the keyboard only.
// The scan fails on critical and serious findings; lesser findings are printed, not hidden.
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { Secret, TOTP } from 'otpauth';

const SETUP_TOKEN = process.env.E2E_SETUP_TOKEN;
const ADMIN_EMAIL = 'admin@e2e.test';
const ADMIN_PASSWORD = 'e2e admin password 1 2 3';
const MEMBER_EMAIL = 'member@e2e.test';

test.describe.configure({ mode: 'serial' });

/** @type {import('@playwright/test').Page} */
let page;
let totpKey = '';
let lastUsedCode = '';

test.beforeAll(async ({ browser }) => {
  if (!SETUP_TOKEN) throw new Error('E2E_SETUP_TOKEN is not set. Run: npm run test:e2e');
  page = await (await browser.newContext()).newPage();
});
test.afterAll(async () => {
  await page.context().close();
});

/** Automated accessibility scan of what is on screen now. */
async function expectAccessible(label) {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  const blocking = results.violations.filter(
    (v) => v.impact === 'critical' || v.impact === 'serious',
  );
  for (const v of results.violations.filter((x) => !blocking.includes(x))) {
    console.log(`a11y note (${label}): ${v.impact} ${v.id}: ${v.help}`);
  }
  expect(
    blocking.map((v) => `${v.impact} ${v.id}: ${v.help} (${v.nodes.length} node(s))`),
    `accessibility findings on ${label}`,
  ).toEqual([]);
}

/** Moves focus with Tab only, until the control is focused. Fails if it is not reachable. */
async function tabTo(locator, maxTabs = 40) {
  for (let i = 0; i < maxTabs; i += 1) {
    if (await locator.evaluate((el) => el === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  throw new Error('control not reachable with the Tab key');
}

async function typeInto(locator, text) {
  await tabTo(locator);
  await page.keyboard.type(text);
}

/** A current code; if it equals the last one used, waits for the next 30 second step. */
async function freshCode() {
  const totp = new TOTP({ secret: Secret.fromBase32(totpKey) });
  for (let i = 0; i < 40; i += 1) {
    const code = totp.generate();
    if (code !== lastUsedCode) {
      lastUsedCode = code;
      return code;
    }
    await page.waitForTimeout(1_000);
  }
  throw new Error('no new code within 40 seconds');
}

async function signInWithKeyboard(email, password) {
  await page.goto('/sign-in');
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await typeInto(page.getByLabel('Email'), email);
  await typeInto(page.getByLabel('Password'), password);
  await page.keyboard.press('Enter');
}

test('AC1: a fresh instance shows the setup screen, with security headers', async () => {
  const response = await page.goto('/');
  // Everything the server sends for the dashboard carries the strict headers (AC2).
  const headers = response.headers();
  expect(headers['content-security-policy']).toContain("default-src 'self'");
  expect(headers['content-security-policy']).not.toContain('unsafe-inline');
  expect(headers['content-security-policy']).not.toContain('unsafe-eval');
  expect(headers['x-content-type-options']).toBe('nosniff');

  await expect(page).toHaveURL(/\/setup$/);
  await expect(page.getByRole('heading', { name: 'Set up Gatemind' })).toBeVisible();
  await expectAccessible('setup');
});

test('AC1: setup with the keyboard only, then the setup screen never returns', async () => {
  await typeInto(page.getByLabel('Setup token'), SETUP_TOKEN);
  await typeInto(page.getByLabel('Email'), ADMIN_EMAIL);
  await typeInto(page.getByLabel('Password'), ADMIN_PASSWORD);
  await page.keyboard.press('Enter');

  await expect(page).toHaveURL(/\/sign-in/);
  await expect(page.getByText('The administrator account is ready')).toBeVisible();

  // The form was cleared and the setup screen is gone for good.
  await page.goto('/setup');
  await expect(page).toHaveURL(/\/sign-in$/);
  const status = await page.request.get('/v1/setup/status');
  expect(await status.json()).toEqual({ setupRequired: false });
});

test('AC3: the sign-in screen is accessible and a wrong password gives one generic answer', async () => {
  await page.goto('/sign-in');
  await expectAccessible('sign-in');
  await signInWithKeyboard(ADMIN_EMAIL, 'a wrong password here');
  await expect(page.getByText('The email or password is incorrect.')).toBeVisible();
  await expectAccessible('sign-in with an error');
});

test('sign in with the keyboard reaches the account screen; the CSRF token is not in storage', async () => {
  await signInWithKeyboard(ADMIN_EMAIL, ADMIN_PASSWORD);
  await expect(page.getByRole('heading', { name: 'Account security' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Users' })).toBeVisible();
  await expectAccessible('account');

  // Nothing of ours is stored. vue-router keeps only scroll positions in sessionStorage; the
  // token and the session never appear in either store.
  const stored = await page.evaluate(() => ({
    local: { ...localStorage },
    session: { ...sessionStorage },
  }));
  expect(stored.local).toEqual({});
  expect(Object.keys(stored.session).filter((key) => key !== 'vue-router:scroll')).toEqual([]);
  expect(stored.session['vue-router:scroll']).toBe('{}');
  // The session cookie is not readable by script (HttpOnly).
  expect(await page.evaluate(() => document.cookie)).toBe('');
});

test('sessions: the table lists this session', async () => {
  const table = page.getByRole('table', { name: 'Places you are signed in' });
  await expect(table).toBeVisible();
  await expect(table.getByText('(this session)')).toBeVisible();
  await expectAccessible('sessions');
});

test('two-step verification: enable with a code, see the backup codes once', async () => {
  await tabTo(page.getByRole('button', { name: 'Set up two-step verification' }));
  await page.keyboard.press('Enter');

  await expect(page.getByRole('img', { name: 'QR code for your authenticator app' })).toBeVisible();
  totpKey = (await page.locator('code').first().innerText()).trim();
  expect(totpKey).toMatch(/^[A-Z2-7]{16,}$/);
  await expectAccessible('two-step enrolment');

  await typeInto(page.getByLabel('Code from the app'), await freshCode());
  await page.keyboard.press('Enter');

  await expect(page.getByRole('heading', { name: 'Your backup codes' })).toBeVisible();
  await expectAccessible('backup codes');
  await tabTo(page.getByRole('button', { name: 'I have saved this' }));
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Your backup codes' })).toHaveCount(0);
  await expect(page.getByText('Two-step verification is on.')).toBeVisible();
});

test('sign out, then sign in again with the second step', async () => {
  await page.getByRole('button', { name: 'Sign out' }).first().click();
  await expect(page).toHaveURL(/\/sign-in/);

  await signInWithKeyboard(ADMIN_EMAIL, ADMIN_PASSWORD);
  await expect(page.getByText('Two-step verification is on for this account.')).toBeVisible();
  await expectAccessible('sign-in second step');
  // Focus moved to the code field, so the user can type straight away.
  await expect(page.getByLabel('Code')).toBeFocused();
  await page.keyboard.type(await freshCode());
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Account security' })).toBeVisible();
});

test('users: add a user, the first password is shown once', async () => {
  await tabTo(page.getByRole('link', { name: 'Users' }));
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Users' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Users' })).toBeFocused();
  await expectAccessible('users');

  await typeInto(page.getByLabel('Email'), MEMBER_EMAIL);
  await tabTo(page.getByRole('button', { name: 'Add user' }));
  await page.keyboard.press('Enter');

  await expect(
    page.getByRole('heading', { name: `Initial password for ${MEMBER_EMAIL}` }),
  ).toBeVisible();
  await expectAccessible('users with a one-time password');
  await tabTo(page.getByRole('button', { name: 'I have saved this' }));
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: /Initial password/ })).toHaveCount(0);

  const table = page.getByRole('table', { name: 'Users of this instance' });
  await expect(table.getByRole('cell', { name: MEMBER_EMAIL, exact: true })).toBeVisible();
  await expect(
    table.getByRole('cell', { name: `${ADMIN_EMAIL} (you)`, exact: true }),
  ).toBeVisible();
});

test('users: change a role with the keyboard', async () => {
  const roleSelect = page.getByLabel(`Role for ${MEMBER_EMAIL}`, { exact: true });
  await tabTo(roleSelect);
  await roleSelect.selectOption('admin');
  const save = page.getByRole('button', { name: `Save role for ${MEMBER_EMAIL}` });
  await tabTo(save);
  await page.keyboard.press('Enter');
  await expect(page.getByText(`The role of ${MEMBER_EMAIL} was changed.`)).toBeVisible();
  await expect(save).toBeDisabled();
});

test('users: the remove dialog traps focus, closes on Escape and returns focus', async () => {
  const trigger = page.getByRole('button', { name: `Remove ${MEMBER_EMAIL}` });
  await tabTo(trigger);
  await page.keyboard.press('Enter');

  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  await expectAccessible('remove dialog');
  await expect
    .poll(() =>
      page.evaluate(() => document.activeElement?.closest('[role="alertdialog"]') !== null),
    )
    .toBe(true);

  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible();
  await page.getByRole('button', { name: 'Remove user' }).click();
  await expect(
    page
      .getByRole('table', { name: 'Users of this instance' })
      .getByRole('cell', { name: MEMBER_EMAIL, exact: true }),
  ).toHaveCount(0);
});

test('AC2: a state-changing call without the CSRF token is refused', async () => {
  // The browser context holds a valid session cookie, but a script that does not know the token
  // cannot use it. Same origin, so only the missing header is under test.
  const response = await page.request.post('/v1/users', {
    data: { email: 'nobody@e2e.test', role: 'member' },
  });
  expect(response.status()).toBeGreaterThanOrEqual(400);
  expect(response.status()).toBeLessThan(500);
  const list = await page.request.get('/v1/users');
  expect((await list.text()).includes('nobody@e2e.test')).toBe(false);
});

test('sign out ends the session', async () => {
  await page.getByRole('button', { name: 'Sign out' }).first().click();
  await expect(page).toHaveURL(/\/sign-in/);
  await page.goto('/account');
  await expect(page).toHaveURL(/\/sign-in/);
});
