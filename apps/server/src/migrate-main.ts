import { fileURLToPath } from 'node:url';
import { createEnvFileSecretStore } from '@gatemind/config';
import { describeMigrationError, runMigrationJob } from './migrate-job';

/**
 * Process entrypoint of the migration job (ARC-052, Story 1.8). It runs as its own container with
 * the migration user and exits when done: 0 on success, 1 on any problem. The application
 * container starts only after this one succeeds. The bundle step copies the migration folders
 * next to this file.
 */
async function main(): Promise<void> {
  const say = (message: string): void => void process.stderr.write(`${message}\n`);
  try {
    await runMigrationJob({
      secretStore: createEnvFileSecretStore({ env: process.env }),
      migrationsFolder: fileURLToPath(new URL('./migrations', import.meta.url)),
      auditMigrationsFolder: fileURLToPath(new URL('./audit-migrations', import.meta.url)),
      log: say,
    });
  } catch (error) {
    say(`Gatemind cannot migrate the database. ${describeMigrationError(error)}`);
    process.exit(1);
  }
  process.exit(0);
}

void main();
