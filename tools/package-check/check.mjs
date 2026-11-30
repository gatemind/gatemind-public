// Package content check (Story 1.14, AC2; ARC-006, ARC-057, LIC-004).
// The published packages must contain no ee code, no private path, no secret and no source map.
//   1. Proof of detection: each deliberately broken package below must be caught and the clean
//      control must pass (the same style as the other checks in tools/).
//   2. The real tarballs in dist/tarballs (made by `node tools/package/build.mjs --pack`) are
//      unpacked and checked: a file allowlist, the text of every file, and the package.json.
// Exit code 0 means every tarball is clean and every broken variant was caught.
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PACKAGES, SCOPE } from '../package/packages.mjs';
import { forbiddenPathPattern, forbiddenWords } from '../shared/oss-denylist.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const tarballDir = join(root, 'dist', 'tarballs');
const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const TEXT = /\.(js|json|sql|md|txt|ts)$/;

// Patterns are assembled from pieces so that this file does not look like a leaked secret itself.
const privatePath =
  /(?:\/Users\/|\/home\/|\/private\/var\/|\/root\/|[A-Za-z]:\\+Users\\+|file:\/\/\/)/;
const secretPatterns = [
  [new RegExp('-----BEGIN [A-Z ]*' + 'PRIVATE KEY-----'), 'private key block'],
  [/\bghp_[A-Za-z0-9]{36}\b/, 'GitHub token'],
  [/\bnpm_[A-Za-z0-9]{36}\b/, 'npm token'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'cloud access key id'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, 'chat token'],
  [/\bsk-[A-Za-z0-9]{32,}/, 'API key'],
  [/_authToken\s*=/, 'registry auth token line'],
];

function listFiles(dir) {
  const out = [];
  (function walk(current) {
    for (const name of readdirSync(current)) {
      const full = join(current, name);
      if (statSync(full).isDirectory()) walk(full);
      else
        out.push(
          full
            .slice(dir.length + 1)
            .split('\\')
            .join('/'),
        );
    }
  })(dir);
  return out.sort();
}

/** Problems found in one unpacked package folder. */
export function checkPackageDir(dir, { name, folders }) {
  const problems = [];
  const allowed = [
    /^package\.json$/,
    /^dist\/.+\.js$/,
    /^dist\/.+\.d\.ts$/,
    ...folders.map((f) => new RegExp(`^${f}/.+\\.(sql|json)$`)),
  ];

  for (const rel of listFiles(dir)) {
    const base = rel.split('/').pop();
    if (/\.map$/.test(rel)) problems.push(`${rel}: source map file`);
    else if (/\.(ts|tsx|vue|mts|cts)$/.test(rel) && !/\.d\.ts$/.test(rel))
      problems.push(`${rel}: TypeScript source file`);
    else if (/^\.env/.test(base) || base === '.npmrc')
      problems.push(`${rel}: environment or registry credential file`);
    else if (/\.(pem|key|p12|pfx)$/.test(rel)) problems.push(`${rel}: key file`);
    else if (!allowed.some((pattern) => pattern.test(rel)))
      problems.push(`${rel}: file outside the allowlist`);

    if (!TEXT.test(rel)) continue;
    const lines = readFileSync(join(dir, rel), 'utf8').split('\n');
    lines.forEach((line, index) => {
      const at = `${rel}:${index + 1}`;
      if (/sourceMappingURL=/.test(line)) problems.push(`${at}: source map reference`);
      if (privatePath.test(line)) problems.push(`${at}: absolute or private path`);
      if (forbiddenPathPattern.test(line)) problems.push(`${at}: points at ee code`);
      if (forbiddenWords.test(line)) problems.push(`${at}: forbidden naming (ARC-057)`);
      for (const [pattern, label] of secretPatterns) {
        if (pattern.test(line)) problems.push(`${at}: looks like a secret (${label})`);
      }
    });
  }

  const manifestPath = join(dir, 'package.json');
  if (!existsSync(manifestPath)) {
    problems.push('package.json: missing');
    return problems;
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    problems.push('package.json: not valid JSON');
    return problems;
  }
  if (manifest.name !== name) problems.push(`package.json: name is ${manifest.name}, not ${name}`);
  if (!SEMVER.test(manifest.version ?? '')) problems.push('package.json: version is not semver');
  if (manifest.license !== 'UNLICENSED')
    problems.push('package.json: license must stay UNLICENSED until counsel reports (LIC-009)');
  for (const field of ['scripts', 'bin', 'gypfile']) {
    if (manifest[field] !== undefined) problems.push(`package.json: "${field}" is not allowed`);
  }
  if (!Array.isArray(manifest.files)) problems.push('package.json: "files" allowlist is missing');
  if (manifest.exports === undefined) problems.push('package.json: "exports" is missing');
  for (const [dep, spec] of Object.entries(manifest.dependencies ?? {})) {
    if (!SEMVER.test(spec))
      problems.push(`package.json: dependency ${dep} is not an exact version`);
  }
  return problems;
}

// 1. Proof of detection ---------------------------------------------------------------------
const scratch = mkdtempSync(join(tmpdir(), 'gatemind-package-check-'));

