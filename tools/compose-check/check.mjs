// Static checks of the minimal Compose profile and its Dockerfile (Story 1.8, SEC-022, SEC-080,
// SEC-081). `npm run check:compose` runs them. They read the files as text, so they need no Docker.
// A proof at the end feeds deliberately broken files to the same function and fails if any
// violation goes unseen, so the check cannot quietly stop working (same approach as the other
// check:* tools).
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The image that this repository builds. It is the only image allowed without a digest. */
const OWN_IMAGE = 'gatemind-dev/app:local';

/** Returns a list of violations. An empty list means the files pass. */
export function checkCompose({ compose, dockerfile }) {
  const violations = [];

  // The profile stays dev/internal until the ADR 0003 gates pass.
  if (!/DEV\/INTERNAL ONLY/.test(compose.split('\n').slice(0, 20).join('\n'))) {
    violations.push('compose: the header must mark the file DEV/INTERNAL ONLY');
  }
  if (!/DEV\/INTERNAL ONLY/.test(dockerfile.split('\n').slice(0, 5).join('\n'))) {
    violations.push('Dockerfile: the header must mark the file DEV/INTERNAL ONLY');
  }

  // Every third-party image is pinned by digest.
  for (const match of compose.matchAll(/^\s*image:\s*(\S+)/gm)) {
    const image = match[1];
    if (image !== OWN_IMAGE && !/@sha256:[0-9a-f]{64}$/.test(image)) {
      violations.push(`compose: image "${image}" is not pinned by digest`);
    }
  }
  const from = dockerfile.match(/^ARG NODE_IMAGE=(\S+)/m);
  if (!from || !/@sha256:[0-9a-f]{64}$/.test(from[1])) {
    violations.push('Dockerfile: the base image is not pinned by digest');
  }

  // Cache and queue are two services; the queue never evicts and the cache does not set noeviction.
  const block = (name) => {
    const start = compose.search(new RegExp(`^  ${name}:\\s*$`, 'm'));
    if (start === -1) return undefined;
    const rest = compose.slice(start + 1);
    const next = rest.search(/^ {2}[a-z][a-z-]*:\s*$/m);
    return next === -1 ? rest : rest.slice(0, next);
  };
  const cache = block('valkey-cache');
  const queue = block('valkey-queue');
  if (cache === undefined || queue === undefined) {
    violations.push('compose: valkey-cache and valkey-queue must be separate services (SEC-022)');
  } else {
    if (!/--maxmemory-policy noeviction/.test(queue)) {
      violations.push('compose: valkey-queue must use --maxmemory-policy noeviction (SEC-022)');
    }
    if (/noeviction/.test(cache)) {
      violations.push('compose: valkey-cache must not use noeviction (it is a cache)');
    }
  }

  // No default master key, and no default credential anywhere.
  const masterKey = compose.match(/GATEMIND_MASTER_KEY:\s*(.*)/);
  if (!masterKey || masterKey[1].trim() !== '${GATEMIND_MASTER_KEY:-}') {
    violations.push(
      'compose: GATEMIND_MASTER_KEY must be passed through with an empty default (no default key)',
    );
  }
  for (const match of compose.matchAll(/\$\{(GATEMIND_[A-Z_]*PASSWORD):-([^}]+)\}/g)) {
    violations.push(`compose: ${match[1]} has a default value (SEC-080)`);
  }
  if (
    /(PASSWORD|MASTER_KEY)\s*[:=]\s*['"]?(changeme|password|secret|admin|root)\b/i.test(compose)
  ) {
    violations.push('compose: a password or key looks like a known placeholder');
  }

  // The database and the stores are not published on the host.
  if (/['"]?[^\s'"]*:(3306|6379)['"]?\s*$/m.test(compose.replace(/@[a-z-]+:(3306|6379)/g, ''))) {
    violations.push('compose: MySQL and Valkey ports must not be published on the host');
  }

  // The application waits for the migration job and uses the Story 1.7 readiness check.
  if (!/service_completed_successfully/.test(compose)) {
    violations.push(
      'compose: the app must wait for the migration job (service_completed_successfully)',
    );
  }
  if (!/\/readyz/.test(compose)) {
    violations.push('compose: the app healthcheck must use /readyz (Story 1.7)');
  }

  // The container does not run as root.
  if (!/^USER\s+(?!root\b)\S+/m.test(dockerfile)) {
    violations.push('Dockerfile: the runtime image must run as a non-root user');
  }

  return violations;
}

function read(path) {
  return readFileSync(resolve(root, path), 'utf8');
}

const compose = read('infrastructure/compose/compose.yml');
const dockerfile = read('Dockerfile');

const violations = checkCompose({ compose, dockerfile });
if (violations.length > 0) {
  console.error('Compose profile check failed:');
  for (const violation of violations) console.error(`  - ${violation}`);
  process.exit(1);
}

// Proof: each broken variant must be caught.
const proofs = [
  ['no dev/internal marker', compose.replace(/DEV\/INTERNAL ONLY/g, 'ready for use'), dockerfile],
  [
    'unpinned third-party image',
    compose.replace(/(mysql:9\.7)@sha256:[0-9a-f]{64}/, '$1'),
    dockerfile,
  ],
  ['unpinned base image', compose, dockerfile.replace(/@sha256:[0-9a-f]{64}/, '')],
  [
    'queue may evict',
    compose.replace('--maxmemory-policy noeviction', '--maxmemory-policy allkeys-lru'),
    dockerfile,
  ],
  ['default master key', compose.replace('${GATEMIND_MASTER_KEY:-}', 'changeme'), dockerfile],
  [
    'default password',
    compose.replace('${GATEMIND_CACHE_PASSWORD:?', '${GATEMIND_CACHE_PASSWORD:-abc}${X:?'),
    dockerfile,
  ],
  [
    'published database port',
    compose.replace('  mysql:\n', "  mysql:\n    ports:\n      - '3306:3306'\n"),
    dockerfile,
  ],
  [
    'no migration wait',
    compose.replaceAll('service_completed_successfully', 'service_started'),
    dockerfile,
  ],
  ['runs as root', compose, dockerfile.replace(/^USER .*$/m, 'USER root')],
];
const missed = proofs.filter(
  ([, c, d]) => checkCompose({ compose: c, dockerfile: d }).length === 0,
);
if (missed.length > 0) {
  console.error(
    `The check missed ${missed.length} broken variant(s): ${missed.map(([n]) => n).join(', ')}`,
  );
  process.exit(1);
}
console.log(
  `OK: the Compose profile and Dockerfile pass; all ${proofs.length} broken variants were caught.`,
);
