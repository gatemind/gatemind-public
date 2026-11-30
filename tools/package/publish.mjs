// Publishes the packed core packages (Story 1.14, AC1; ARC-053, SEC-084).
//   node tools/package/build.mjs --version X.Y.Z --publishable --pack
//   node tools/package/publish.mjs --version X.Y.Z [--dry-run]
// One code path for the pull-request dry run and the real tag publish, so the dry run proves what
// the release does. The registry comes from each package's own `publishConfig` (GitHub Packages,
// decision D1). The credential is never read or written here: the CI job supplies it through
// NODE_AUTH_TOKEN, which npm picks up from the .npmrc that setup-node writes.
// A version that already exists is an error, never an overwrite (npm refuses it).
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PACKAGES } from './packages.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const tarballDir = join(root, 'dist', 'tarballs');
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const versionFlag = args.indexOf('--version');
const version = versionFlag >= 0 ? args[versionFlag + 1] : undefined;

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

if (version === undefined || !SEMVER.test(version)) {
  fail(`--version must be a semver version, got "${version}".`);
}
if (!dryRun && (process.env.NODE_AUTH_TOKEN ?? '') === '') {
  fail('NODE_AUTH_TOKEN is not set; a real publish needs the job credential.');
}
if (!existsSync(tarballDir)) {
  fail('dist/tarballs does not exist. Run: node tools/package/build.mjs --publishable --pack');
}

// Pre-releases go under the "next" tag so they are never installed by default; npm refuses a
// pre-release without an explicit tag.
const tag = version.includes('-') ? 'next' : 'latest';

const files = readdirSync(tarballDir).filter((f) => f.endsWith('.tgz'));
const plan = PACKAGES.map((pkg) => {
  const expected = `gatemind-${pkg.name}-${version}.tgz`;
  if (!files.includes(expected)) {
    fail(`missing ${expected} in dist/tarballs (build with --version ${version}).`);
  }
  return { name: pkg.name, file: join(tarballDir, expected) };
});
const stray = files.filter((f) => !plan.some((p) => p.file.endsWith(f)));
if (stray.length > 0) {
  fail(`tarballs that do not match version ${version}: ${stray.join(', ')}`);
}

for (const item of plan) {
  const npmArgs = ['publish', item.file, '--ignore-scripts', '--tag', tag];
  if (dryRun) npmArgs.push('--dry-run');
  const result = spawnSync('npm', npmArgs, {
    encoding: 'utf8',
    env: { ...process.env, NO_UPDATE_NOTIFIER: '1' },
    maxBuffer: 20 * 1024 * 1024,
  });
  if (result.status !== 0) {
    fail(
      `npm publish of @gatemind/${item.name}@${version}${dryRun ? ' (dry run)' : ''}\n${result.stdout}\n${result.stderr}`,
    );
  }
  console.log(
    `ok: ${dryRun ? 'dry run of ' : 'published '}@gatemind/${item.name}@${version} (tag ${tag})`,
  );
}

console.log(
  `OK: ${plan.length} packages ${dryRun ? 'passed a publish dry run' : 'published'} as ${version} (tag ${tag}).`,
);
