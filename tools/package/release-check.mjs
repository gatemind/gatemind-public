// Release workflow review (Story 1.14, AC1 and AC4; SEC-084, ARC-053). `npm run check:release`.
// AC4 says: no stored token secret, publish permissions only on the publish job, publish only
// from a tag on the default branch. This check reads .github/workflows/release.yml as text (like
// the other check:* tools, so it needs no YAML library) and fails on any rule that no longer
// holds. A proof at the end feeds deliberately broken copies of the real workflow to the same
// function and fails if any of them goes unseen, so the check cannot quietly stop working.
// Decision (product owner, 2026-12-01): the job's GITHUB_TOKEN meets AC4; it is short-lived and
// per job. D2a Option 1 (owner, 2026-12-01): the publish job also signs the tarballs with
// actions/attest, which needs id-token and attestations write; no other job may have them.
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const workflowPath = join(root, '.github', 'workflows', 'release.yml');

/** Splits the text under `jobs:` into { name: text } by the two-space job headers. */
function splitJobs(text) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l === 'jobs:');
  if (start < 0) return {};
  const jobs = {};
  let current;
  for (const line of lines.slice(start + 1)) {
    const header = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (header) {
      current = header[1];
      jobs[current] = '';
    } else if (current !== undefined) {
      jobs[current] += `${line}\n`;
    }
  }
  return jobs;
}

/** The text before `jobs:` (triggers, top-level permissions, concurrency). */
function header(text) {
  const index = text.split('\n').findIndex((l) => l === 'jobs:');
  return index < 0 ? text : text.split('\n').slice(0, index).join('\n');
}

