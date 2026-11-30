import {
  type SecondFactorVerifier,
  type SignInService,
  createPasswordHasher,
  createSignInService,
} from '@gatemind/auth';
import { DEFAULT_ORGANIZATION_ID, SignInStore } from '@gatemind/database';
import type { OssRuntime } from '@gatemind/composition';
import type { SecretStore } from '@gatemind/ports';
import { createKeyedHasher } from '@gatemind/secrets';

type SignInDependencies = Pick<OssRuntime, 'db' | 'audit' | 'rateLimiter' | 'clock'>;

/**
 * Builds the sign-in service for the default organization (Story 1.10). The keys for session
 * tokens, CSRF tokens and account buckets come from the secret store, each with its own purpose,
 * so a value hashed for one purpose can never be replayed as another. Database failures appear
 * later, per request, and the route answers 503 for them. `secondFactor` checks TOTP and backup
 * codes for users who turned TOTP on (Story 1.12); without it those users cannot sign in.
 */
export async function buildSignIn(
  runtime: SignInDependencies,
  secretStore: SecretStore,
  secondFactor?: SecondFactorVerifier,
): Promise<SignInService> {
  return createSignInService({
    tenantId: DEFAULT_ORGANIZATION_ID,
    storage: new SignInStore(runtime.db, DEFAULT_ORGANIZATION_ID),
    passwordHasher: createPasswordHasher(),
    sessionHasher: await createKeyedHasher(secretStore, 'session-token'),
    csrfHasher: await createKeyedHasher(secretStore, 'csrf-token'),
    accountHasher: await createKeyedHasher(secretStore, 'signin-account'),
    audit: runtime.audit,
    rateLimiter: runtime.rateLimiter,
    clock: runtime.clock,
    ...(secondFactor === undefined ? {} : { secondFactor }),
  });
}
