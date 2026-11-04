import {
  type SetupService,
  SetupTokenError,
  createPasswordHasher,
  createSetupService,
} from '@gatemind/auth';
import {
  ensureDefaultHierarchy,
  FirstAdminStore,
  DEFAULT_ORGANIZATION_ID,
} from '@gatemind/database';
import type { OssRuntime } from '@gatemind/composition';
import type { SecretStore } from '@gatemind/ports';
import { createKeyedHasher } from '@gatemind/secrets';
import { describeStartupError } from './startup-error';

/** Optional: an Operator-supplied setup token from `GATEMIND_SETUP_TOKEN` or `..._FILE`. */
export const SETUP_TOKEN_SETTING = 'SETUP_TOKEN';
/** How often a failed setup preparation is retried while the database is unavailable. */
export const SETUP_RETRY_MS = 5_000;

export interface FirstAdminSetup {
  /** The service once it is ready; `undefined` while the database is not yet reachable. */
  readonly service: () => SetupService | undefined;
  stop(): void;
}

type SetupDependencies = Pick<OssRuntime, 'db' | 'audit' | 'rateLimiter' | 'clock'>;

async function prepare(
  runtime: SetupDependencies,
  secretStore: SecretStore,
  say: (message: string) => void,
): Promise<SetupService> {
  await ensureDefaultHierarchy(runtime.db);

  const service = createSetupService({
    tenantId: DEFAULT_ORGANIZATION_ID,
    storage: new FirstAdminStore(runtime.db, DEFAULT_ORGANIZATION_ID),
    tokenHasher: await createKeyedHasher(secretStore, 'setup-token'),
    passwordHasher: createPasswordHasher(),
    audit: runtime.audit,
    rateLimiter: runtime.rateLimiter,
    clock: runtime.clock,
  });

  const supplied = await secretStore.get(SETUP_TOKEN_SETTING);
  const issued = await service.issueToken(supplied === undefined ? {} : { supplied });
  if (issued.status === 'issued' && issued.source === 'generated') {
    say(
      'First Admin setup is required. Create the first Admin with this one-time setup token ' +
        '(shown once, valid 24 hours), POST /v1/setup/first-admin:',
    );
    say(issued.token.reveal());
  }
  return service;
}

/**
 * Starts first-Admin setup (FR-2, SEC-080). An invalid supplied token stops the start (the
 * Operator must fix it). A database that is not reachable yet does not: the server still starts,
 * readiness reports it, the setup route answers 503, and the preparation is retried.
 */
export async function startFirstAdminSetup(
  runtime: SetupDependencies,
  secretStore: SecretStore,
  say: (message: string) => void,
  retryMs: number = SETUP_RETRY_MS,
): Promise<FirstAdminSetup> {
  let ready: SetupService | undefined;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;

  const attempt = async (): Promise<void> => {
    if (stopped) return;
    try {
      ready = await prepare(runtime, secretStore, say);
    } catch (error) {
      if (error instanceof SetupTokenError) throw error;
      say(`First Admin setup is waiting for the database (${describeStartupError(error)}).`);
      timer = setTimeout(() => void attempt(), retryMs);
      timer.unref();
    }
  };

  await attempt();

  return {
    service: () => ready,
    stop() {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}