/** Returns the list of rule violations found in one workflow text. */
export function checkWorkflow(text) {
  const problems = [];
  const top = header(text);
  const jobs = splitJobs(text);
  const code = text
    .split('\n')
    .filter((l) => !l.trim().startsWith('#'))
    .join('\n');

  // Triggers: pull requests and version tags only; never a branch push or a privileged trigger.
  if (/pull_request_target|workflow_run|workflow_dispatch|repository_dispatch/.test(code)) {
    problems.push('a privileged or manual trigger is present');
  }
  const on = /^on:\n([\s\S]*?)^\S/m.exec(`${top}\nx`)?.[1] ?? '';
  if (!/^ {2}pull_request:/m.test(on)) problems.push('no pull_request trigger (dry run)');
  if (!/^ {2}push:/m.test(on) || !/tags:/.test(on)) problems.push('no tag-push trigger');
  if (/branches:/.test(on)) problems.push('a branch push trigger is present');

  // Top-level permissions: read only.
  const topPerms = /^permissions:\n((?: {2}.*\n)+)/m.exec(`${top}\n`)?.[1] ?? '';
  if (topPerms.trim() !== 'contents: read') {
    problems.push(
      `top-level permissions must be exactly "contents: read", got "${topPerms.trim()}"`,
    );
  }

  // No stored secret: only the job token may be referenced.
  for (const match of code.matchAll(/secrets\.([A-Za-z0-9_]+)/g)) {
    if (match[1] !== 'GITHUB_TOKEN') problems.push(`stored secret referenced: secrets.${match[1]}`);
  }
  if (/\bsecrets:\s*inherit\b/.test(code)) problems.push('secrets: inherit is used');

  // Every action is pinned to a full commit hash.
  for (const match of code.matchAll(/uses:\s*(\S+)/g)) {
    const ref = match[1].split('@')[1] ?? '';
    if (!/^[0-9a-f]{40}$/.test(ref))
      problems.push(`action not pinned to a commit hash: ${match[1]}`);
  }
  // Checkouts keep no credentials in the git config.
  const checkouts = (code.match(/uses:\s*actions\/checkout@/g) ?? []).length;
  const noPersist = (code.match(/persist-credentials:\s*false/g) ?? []).length;
  if (checkouts !== noPersist) problems.push('a checkout does not set persist-credentials: false');

  // No raw npm publish anywhere: publishing goes through tools/package/publish.mjs only.
  if (/npm\s+publish/.test(code)) problems.push('npm publish is called directly');

  const names = Object.keys(jobs);
  for (const required of ['dry-run', 'verify-tag', 'publish']) {
    if (!names.includes(required)) problems.push(`job "${required}" is missing`);
  }
  for (const name of names) {
    const body = jobs[name];
    const isPublish = name === 'publish';
    // Write-level permissions only on the publish job.
    if (
      !isPublish &&
      /(?:id-token|attestations|packages|contents|actions|pull-requests):\s*write/.test(body)
    ) {
      problems.push(`job "${name}" has a write permission`);
    }
    if (!isPublish && /publish\.mjs/.test(body) && !/publish\.mjs[^\n]*--dry-run/.test(body)) {
      problems.push(`job "${name}" publishes without --dry-run`);
    }
    if (isPublish && /--dry-run/.test(body)) problems.push('the publish job runs a dry run');
  }

  const publish = jobs.publish ?? '';
  if (!/^\s+needs:\s*verify-tag\s*$/m.test(publish))
    problems.push('publish does not need verify-tag');
  if (!/^\s+if:.*refs\/tags\/v/m.test(publish))
    problems.push('publish is not limited to a version tag');
  if (!/^\s+if:.*github\.event_name == 'push'/m.test(publish)) {
    problems.push('publish is not limited to a push event');
  }
  if (!/publish\.mjs/.test(publish)) problems.push('the publish job does not publish');
  if (!/id-token:\s*write/.test(publish)) problems.push('the publish job lacks id-token: write');
  if (!/attestations:\s*write/.test(publish)) {
    problems.push('the publish job lacks attestations: write');
  }
  if (!/actions\/attest@[0-9a-f]{40}[\s\S]*subject-path:\s*dist\/tarballs\/\*\.tgz/.test(publish)) {
    problems.push('the publish job does not attest dist/tarballs/*.tgz');
  }
  if (publish.indexOf('actions/attest@') < publish.indexOf('publish.mjs')) {
    problems.push('the attestation step comes before the publish step');
  }
  if (!/packages:\s*write/.test(publish)) problems.push('the publish job lacks packages: write');

  const verify = jobs['verify-tag'] ?? '';
  for (const needle of ['verification.verified', 'object.type', 'compare/']) {
    if (!verify.includes(needle)) problems.push(`verify-tag no longer checks ${needle}`);
  }
  const dry = jobs['dry-run'] ?? '';
  if (!/^\s+if:.*pull_request/m.test(dry)) problems.push('dry-run is not limited to pull requests');
  if (!/publish\.mjs[^\n]*--dry-run/.test(dry))
    problems.push('dry-run does not run the publish dry run');
  return problems;
}

