import type { Role } from './roles';

/**
 * Who may call an endpoint. Every endpoint must declare one of these. An endpoint that declares
 * nothing is denied by default (Story 1.11): `declareRoute` refuses it, so a new route cannot be
 * registered by accident.
 */
export type RouteAccess =
  { readonly kind: 'public' } | { readonly kind: 'roles'; readonly roles: readonly Role[] };

export interface RouteDeclaration {
  readonly method: string;
  readonly path: string;
  readonly access?: RouteAccess;
}

export interface DeclaredRoute extends RouteDeclaration {
  readonly access: RouteAccess;
}

export class UndeclaredAccessError extends Error {
  constructor(method: string, path: string) {
    super(`${method} ${path} declares no access; it is denied by default`);
    this.name = 'UndeclaredAccessError';
  }
}

/** Validates a route declaration. Throws when access is missing or names no role. */
export function declareRoute(route: RouteDeclaration): DeclaredRoute {
  if (route.access === undefined) throw new UndeclaredAccessError(route.method, route.path);
  if (route.access.kind === 'roles' && route.access.roles.length === 0) {
    throw new UndeclaredAccessError(route.method, route.path);
  }
  return route as DeclaredRoute;
}

export type AccessDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: 'not_authenticated' | 'forbidden' };

/** Decides whether an actor (`undefined` when no valid session) may call a declared route. */
export function decideAccess(
  route: DeclaredRoute,
  actor: { readonly role: Role } | undefined,
): AccessDecision {
  if (route.access.kind === 'public') return { allowed: true };
  if (actor === undefined) return { allowed: false, reason: 'not_authenticated' };
  return route.access.roles.includes(actor.role)
    ? { allowed: true }
    : { allowed: false, reason: 'forbidden' };
}
