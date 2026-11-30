// Builds the core libraries as installable packages (Story 1.14, ARC-053, ADR 0002).
//   node tools/package/build.mjs [--version X.Y.Z] [--pack] [--publishable]
// Output (dist is ignored by git):
//   dist/packages/<name>/   package.json, dist/index.js (one bundled ES module), dist/**/*.d.ts,
//                           and the run-time folders a library needs (database migrations)
//   dist/tarballs/          one .tgz per package when --pack is given
// Rules:
//   - one lockstep version for every package (D5 [PROPOSED]); default is the root package.json
//     version, or GATEMIND_VERSION, or --version
//   - other @gatemind packages and the workspace's runtime dependencies stay external and are
//     written into `dependencies` with the same exact version the workspace pins
//   - no source maps, no TypeScript sources, no test files
//   - packages are marked `private: true` unless --publishable is given, so that nothing can be
//     published by accident before decisions D1 and D4 are made. The publish job (AC1) will pass it.
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { PACKAGES, REGISTRY, REPOSITORY_URL, SCOPE } from './packages.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const outRoot = resolve(root, 'dist', 'packages');
const tarballDir = resolve(root, 'dist', 'tarballs');
const typesDir = join(outRoot, '.types');
const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

const args = process.argv.slice(2);
const pack = args.includes('--pack');
const publishable = args.includes('--publishable');
const versionFlag = args.indexOf('--version');
const rootPackage = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const version =
  (versionFlag >= 0 ? args[versionFlag + 1] : undefined) ??
  process.env.GATEMIND_VERSION ??
  rootPackage.version;
if (!SEMVER.test(version)) {
  console.error(`FAIL: "${version}" is not a semver version.`);
  process.exit(1);
}

const workspaceDeps = rootPackage.dependencies ?? {};
const internalNames = new Map(PACKAGES.map((p) => [`${SCOPE}/${p.name}`, p]));
const builtins = new Set(builtinModules);

/** Package name of an import specifier, or undefined for relative paths and Node built-ins. */
function packageOf(specifier) {
  if (specifier.startsWith('.') || specifier.startsWith('/')) return undefined;
  if (specifier.startsWith('node:')) return undefined;
  const parts = specifier.split('/');
  const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  return builtins.has(name) ? undefined : name;
}

function specifiersIn(text) {
  const found = new Set();
  const pattern = /(?:\bfrom|\bimport)\s*\(?\s*['"]([^'"]+)['"]/g;
  for (const match of text.matchAll(pattern)) found.add(match[1]);
  return found;
}

function walk(dir, visit) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, visit);
    else visit(full);
  }
}

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, { cwd: root, encoding: 'utf8', ...options });
  if (result.status !== 0) {
    console.error(`FAIL: ${command} ${commandArgs.join(' ')}\n${result.stdout}\n${result.stderr}`);
    process.exit(1);
  }
  return result.stdout;
}

rmSync(outRoot, { recursive: true, force: true });
rmSync(tarballDir, { recursive: true, force: true });
mkdirSync(outRoot, { recursive: true });

// 1. Declarations for every package in one TypeScript program, so that imports between the
// libraries resolve through the workspace paths and the emitted files keep the package specifiers.
const declarationConfig = join(outRoot, 'tsconfig.declarations.json');
writeFileSync(
  declarationConfig,
  JSON.stringify(
    {
      extends: '../../tsconfig.base.json',
      compilerOptions: {
        types: ['node'],
        rootDir: '../..',
        outDir: './.types',
        noEmit: false,
        declaration: true,
        emitDeclarationOnly: true,
        sourceMap: false,
        declarationMap: false,
      },
      files: PACKAGES.map((p) => `../../${p.dir}/src/index.ts`),
    },
    null,
    2,
  ),
);
run(process.execPath, [
  join(root, 'node_modules', 'typescript', 'bin', 'tsc'),
  '-p',
  declarationConfig,
]);

const external = [
  `${SCOPE}/*`,
  ...Object.keys(workspaceDeps).flatMap((name) => [name, `${name}/*`]),
];

const problems = [];
const built = [];