/** Deliberately broken copies of the real workflow. Each edit must change the text. */
function brokenVariants(good) {
  const edit = (name, from, to) => {
    if (!good.includes(from)) throw new Error(`proof setup is stale for "${name}": text not found`);
    return [name, good.replace(from, to)];
  };
  // Puts the attest step directly before the publish step (the wrong order).
  const reorder = (name, publishStep, attestStep) => {
    if (!good.includes(publishStep) || !good.includes(attestStep)) {
      throw new Error(`proof setup is stale for "${name}": text not found`);
    }
    return [name, good.replace(attestStep, '').replace(publishStep, attestStep + publishStep)];
  };
  return [
    edit('stored token secret', 'secrets.GITHUB_TOKEN', 'secrets.NPM_TOKEN'),
    edit(
      'top-level write permission',
      'permissions:\n  contents: read\n\nconcurrency',
      'permissions:\n  contents: write\n\nconcurrency',
    ),
    edit(
      'id-token on the dry run',
      '    timeout-minutes: 15\n    steps:\n      - uses: actions/checkout',
      '    timeout-minutes: 15\n    permissions:\n      id-token: write\n    steps:\n      - uses: actions/checkout',
    ),
    edit(
      'id-token at the top level',
      'permissions:\n  contents: read\n\nconcurrency',
      'permissions:\n  contents: read\n  id-token: write\n\nconcurrency',
    ),
    edit(
      'attestation step removed',
      '      - uses: actions/attest@1e69f48acb82d1966a394da916b4c1698aa569d6 # v4.2.2\n        with:\n          subject-path: dist/tarballs/*.tgz\n',
      '',
    ),
    edit(
      'attestation action not pinned',
      'actions/attest@1e69f48acb82d1966a394da916b4c1698aa569d6 # v4.2.2',
      'actions/attest@v4',
    ),
    edit('attestations write removed from the publish job', '      attestations: write\n', ''),
    reorder(
      'attestation step before the publish step',
      '      - run: node tools/package/publish.mjs --version "$VERSION"\n        env:\n          NODE_AUTH_TOKEN: ${{ secrets.GITHUB_TOKEN }}\n',
      '      - uses: actions/attest@1e69f48acb82d1966a394da916b4c1698aa569d6 # v4.2.2\n        with:\n          subject-path: dist/tarballs/*.tgz\n',
    ),
    edit(
      'packages write on the dry run',
      '    timeout-minutes: 15\n    steps:\n      - uses: actions/checkout',
      '    timeout-minutes: 15\n    permissions:\n      packages: write\n    steps:\n      - uses: actions/checkout',
    ),
    edit('publish without verify-tag', '    needs: verify-tag\n', ''),
    edit(
      'publish on every push event',
      "    if: github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')\n    runs-on: ubuntu-latest\n    timeout-minutes: 20",
      '    runs-on: ubuntu-latest\n    timeout-minutes: 20',
    ),
    edit(
      'branch push trigger',
      "  push:\n    tags: ['v[0-9]+.[0-9]+.[0-9]+*']",
      "  push:\n    branches: [main]\n    tags: ['v[0-9]+.[0-9]+.[0-9]+*']",
    ),
    edit('manual trigger', 'on:\n  pull_request:', 'on:\n  workflow_dispatch:\n  pull_request:'),
    edit(
      'unpinned action',
      'actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0\n        with:\n          node-version-file: .nvmrc\n          cache: npm\n          registry-url',
      'actions/setup-node@v7\n        with:\n          node-version-file: .nvmrc\n          cache: npm\n          registry-url',
    ),
    edit(
      'checkout keeps credentials',
      '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n        with:\n          persist-credentials: false\n      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0\n        with:\n          node-version-file: .nvmrc\n          cache: npm\n          registry-url',
      '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0\n        with:\n          node-version-file: .nvmrc\n          cache: npm\n          registry-url',
    ),
    edit(
      'dry run uploads',
      'publish.mjs --version 0.0.0-dryrun.0 --dry-run',
      'publish.mjs --version 0.0.0-dryrun.0',
    ),
    edit(
      'direct npm publish',
      'node tools/package/publish.mjs --version "$VERSION"\n',
      'npm publish dist/tarballs/*.tgz\n',
    ),
    edit('signature check removed', 'verification.verified', 'verification.reason'),
    edit('default-branch check removed', 'compare/', 'commits/'),
    edit(
      'publish job removed from the tag gate',
      "    if: github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')\n    runs-on: ubuntu-latest\n    timeout-minutes: 20",
      "    if: github.event_name == 'push'\n    runs-on: ubuntu-latest\n    timeout-minutes: 20",
    ),
  ];
}

const good = readFileSync(workflowPath, 'utf8');

const variants = brokenVariants(good);
const missed = variants.filter(([, text]) => checkWorkflow(text).length === 0).map(([n]) => n);
if (missed.length > 0) {
  console.error(`FAIL: broken variants not caught:\n${missed.map((n) => `  - ${n}`).join('\n')}`);
  process.exit(1);
}
for (const [name, text] of variants) {
  console.log(`  caught "${name}": ${checkWorkflow(text)[0]}`);
}
console.log(`ok: all ${variants.length} broken variants of the release workflow were caught`);

const problems = checkWorkflow(good);
if (problems.length > 0) {
  console.error(
    `FAIL: .github/workflows/release.yml:\n${problems.map((p) => `  - ${p}`).join('\n')}`,
  );
  process.exit(1);
}
console.log(
  'OK: release workflow: dry run on pull requests, publish and attest only from a verified tag, no stored secret, OIDC grant on the publish job only.',
);
