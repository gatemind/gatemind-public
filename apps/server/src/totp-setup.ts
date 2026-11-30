import { type TotpService, createTotpService } from '@gatemind/auth';
import type { OssRuntime } from '@gatemind/composition';
import { DEFAULT_ORGANIZATION_ID, TotpStore } from '@gatemind/database';
import type { SecretStore } from '@gatemind/ports';
import { createKeyedHasher } from '@gatemind/secrets';

type TotpDependencies = Pick<OssRuntime, 'db' | 'audit' | 'rateLimiter' | 'clock' | 'envelope'>;

/**
 * Builds the TOTP service for the default organization (Story 1.12). The secret is encrypted with
 * the tenant key through the envelope service (Story 1.5). Backup codes are stored only as keyed
 * hashes, with their own key purpose (`backup-code`), so a hash made for another purpose can never
 * match one.
 */
export async function buildTotp(
  runtime: TotpDependencies,
  secretStore: SecretStore,
): Promise<TotpService> {
  return createTotpService({
    tenantId: DEFAULT_ORGANIZATION_ID,
    storage: new TotpStore(runtime.db, DEFAULT_ORGANIZATION_ID),
    vault: runtime.envelope,
    backupCodeHasher: await createKeyedHasher(secretStore, 'backup-code'),
    audit: runtime.audit,
    rateLimiter: runtime.rateLimiter,
    clock: runtime.clock,
  });
}