for (const pkg of PACKAGES) {
  const pkgName = `${SCOPE}/${pkg.name}`;
  const pkgDir = join(outRoot, pkg.name);
  const distDir = join(pkgDir, 'dist');
  mkdirSync(distDir, { recursive: true });

  // 2. One bundled ES module per library.
  const result = await build({
    absWorkingDir: root,
    entryPoints: [join(pkg.dir, 'src', 'index.ts')],
    outfile: join(distDir, 'index.js'),
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    tsconfig: 'tsconfig.base.json',
    external,
    sourcemap: false,
    legalComments: 'none',
    metafile: true,
    logLevel: 'warning',
  });

  // 3. Declarations of this library only (the program above also emitted the others).
  const declared = join(typesDir, pkg.dir, 'src');
  cpSync(declared, distDir, {
    recursive: true,
    filter: (source) => statSync(source).isDirectory() || /\.d\.ts$/.test(source),
  });

  // 4. Run-time folders next to the package.
  for (const folder of pkg.folders) {
    const from = join(root, pkg.dir, folder);
    if (!existsSync(from)) problems.push(`${pkgName}: run-time folder ${folder} does not exist`);
    else cpSync(from, join(pkgDir, folder), { recursive: true });
  }

  // 5. Dependencies: everything the bundle and the declarations import that is not bundled in.
  const wanted = new Set();
  for (const output of Object.values(result.metafile.outputs)) {
    for (const imported of output.imports) {
      if (imported.external) wanted.add(imported.path);
    }
  }
  walk(distDir, (file) => {
    if (file.endsWith('.d.ts')) {
      for (const specifier of specifiersIn(readFileSync(file, 'utf8'))) wanted.add(specifier);
    }
  });
  const dependencies = {};
  for (const specifier of wanted) {
    const name = packageOf(specifier);
    if (name === undefined || name === pkgName) continue;
    if (name.startsWith(`${SCOPE}/`)) {
      if (!internalNames.has(name)) {
        problems.push(`${pkgName}: imports ${name}, which is not in the published package list`);
      } else {
        dependencies[name] = version;
      }
    } else if (workspaceDeps[name] !== undefined) {
      dependencies[name] = workspaceDeps[name];
    } else {
      problems.push(
        `${pkgName}: imports ${name}, which is not a runtime dependency of the workspace (package.json "dependencies")`,
      );
    }
  }

  const manifest = {
    name: pkgName,
    version,
    description: `Gatemind core library "${pkg.name}". All rights reserved, license pending.`,
    license: 'UNLICENSED',
    private: !publishable,
    type: 'module',
    main: './dist/index.js',
    types: './dist/index.d.ts',
    exports: {
      '.': { types: './dist/index.d.ts', default: './dist/index.js' },
      './package.json': './package.json',
    },
    files: ['dist', ...pkg.folders],
    engines: { node: '>=22' },
    repository: { type: 'git', url: REPOSITORY_URL },
    publishConfig: { registry: REGISTRY, access: 'restricted' },
    dependencies: Object.fromEntries(
      Object.entries(dependencies).sort(([a], [b]) => a.localeCompare(b)),
    ),
  };
  writeFileSync(join(pkgDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  built.push({ name: pkgName, dir: pkgDir, dependencies: Object.keys(dependencies) });
}

rmSync(typesDir, { recursive: true, force: true });
rmSync(declarationConfig, { force: true });

if (problems.length > 0) {
  console.error(
    'FAIL: the packages cannot be built:\n' + problems.map((p) => `  - ${p}`).join('\n'),
  );
  process.exit(1);
}

if (pack) {
  mkdirSync(tarballDir, { recursive: true });
  for (const item of built) {
    run('npm', ['pack', '--ignore-scripts', '--pack-destination', tarballDir, item.dir], {
      env: { ...process.env, NO_UPDATE_NOTIFIER: '1' },
    });
  }
}

for (const item of built) {
  const deps = item.dependencies.length > 0 ? ` (depends on ${item.dependencies.join(', ')})` : '';
  console.log(`built ${item.name}@${version}${deps}`);
}
console.log(
  `OK: ${built.length} packages in ${relative(root, outRoot)}${pack ? `, tarballs in ${relative(root, tarballDir)}` : ''}.` +
    (publishable ? '' : ' Marked private: they cannot be published.'),
);
