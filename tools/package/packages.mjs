// Which core libraries are built as installable packages (Story 1.14, ARC-053).
// [DECIDED] list (Story 1.14, decision D3, product owner, 2026-12-01): only what the private
// workspace is expected to import. `ui` and `tenancy-testing` stay out until something imports
// them. Changing this list needs the product owner's confirmation.
// `folders` are directories that the library reads at run time; they are copied into the package
// root (the migration folders are found there by `findMigrationsFolder`, ARC-052).
export const PACKAGES = [
  { name: 'types', dir: 'libs/shared/types', folders: [] },
  { name: 'ports', dir: 'libs/core/ports', folders: [] },
  { name: 'config', dir: 'libs/core/config', folders: [] },
  { name: 'tenancy', dir: 'libs/core/tenancy', folders: [] },
  { name: 'secrets', dir: 'libs/core/secrets', folders: [] },
  { name: 'auth', dir: 'libs/core/auth', folders: [] },
  { name: 'audit', dir: 'libs/core/audit', folders: [] },
  { name: 'database', dir: 'libs/core/database', folders: ['migrations', 'audit-migrations'] },
  { name: 'redis-store', dir: 'libs/core/redis-store', folders: [] },
  { name: 'health', dir: 'libs/core/health', folders: [] },
  { name: 'composition', dir: 'libs/core/composition', folders: [] },
];

export const SCOPE = '@gatemind';

// Where the packages are published (Story 1.14, decision D1: GitHub Packages, private) and the
// repository they are linked to. GitHub Packages ties a package to a repository through the
// `repository` field. Story 8.x re-points this identity to the final repository.
export const REGISTRY = 'https://npm.pkg.github.com';
export const REPOSITORY_URL = 'git+https://github.com/gatemind/gatemind-public.git';
