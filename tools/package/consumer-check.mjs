// Consumer fixture check (Story 1.14, AC5; ARC-053).
// Installs the packed core packages into a throw-away project outside the workspace, with a
// lockfile, and proves that it installs from that lockfile, compiles against the shipped
// declarations and runs against the shipped bundles.
//   node tools/package/build.mjs --pack && node tools/package/consumer-check.mjs
// Needs network access: the third-party runtime dependencies (for example drizzle-orm) and the
// fixture's own TypeScript come from the public npm registry. The @gatemind packages never do:
// they come from the tarballs.
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PACKAGES, SCOPE } from './packages.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const tarballDir = join(root, 'dist', 'tarballs');

if (!existsSync(tarballDir)) {
  console.error('FAIL: dist/tarballs does not exist. Run: node tools/package/build.mjs --pack');
  process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), 'gatemind-consumer-'));
const project = join(work, 'consumer');
cpSync(join(root, 'fixtures', 'consumer'), project, {
  recursive: true,
  filter: (source) => !/node_modules|[\\/]out([\\/]|$)/.test(source),
});

const manifestPath = join(project, 'package.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const tarballs = readdirSync(tarballDir).filter((f) => f.endsWith('.tgz'));
manifest.dependencies = {};
for (const pkg of PACKAGES) {
  const file = tarballs.find((f) => f.startsWith(`gatemind-${pkg.name}-`));
  if (file === undefined) {
    console.error(`FAIL: no tarball for ${SCOPE}/${pkg.name}`);
    process.exit(1);
  }
  manifest.dependencies[`${SCOPE}/${pkg.name}`] = `file:${join(tarballDir, file)}`;
}
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

function step(label, command, args) {
  const result = spawnSync(command, args, {
    cwd: project,
    encoding: 'utf8',
    env: { ...process.env, NO_UPDATE_NOTIFIER: '1' },
    maxBuffer: 20 * 1024 * 1024,
  });
  if (result.status !== 0) {
    console.error(`FAIL: ${label}\n${result.stdout}\n${result.stderr}`);
    rmSync(work, { recursive: true, force: true });
    process.exit(1);
  }
  console.log(`ok: ${label}`);
  return result.stdout;
}

step('npm install (writes the lockfile)', 'npm', [
  'install',
  '--ignore-scripts',
  '--no-audit',
  '--no-fund',
]);

// The lockfile must pin every package with an integrity hash (ADR 0002).
const lock = JSON.parse(readFileSync(join(project, 'package-lock.json'), 'utf8'));
const unpinned = Object.entries(lock.packages ?? {})
  .filter(([path]) => path !== '')
  .filter(([, entry]) => entry.integrity === undefined && entry.link !== true)
  .map(([path]) => path);
if (unpinned.length > 0) {
  console.error(
    `FAIL: lockfile entries without an integrity hash:\n${unpinned.map((p) => `  - ${p}`).join('\n')}`,
  );
  rmSync(work, { recursive: true, force: true });
  process.exit(1);
}
console.log(
  `ok: lockfile pins ${Object.keys(lock.packages).length - 1} packages with integrity hashes`,
);

rmSync(join(project, 'node_modules'), { recursive: true, force: true });
step('npm ci (installs from the lockfile only)', 'npm', [
  'ci',
  '--ignore-scripts',
  '--no-audit',
  '--no-fund',
]);
step('tsc build against the shipped declarations', 'npm', ['run', 'build']);

// Library checking on: third-party declarations (for example drizzle-orm) may have errors of their
// own under this compiler, which are not ours to fix. Errors inside a @gatemind package fail.
const strict = spawnSync(
  join(project, 'node_modules', '.bin', 'tsc'),
  ['-p', '.', '--noEmit', '--skipLibCheck', 'false'],
  { cwd: project, encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 },
);
const ours = `${strict.stdout}${strict.stderr}`
  .split('\n')
  .filter((line) => line.replaceAll('\\', '/').startsWith('node_modules/@gatemind/'));
if (ours.length > 0) {
  console.error(`FAIL: errors in the shipped declarations:\n${ours.join('\n')}`);
  rmSync(work, { recursive: true, force: true });
  process.exit(1);
}
console.log('ok: the shipped declarations compile with library checking on');
const output = step('run against the shipped bundles', 'npm', ['start', '--silent']);
console.log(output.trim());

rmSync(work, { recursive: true, force: true });
console.log(
  `OK: the consumer fixture installed ${PACKAGES.length} core packages from tarballs, built and ran.`,
);
