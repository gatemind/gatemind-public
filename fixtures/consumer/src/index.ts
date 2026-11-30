// A project outside the workspace that uses the core only through its installed packages
// (Story 1.14, AC5, ARC-053). It must compile against the shipped declarations and run against
// the shipped bundles. The check script also compiles it with library checking on and fails on any
// error inside the @gatemind packages.
import { existsSync } from 'node:fs';
import { join, sep } from 'node:path';
import * as audit from '@gatemind/audit';
import * as auth from '@gatemind/auth';
import * as composition from '@gatemind/composition';
import * as config from '@gatemind/config';
import * as database from '@gatemind/database';
import * as health from '@gatemind/health';
import * as ports from '@gatemind/ports';
import * as redisStore from '@gatemind/redis-store';
import * as secrets from '@gatemind/secrets';
import * as tenancy from '@gatemind/tenancy';
import * as types from '@gatemind/types';

// The declarations are used, not only imported, so that a broken .d.ts fails the build.
export type DatabaseHandle = database.Database;
export type OssRuntime = composition.OssRuntime;

const modules: Record<string, object> = {
  audit,
  auth,
  composition,
  config,
  database,
  health,
  ports,
  'redis-store': redisStore,
  secrets,
  tenancy,
  types,
};

const problems: string[] = [];

// Every published library has run-time exports; an empty module means the bundle lost them.
for (const [name, mod] of Object.entries(modules)) {
  if (Object.keys(mod).length === 0) {
    problems.push(`@gatemind/${name} exports nothing at run time`);
  }
}

// The migration folders ship inside the database package and are found from the bundled file
// (ARC-052).
for (const folder of [database.CORE_MIGRATIONS_FOLDER, database.AUDIT_MIGRATIONS_FOLDER]) {
  const inside = folder.includes(['node_modules', '@gatemind', 'database'].join(sep));
  if (!inside) problems.push(`migration folder is not inside the installed package: ${folder}`);
  if (!existsSync(join(folder, 'meta', '_journal.json'))) {
    problems.push(`migration folder has no journal: ${folder}`);
  }
}

if (problems.length > 0) {
  console.error(`FAIL:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  process.exit(1);
}
console.log(
  `OK: ${Object.keys(modules).length} core packages imported and used from outside the workspace.`,
);
