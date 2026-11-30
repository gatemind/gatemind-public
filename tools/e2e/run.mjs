// End-to-end run of the dashboard (Story 1.13, decision D3): `npm run test:e2e`.
//
// A FRESH instance is built for every run, so "no administrator yet" is true at the start:
//   1. read the generated dev passwords (infrastructure/dev/.env, made by `npm run db:up`)
//   2. drop and create two databases that are used ONLY here: gatemind_e2e and gatemind_e2e_audit
//      (the development data in `gatemind` and `gatemind_audit` is never touched)
//   3. run the migration job, start the server bundle on a free port, wait for /readyz
//   4. run Playwright against it (the browser is Chromium; `npm run test:e2e:install` fetches it)
//   5. stop the server and return Playwright's exit code
// Everything here is local and temporary: the random master key and setup token live only in this
// process and the child's environment. Nothing is a default credential (SEC-080).
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const devDir = resolve(root, 'infrastructure', 'dev');
const bundle = resolve(root, 'dist', 'bundle');
const CORE_DB = 'gatemind_e2e';
const AUDIT_DB = 'gatemind_e2e_audit';
const CACHE_DB_INDEX = 15; // a separate logical database on the shared dev Valkey instances

function fail(message) {
  console.error(`test:e2e: ${message}`);
  process.exit(1);
}

function readEnv(file) {
  if (!existsSync(file)) fail('infrastructure/dev/.env is missing. Run: npm run db:up');
  const values = {};
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(\S*)\s*$/.exec(line);
    if (match) values[match[1]] = match[2];
  }
  return values;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.status !== 0) {
    fail(
      `${command} ${args.slice(0, 3).join(' ')} failed:\n${result.stdout ?? ''}${result.stderr ?? ''}`,
    );
  }
  return result.stdout;
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}