function put(dir, rel, text) {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

function cleanPackage(name) {
  const dir = join(scratch, name);
  put(
    dir,
    'package.json',
    JSON.stringify({
      name: `${SCOPE}/demo`,
      version: '1.2.3',
      license: 'UNLICENSED',
      type: 'module',
      exports: { '.': './dist/index.js' },
      files: ['dist'],
      dependencies: { '@gatemind/ports': '1.2.3' },
    }),
  );
  put(dir, 'dist/index.js', 'export const a = 1;\n// Users sign in with a password.\n');
  put(dir, 'dist/index.d.ts', 'export declare const a = 1;\n');
  return dir;
}

const manifestWith = (change) => (dir) => {
  const file = join(dir, 'package.json');
  put(
    dir,
    'package.json',
    JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...change }),
  );
};

const variants = {
  'source map file': (dir) => put(dir, 'dist/index.js.map', '{}'),
  'source map reference': (dir) =>
    put(dir, 'dist/index.js', 'export const a = 1;\n//# sourceMappingURL=index.js.map\n'),
  'TypeScript source file': (dir) => put(dir, 'dist/src/index.ts', 'export const a = 1;\n'),
  'absolute or private path': (dir) =>
    put(dir, 'dist/index.js', "export const p = '/Users/someone/work/gatemind';\n"),
  'private path': (dir) =>
    put(dir, 'dist/index.js', "export const p = 'C:\\\\Users\\\\someone\\\\work';\n"),
  'points at ee code': (dir) =>
    put(dir, 'dist/index.js', "import '../../libs/ee/billing/index.js';\n"),
  'forbidden naming (ARC-057)': (dir) =>
    put(dir, 'dist/index.js', `export const t = '${['enter', 'prise'].join('')} plan';\n`),
  'environment or registry credential file': (dir) => put(dir, '.env', 'A=1\n'),
  'registry credential file': (dir) => put(dir, '.npmrc', 'registry=https://example.invalid/\n'),
  'private key block': (dir) =>
    put(dir, 'dist/index.js', `const k = '-----BEGIN ${'PRIVATE'} KEY-----';\n`),
  'GitHub token': (dir) => put(dir, 'dist/index.js', `const t = 'ghp_${'a'.repeat(36)}';\n`),
  'file outside the allowlist': (dir) => put(dir, 'dist/notes.txt', 'draft\n'),
  'outside the allowlist': (dir) => put(dir, 'migrations/0000.sql', 'select 1;\n'),
  '"scripts" is not allowed': manifestWith({ scripts: { postinstall: 'node x.js' } }),
  'not an exact version': manifestWith({ dependencies: { 'left-pad': '^1.0.0' } }),
  'dependency @gatemind/ports is not an exact version': manifestWith({
    dependencies: { '@gatemind/ports': 'file:../ports' },
  }),
  'license must stay UNLICENSED': manifestWith({ license: 'MIT' }),
  'name is': manifestWith({ name: '@gatemind/other' }),
};

const options = { name: `${SCOPE}/demo`, folders: [] };
const proofProblems = [];
const control = checkPackageDir(cleanPackage('control'), options);
if (control.length > 0) proofProblems.push(`the clean control was flagged: ${control.join('; ')}`);
for (const [expected, mutate] of Object.entries(variants)) {
  const dir = cleanPackage(`variant-${Object.keys(variants).indexOf(expected)}`);
  mutate(dir);
  const found = checkPackageDir(dir, options);
  if (!found.some((problem) => problem.includes(expected))) {
    proofProblems.push(`not caught: ${expected}`);
  }
}
rmSync(scratch, { recursive: true, force: true });

if (proofProblems.length > 0) {
  console.error(
    'FAIL: the package check misses broken packages:\n' +
      proofProblems.map((p) => `  - ${p}`).join('\n'),
  );
  process.exit(1);
}
console.log(
  `OK: the package check caught all ${Object.keys(variants).length} broken variants and passed the clean control.`,
);

// 2. The real tarballs ----------------------------------------------------------------------
if (!existsSync(tarballDir)) {
  console.error('FAIL: dist/tarballs does not exist. Run: node tools/package/build.mjs --pack');
  process.exit(1);
}
const unpacked = mkdtempSync(join(tmpdir(), 'gatemind-tarballs-'));
const realProblems = [];
for (const pkg of PACKAGES) {
  const file = readdirSync(tarballDir).find(
    (f) => f.startsWith(`gatemind-${pkg.name}-`) && f.endsWith('.tgz'),
  );
  if (file === undefined) {
    realProblems.push(`${SCOPE}/${pkg.name}: no tarball found`);
    continue;
  }
  const target = join(unpacked, pkg.name);
  mkdirSync(target, { recursive: true });
  const result = spawnSync('tar', ['-xzf', join(tarballDir, file), '-C', target], {
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    realProblems.push(`${file}: cannot be unpacked (${result.stderr.trim()})`);
    continue;
  }
  for (const problem of checkPackageDir(join(target, 'package'), {
    name: `${SCOPE}/${pkg.name}`,
    folders: pkg.folders,
  })) {
    realProblems.push(`${SCOPE}/${pkg.name}: ${problem}`);
  }
}
const expectedCount = PACKAGES.length;
const tarballCount = readdirSync(tarballDir).filter((f) => f.endsWith('.tgz')).length;
if (tarballCount !== expectedCount) {
  realProblems.push(`expected ${expectedCount} tarballs, found ${tarballCount}`);
}
rmSync(unpacked, { recursive: true, force: true });

if (realProblems.length > 0) {
  console.error(
    'FAIL: the packages are not clean:\n' + realProblems.map((p) => `  - ${p}`).join('\n'),
  );
  process.exit(1);
}
console.log(
  `OK: ${expectedCount} tarballs contain only allowed files and no ee code, private path, secret or source map.`,
);
