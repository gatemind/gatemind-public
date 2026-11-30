import {
  type RouterHistory,
  type RouteRecordRaw,
  createRouter,
  createWebHistory,
} from 'vue-router';
import { type Role } from './session';
import { type Services } from './services';

declare module 'vue-router' {
  interface RouteMeta {
    /** Reachable without signing in. */
    public?: boolean;
    /** Only these roles see the screen. The server enforces the same rule on its API. */
    roles?: readonly Role[];
  }
}

const routes: RouteRecordRaw[] = [
  { path: '/', redirect: { name: 'account' } },
  {
    path: '/setup',
    name: 'setup',
    component: () => import('./views/SetupView.vue'),
    meta: { public: true },
  },
  {
    path: '/sign-in',
    name: 'sign-in',
    component: () => import('./views/SignInView.vue'),
    meta: { public: true },
  },
  {
    path: '/unavailable',
    name: 'unavailable',
    component: () => import('./views/UnavailableView.vue'),
    meta: { public: true },
  },
  { path: '/account', name: 'account', component: () => import('./views/AccountView.vue') },
  {
    path: '/users',
    name: 'users',
    component: () => import('./views/UsersView.vue'),
    meta: { roles: ['owner', 'admin'] },
  },
  {
    path: '/:rest(.*)*',
    name: 'not-found',
    component: () => import('./views/NotFoundView.vue'),
    meta: { public: true },
  },
];

/**
 * The router decides which screen is shown; the server decides what is allowed (guardrail 13,
 * ARC-006). Order: first-run setup, then sign-in, then the role. A failed status check goes to the
 * "unavailable" screen rather than showing a screen that might be wrong.
 */
export function createAppRouter(services: Services, history: RouterHistory = createWebHistory()) {
  const router = createRouter({ history, routes });

  router.beforeEach(async (to) => {
    try {
      if (services.setupRequired.value === undefined) await services.loadSetupStatus();
      if (services.setupRequired.value === true) {
        return to.name === 'setup' ? true : { name: 'setup' };
      }
      if (to.name === 'setup') return { name: 'sign-in' };
      if (services.session.state.status === 'unknown') await services.session.refresh();
    } catch {
      return to.name === 'unavailable' ? true : { name: 'unavailable' };
    }

    const { status, role } = services.session.state;
    if (to.name === 'unavailable') return { name: 'account' };
    if (to.name === 'sign-in' && status === 'signed_in') return { name: 'account' };
    if (to.meta.public === true) return true;
    if (status !== 'signed_in') return { name: 'sign-in' };
    if (to.meta.roles !== undefined && (role === undefined || !to.meta.roles.includes(role))) {
      return { name: 'account' };
    }
    return true;
  });

  services.onSessionLost = () => {
    void router.replace({ name: 'sign-in', query: { expired: '1' } });
  };
  return router;
}