async function waitReady(url, child) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) fail('the server stopped during start-up (see its output above)');
    try {
      const response = await fetch(`${url}/readyz`);
      if (response.ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  fail('the server was not ready within 60 seconds');
}

for (const file of ['server.mjs', 'migrate.mjs']) {
  if (!existsSync(resolve(bundle, file))) {
    fail('dist/bundle is missing. Run: npx nx build dashboard && npm run build && npm run bundle');
  }
}
if (!existsSync(resolve(bundle, 'dashboard', 'index.html'))) {
  fail('dist/bundle/dashboard is missing. Build the dashboard first, then run: npm run bundle');
}

const dev = readEnv(resolve(devDir, '.env'));
for (const name of [
  'GATEMIND_DB_ROOT_PASSWORD',
  'GATEMIND_DB_APP_PASSWORD',
  'GATEMIND_DB_MIGRATOR_PASSWORD',
  'GATEMIND_DB_PORT',
  'GATEMIND_CACHE_PASSWORD',
  'GATEMIND_CACHE_PORT',
  'GATEMIND_QUEUE_PASSWORD',
  'GATEMIND_QUEUE_PORT',
]) {
  if (!dev[name]) fail(`${name} is missing in infrastructure/dev/.env. Run: npm run db:up`);
}

// Step 2: fresh databases, created by the root user through the dev container.
const composeBase = [
  'compose',
  '--env-file',
  resolve(devDir, '.env'),
  '-f',
  resolve(devDir, 'compose.db.yml'),
];
const sql = `
DROP DATABASE IF EXISTS ${CORE_DB};
DROP DATABASE IF EXISTS ${AUDIT_DB};
CREATE DATABASE ${CORE_DB} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
CREATE DATABASE ${AUDIT_DB} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
GRANT SELECT, INSERT, UPDATE, DELETE ON ${CORE_DB}.* TO 'gatemind_app'@'%';
GRANT SELECT, INSERT ON ${AUDIT_DB}.* TO 'gatemind_app'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, DROP, INDEX, REFERENCES ON ${CORE_DB}.* TO 'gatemind_migrator'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, DROP, INDEX, REFERENCES ON ${AUDIT_DB}.* TO 'gatemind_migrator'@'%';
FLUSH PRIVILEGES;
`;
run(
  'docker',
  [...composeBase, 'exec', '-T', 'mysql', 'sh', '-c', 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD"'],
  {
    input: sql,
  },
);
// Clear the rate-limit counters of earlier runs (logical database 15 only).
run('docker', [
  ...composeBase,
  'exec',
  '-T',
  'valkey-cache',
  'sh',
  '-c',
  `valkey-cli --no-auth-warning -a "$REDISCLI_AUTH" -n ${CACHE_DB_INDEX} FLUSHDB`,
]);

// Step 3: migrate, then start the server on a free port.
const port = await freePort();
const baseUrl = `http://localhost:${port}`;
const setupToken = randomBytes(32).toString('hex');
const host = '127.0.0.1';
const mysqlUrl = (user, password, database) =>
  `mysql://${user}:${password}@${host}:${dev.GATEMIND_DB_PORT}/${database}`;
const serverEnv = {
  PATH: process.env.PATH,
  GATEMIND_ENV: 'test',
  GATEMIND_LOG_LEVEL: 'warn',
  GATEMIND_HTTP_PORT: String(port),
  GATEMIND_SHUTDOWN_GRACE_SECONDS: '2',
  GATEMIND_MASTER_KEY: randomBytes(32).toString('base64'),
  GATEMIND_SETUP_TOKEN: setupToken,
  GATEMIND_DATABASE_URL: mysqlUrl('gatemind_app', dev.GATEMIND_DB_APP_PASSWORD, CORE_DB),
  GATEMIND_AUDIT_DATABASE_URL: mysqlUrl('gatemind_app', dev.GATEMIND_DB_APP_PASSWORD, AUDIT_DB),
  GATEMIND_CACHE_URL: `redis://:${dev.GATEMIND_CACHE_PASSWORD}@${host}:${dev.GATEMIND_CACHE_PORT}/${CACHE_DB_INDEX}`,
  GATEMIND_QUEUE_URL: `redis://:${dev.GATEMIND_QUEUE_PASSWORD}@${host}:${dev.GATEMIND_QUEUE_PORT}/${CACHE_DB_INDEX}`,
};

run('node', ['migrate.mjs'], {
  cwd: bundle,
  env: {
    ...serverEnv,
    GATEMIND_MIGRATION_DATABASE_URL: mysqlUrl(
      'gatemind_migrator',
      dev.GATEMIND_DB_MIGRATOR_PASSWORD,
      CORE_DB,
    ),
    GATEMIND_MIGRATION_AUDIT_DATABASE_URL: mysqlUrl(
      'gatemind_migrator',
      dev.GATEMIND_DB_MIGRATOR_PASSWORD,
      AUDIT_DB,
    ),
  },
});

const server = spawn('node', ['server.mjs'], {
  cwd: bundle,
  env: serverEnv,
  stdio: ['ignore', 'inherit', 'inherit'],
});
let stopped = false;
function stopServer() {
  if (stopped) return;
  stopped = true;
  server.kill('SIGTERM');
}
process.on('SIGINT', () => {
  stopServer();
  process.exit(130);
});
process.on('SIGTERM', () => {
  stopServer();
  process.exit(143);
});

let exitCode = 1;
try {
  await waitReady(baseUrl, server);
  // Step 4: Playwright. Extra arguments after `--` are passed through.
  const playwright = spawnSync(
    resolve(root, 'node_modules', '.bin', 'playwright'),
    [
      'test',
      '--config',
      resolve(root, 'apps', 'dashboard', 'playwright.config.mjs'),
      ...process.argv.slice(2),
    ],
    {
      cwd: root,
      stdio: 'inherit',
      env: { ...process.env, E2E_BASE_URL: baseUrl, E2E_SETUP_TOKEN: setupToken },
    },
  );
  exitCode = playwright.status ?? 1;
} finally {
  stopServer();
}
process.exit(exitCode);
