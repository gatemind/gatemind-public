import { createPasswordHasher, createUserManagement } from '@gatemind/auth';
import { DEFAULT_ORGANIZATION_ID, UserManagementStore } from '@gatemind/database';
import { composeOss } from '@gatemind/composition';
import { createEnvFileSecretStore, loadConfigOrExit } from '@gatemind/config';
import { createAccountSecurityRoute } from './account-security-route';
import { buildSignIn } from './sign-in-setup';
import { buildTotp } from './totp-setup';
import { createSignInRoute } from './sign-in-route';
import { startFirstAdminSetup } from './first-admin-setup';
import { resolveDashboardDir } from './dashboard-dir';
import { createSetupRoute } from './setup-route';
import { createStaticRoute } from './static-route';
import { createUserManagementRoute } from './user-management-route';
import { onlyDeclaredRoutes } from './route-table';
import { startServer } from './server';
import { describeStartupError } from './startup-error';

/**
 * Process entrypoint of the Open Source edition (ARC-050, FR-1, FR-19).
 * 1. Validate the configuration: print every problem once and exit 1 (Story 1.2).
 * 2. Compose the runtime: missing settings and unsafe stores stop the start (Story 1.6a).
 * 3. Serve `/livez`, `/readyz` and `/healthz`, and shut down cleanly on SIGTERM or SIGINT.
 */
async function main(): Promise<void> {
  const secretStore = createEnvFileSecretStore({ env: process.env });
  const config = await loadConfigOrExit({ env: process.env, secretStore });
  const say = (message: string): void => void process.stderr.write(`${message}\n`);

  let runtime: Awaited<ReturnType<typeof composeOss>>;
  try {
    runtime = await composeOss({ secretStore });
  } catch (error) {
    say(`Gatemind cannot start. ${describeStartupError(error)}`);
    process.exit(1);
  }

  let setup: Awaited<ReturnType<typeof startFirstAdminSetup>>;
  try {
    setup = await startFirstAdminSetup(runtime, secretStore, say);
  } catch (error) {
    await runtime.close();
    say(`Gatemind cannot start. ${describeStartupError(error)}`);
    process.exit(1);
  }

  // Story 1.12: the TOTP service also checks the second factor at sign-in.
  let totp: Awaited<ReturnType<typeof buildTotp>>;
  let signIn: Awaited<ReturnType<typeof buildSignIn>>;
  try {
    totp = await buildTotp(runtime, secretStore);
    signIn = await buildSignIn(runtime, secretStore, totp);
  } catch (error) {
    await runtime.close();
    say(`Gatemind cannot start. ${describeStartupError(error)}`);
    process.exit(1);
  }

  const signInRoute = createSignInRoute(() => signIn);
  const setupRoute = createSetupRoute(setup.service);

  // Story 1.11: user management runs on the same database and audit trail as sign-in.
  const userManagement = createUserManagement({
    tenantId: DEFAULT_ORGANIZATION_ID,
    storage: new UserManagementStore(runtime.db, DEFAULT_ORGANIZATION_ID),
    passwordHasher: createPasswordHasher(),
    audit: runtime.audit,
  });
  const userRoute = createUserManagementRoute({
    signIn: () => signIn,
    users: () => userManagement,
  });

  const accountRoute = createAccountSecurityRoute({ signIn: () => signIn, totp: () => totp });

  // Story 1.13, decision D1 (Option A): the same server also serves the built dashboard, on one
  // origin, with strict security headers. Without a build it serves only the API.
  const dashboardDir = resolveDashboardDir(import.meta.url);
  const dashboardRoute =
    dashboardDir === undefined ? undefined : createStaticRoute({ rootDir: dashboardDir });
  if (dashboardRoute === undefined) say('No dashboard build found: only the API is served.');
  const apiRoutes = onlyDeclaredRoutes(
    (request, response) =>
      signInRoute(request, response) ||
      setupRoute(request, response) ||
      userRoute(request, response) ||
      accountRoute(request, response),
  );

  let running: Awaited<ReturnType<typeof startServer>>;
  try {
    running = await startServer({
      runtime,
      port: config.httpPort,
      shutdownGraceMs: config.shutdownGraceMs,
      exit: (code) => process.exit(code),
      log: say,
      // The API goes first, so a declared route is never shadowed. The dashboard takes the rest,
      // except `/v1` and the health paths, which it refuses itself.
      routes: (request, response) =>
        apiRoutes(request, response) || dashboardRoute?.(request, response) === true,
    });
  } catch (error) {
    await runtime.close();
    say(`Gatemind cannot start. ${describeStartupError(error)}`);
    process.exit(1);
  }

  running.shutdown.install();
  say(`Gatemind is listening on port ${running.port}.`);
}

void main();
