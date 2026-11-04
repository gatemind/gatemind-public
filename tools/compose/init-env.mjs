// Creates infrastructure/compose/.env for the minimal Compose profile (Story 1.8).
//   node tools/compose/init-env.mjs
// Every secret is random and generated here: nothing is a default credential (SEC-080, SEC-011).
// An existing value is never changed, so running it again only adds what is missing. The file is
// written with mode 0600 and is not committed (.gitignore). Passwords are hex, so they are safe
// inside the connection URLs that the Compose file builds.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const envFile = resolve(root, 'infrastructure', 'compose', '.env');

const hex = () => randomBytes(24).toString('hex');

const settings = [
  ['GATEMIND_MASTER_KEY', () => randomBytes(32).toString('base64')],
  ['GATEMIND_DB_ROOT_PASSWORD', hex],
  ['GATEMIND_DB_APP_PASSWORD', hex],
  ['GATEMIND_DB_MIGRATOR_PASSWORD', hex],
  ['GATEMIND_CACHE_PASSWORD', hex],
  ['GATEMIND_QUEUE_PASSWORD', hex],
];

const existing = existsSync(envFile) ? readFileSync(envFile, 'utf8') : '';
const present = new Set(
  existing
    .split('\n')
    .map((line) => /^\s*([A-Z0-9_]+)\s*=\s*\S/.exec(line)?.[1])
    .filter(Boolean),
);
const missing = settings.filter(([name]) => !present.has(name));

if (missing.length === 0) {
  console.log('infrastructure/compose/.env already has every secret. Nothing changed.');
} else {
  const lines = missing.map(([name, make]) => `${name}=${make()}`);
  const separator = existing === '' || existing.endsWith('\n') ? '' : '\n';
  writeFileSync(envFile, `${existing}${separator}${lines.join('\n')}\n`, { mode: 0o600 });
  console.log(
    `Wrote ${missing.length} secret(s) to infrastructure/compose/.env (not committed): ` +
      `${missing.map(([name]) => name).join(', ')}.`,
  );
  if (missing.some(([name]) => name === 'GATEMIND_MASTER_KEY')) {
    console.log(
      'Back up GATEMIND_MASTER_KEY now, apart from the database and its backups. Losing it means ' +
        'losing every stored encrypted credential (SEC-011, SEC-085).',
    );
  }
}
