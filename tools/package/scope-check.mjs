// Scope pin check (Story 1.14, AC3; SEC-084, ADR 0002 decision D1).
// Proves that the consumer configuration maps the @gatemind scope to the private registry only,
// so a @gatemind/* name can never be resolved from the public registry (dependency confusion).
//   node tools/package/scope-check.mjs
// Offline: it reads configuration and asks npm what it would use. It does not contact a registry.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCOPE } from './packages.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PRIVATE_REGISTRY = 'https://npm.pkg.github.com';
const PUBLIC_HOSTS = ['registry.npmjs.org', 'registry.yarnpkg.com', 'npmjs.com'];

/** Returns a list of problems found in one .npmrc text. Empty list means the pin is sound. */
export function checkNpmrc(text) {
  const problems = [];
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#') && !l.startsWith(';'));

  const scoped = lines.filter((l) => l.startsWith(`${SCOPE}:registry=`));
  if (scoped.length === 0) {
    problems.push(`no "${SCOPE}:registry=" mapping`);
  }
  if (scoped.length > 1) {
    problems.push(`more than one "${SCOPE}:registry=" mapping`);
  }
  for (const line of scoped) {
    const url = line.slice(line.indexOf('=') + 1).trim();
    if (url !== PRIVATE_REGISTRY) {
      problems.push(`scope maps to "${url}", expected ${PRIVATE_REGISTRY}`);
    }
    if (PUBLIC_HOSTS.some((h) => url.includes(h))) {
      problems.push(`scope maps to a public registry: ${url}`);
    }
  }
  // A literal credential must never be committed (SEC-084). Variable references are fine.
  for (const line of lines) {
    if (/_authToken\s*=/.test(line) && !/=\s*\$\{[A-Z0-9_]+\}\s*$/.test(line)) {
      problems.push('literal auth token in .npmrc');
    }
    if (/^_auth\s*=|:_auth\s*=|_password\s*=/.test(line)) {
      problems.push('literal credential in .npmrc');
    }
  }
  return problems;
}

const BROKEN = {
  'missing mapping': 'registry=https://registry.npmjs.org\n',
  'maps to the public registry': '@gatemind:registry=https://registry.npmjs.org\n',
  'maps to a lookalike host': '@gatemind:registry=https://npm.pkg.github.com.evil.example\n',
  'two conflicting mappings':
    '@gatemind:registry=https://npm.pkg.github.com\n@gatemind:registry=https://registry.npmjs.org\n',
  'literal token':
    '@gatemind:registry=https://npm.pkg.github.com\n//npm.pkg.github.com/:_authToken=ghp_abc123\n',
  'mapping only in a comment': '# @gatemind:registry=https://npm.pkg.github.com\n',
};
const CLEAN = [
  '@gatemind:registry=https://npm.pkg.github.com\n',
  '@gatemind:registry=https://npm.pkg.github.com\n//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}\n',
];

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

// 1. Proof of detection: every broken variant must be caught, every clean control must pass.
for (const [name, text] of Object.entries(BROKEN)) {
  if (checkNpmrc(text).length === 0) fail(`broken variant not caught: ${name}`);
}
for (const text of CLEAN) {
  const problems = checkNpmrc(text);
  if (problems.length > 0) fail(`clean control rejected: ${problems.join('; ')}`);
}
console.log(`ok: ${Object.keys(BROKEN).length} broken variants caught, clean controls pass`);

// 2. The committed consumer configuration.
const npmrcPath = join(root, 'fixtures', 'consumer', '.npmrc');
if (!existsSync(npmrcPath)) fail('fixtures/consumer/.npmrc does not exist');
const problems = checkNpmrc(readFileSync(npmrcPath, 'utf8'));
if (problems.length > 0) fail(`fixtures/consumer/.npmrc: ${problems.join('; ')}`);
console.log('ok: fixtures/consumer/.npmrc pins @gatemind to the private registry only');

// 3. Behaviour: ask npm itself which registry it would use, in a clean directory that holds
//    only that file, so no user or global config can hide a mistake.
const work = mkdtempSync(join(tmpdir(), 'gatemind-scope-'));
try {
  writeFileSync(join(work, '.npmrc'), readFileSync(npmrcPath));
  const ask = (key) =>
    spawnSync('npm', ['config', 'get', key, '--userconfig', join(work, 'no-user-rc')], {
      cwd: work,
      encoding: 'utf8',
      env: { ...process.env, NO_UPDATE_NOTIFIER: '1' },
    });
  const scoped = ask(`${SCOPE}:registry`);
  if (scoped.status !== 0) fail(`npm config get failed: ${scoped.stderr}`);
  const resolved = scoped.stdout.trim().replace(/\/$/, '');
  if (resolved !== PRIVATE_REGISTRY) {
    fail(`npm resolves ${SCOPE} to "${resolved}", expected ${PRIVATE_REGISTRY}`);
  }
  console.log(`ok: npm resolves ${SCOPE} to ${resolved}`);

  // An unrelated scope must NOT be redirected, so the pin is precise and not a global override.
  const other = ask('@someone-else:registry').stdout.trim();
  if (other !== 'undefined' && other !== '') {
    fail(`an unrelated scope is redirected to "${other}"`);
  }
  console.log('ok: only the @gatemind scope is redirected');
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log('OK: the @gatemind scope is pinned to the private registry (AC3, local part).');
