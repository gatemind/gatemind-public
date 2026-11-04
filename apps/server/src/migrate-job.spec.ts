import { createEnvFileSecretStore } from '@gatemind/config';
import { describe, expect, it, vi } from 'vitest';
import { MigrationSettingsError, describeMigrationError, runMigrationJob } from './migrate-job';

const CORE_URL = 'mysql://gatemind_migrator:canary-core-password@mysql:3306/gatemind';
const AUDIT_URL = 'mysql://gatemind_migrator:canary-audit-password@mysql:3306/gatemind_audit';

function options(env: Record<string, string>) {
  const log = vi.fn();
  const runCore = vi.fn().mockResolvedValue(undefined);
  const runAudit = vi.fn().mockResolvedValue(undefined);
  return {
    log,
    runCore,
    runAudit,
    job: {
      secretStore: createEnvFileSecretStore({ env }),
      migrationsFolder: '/app/migrations',
      auditMigrationsFolder: '/app/audit-migrations',
      log,
      runCore,
      runAudit,
    },
  };
}

describe('runMigrationJob', () => {
  it('runs the core migrations, then the audit migrations, each with its own folder', async () => {
    const { job, runCore, runAudit } = options({
      GATEMIND_MIGRATION_DATABASE_URL: CORE_URL,
      GATEMIND_MIGRATION_AUDIT_DATABASE_URL: AUDIT_URL,
    });
    await runMigrationJob(job);
    expect(runCore).toHaveBeenCalledWith({ url: CORE_URL, migrationsFolder: '/app/migrations' });
    expect(runAudit).toHaveBeenCalledWith({
      url: AUDIT_URL,
      migrationsFolder: '/app/audit-migrations',
    });
    expect(runCore.mock.invocationCallOrder[0]).toBeLessThan(
      runAudit.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it('needs no master key', async () => {
    const { job } = options({
      GATEMIND_MIGRATION_DATABASE_URL: CORE_URL,
      GATEMIND_MIGRATION_AUDIT_DATABASE_URL: AUDIT_URL,
    });
    await expect(runMigrationJob(job)).resolves.toBeUndefined();
  });

  it('reports every missing setting together, by name, and runs nothing', async () => {
    const { job, runCore, runAudit } = options({});
    const failure = await runMigrationJob(job).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(MigrationSettingsError);
    const message = describeMigrationError(failure);
    expect(message).toContain('GATEMIND_MIGRATION_DATABASE_URL');
    expect(message).toContain('GATEMIND_MIGRATION_AUDIT_DATABASE_URL');
    expect(runCore).not.toHaveBeenCalled();
    expect(runAudit).not.toHaveBeenCalled();
  });

  it('never logs a URL or a password', async () => {
    const { job, log } = options({
      GATEMIND_MIGRATION_DATABASE_URL: CORE_URL,
      GATEMIND_MIGRATION_AUDIT_DATABASE_URL: AUDIT_URL,
    });
    await runMigrationJob(job);
    const logged = log.mock.calls.map((call) => String(call[0])).join('\n');
    expect(logged).not.toContain('canary');
    expect(logged).not.toContain('mysql://');
  });

  it('does not run the audit migrations when the core migrations fail', async () => {
    const { job, runAudit } = options({
      GATEMIND_MIGRATION_DATABASE_URL: CORE_URL,
      GATEMIND_MIGRATION_AUDIT_DATABASE_URL: AUDIT_URL,
    });
    job.runCore.mockRejectedValueOnce(new Error('boom'));
    await expect(runMigrationJob(job)).rejects.toThrow('boom');
    expect(runAudit).not.toHaveBeenCalled();
  });
});

describe('describeMigrationError', () => {
  it('shows the short code of an unknown error, never its text', () => {
    const error = Object.assign(new Error(`access denied for ${CORE_URL}`), {
      code: 'ER_ACCESS_DENIED_ERROR',
    });
    const text = describeMigrationError(error);
    expect(text).toBe('Unexpected Error (ER_ACCESS_DENIED_ERROR)');
    expect(text).not.toContain('canary');
    expect(describeMigrationError('a string with canary-core-password')).toBe(
      'Unexpected unknown error',
    );
  });

  it('finds the code on the cause, where the migration library puts the driver error', () => {
    const driver = Object.assign(new Error(`refused for ${CORE_URL}`), { code: 'ECONNREFUSED' });
    const wrapped = new Error('Failed query', { cause: driver });
    expect(describeMigrationError(wrapped)).toBe('Unexpected Error (ECONNREFUSED)');
  });

  it('ignores a code that is not a short identifier', () => {
    const error = Object.assign(new Error('x'), { code: 'denied for canary-core-password' });
    expect(describeMigrationError(error)).toBe('Unexpected Error');
  });
});
