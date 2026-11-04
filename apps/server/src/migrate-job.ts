import { ENV_PREFIX, SecretSourceError } from '@gatemind/config';
import { runAuditMigrations, runCoreMigrations } from '@gatemind/database';
import type { SecretStore } from '@gatemind/ports';

/**
 * Settings of the migration job. They name the migration user, never the application user: the
 * application user cannot change the schema (ADR 0001). Like every connection setting, each has a
 * `GATEMIND_<NAME>` form and a `GATEMIND_<NAME>_FILE` form, and a URL is a secret.
 */
export const MIGRATION_SETTING_NAMES = {
  /** `mysql://` URL of the core database, as the migration user. */
  database: 'MIGRATION_DATABASE_URL',
  /** `mysql://` URL of the audit database, as the migration user. */
  auditDatabase: 'MIGRATION_AUDIT_DATABASE_URL',
} as const;

/** Raised when a setting of the migration job is missing. The message names settings only. */
export class MigrationSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationSettingsError';
  }
}

export interface MigrationJobOptions {
  readonly secretStore: SecretStore;
  readonly migrationsFolder: string;
  readonly auditMigrationsFolder: string;
  /** Receives fixed sentences only: never a URL, a password or an error text. */
  readonly log: (message: string) => void;
  /** Injected for tests. Default to the real migration runners. */
  readonly runCore?: typeof runCoreMigrations;
  readonly runAudit?: typeof runAuditMigrations;
}

/**
 * Applies the core migrations, then the audit migrations. Both runners are idempotent, so the job
 * is safe to run on every start of the stack (ARC-052). It needs no master key and no cache.
 */
export async function runMigrationJob(options: MigrationJobOptions): Promise<void> {
  const { secretStore, log } = options;
  const runCore = options.runCore ?? runCoreMigrations;
  const runAudit = options.runAudit ?? runAuditMigrations;

  const missing: string[] = [];
  const urls = new Map<string, string>();
  for (const name of Object.values(MIGRATION_SETTING_NAMES)) {
    const secret = await secretStore.get(name);
    if (secret === undefined) missing.push(`${ENV_PREFIX}${name}`);
    else urls.set(name, secret.reveal());
  }
  if (missing.length > 0) {
    throw new MigrationSettingsError(
      `Missing required settings: ${missing.join(', ')} (or the matching ${ENV_PREFIX}<NAME>_FILE)`,
    );
  }

  log('Applying the core database migrations.');
  await runCore({
    url: urls.get(MIGRATION_SETTING_NAMES.database) ?? '',
    migrationsFolder: options.migrationsFolder,
  });
  log('Applying the audit database migrations.');
  await runAudit({
    url: urls.get(MIGRATION_SETTING_NAMES.auditDatabase) ?? '',
    migrationsFolder: options.auditMigrationsFolder,
  });
  log('Migrations are up to date.');
}

/**
 * One line for the operator when the job fails. Only errors that are safe by contract show their
 * message. Any other error shows its type and, when it has one, its short code (for example
 * `ECONNREFUSED` or `ER_ACCESS_DENIED_ERROR`), never its text, which could hold an address or a
 * password.
 */
export function describeMigrationError(error: unknown): string {
  if (error instanceof MigrationSettingsError || error instanceof SecretSourceError) {
    return error.message;
  }
  const name = error instanceof Error ? error.name : 'unknown error';
  const code = shortCode(error) ?? shortCode(error instanceof Error ? error.cause : undefined);
  return code === undefined ? `Unexpected ${name}` : `Unexpected ${name} (${code})`;
}

/**
 * The short code of an error, such as `ECONNREFUSED`. The migration library wraps the driver's
 * error, so the useful code is often on `cause`. Only a short upper-case identifier is accepted:
 * anything else could be free text with an address or a password in it.
 */
function shortCode(error: unknown): string | undefined {
  if (!(error instanceof Error) || !('code' in error)) return undefined;
  const code = error.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : undefined;
}
