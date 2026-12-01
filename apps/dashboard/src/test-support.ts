import { type VueWrapper, flushPromises, mount } from '@vue/test-utils';
import { afterEach } from 'vitest';
import { createMemoryHistory } from 'vue-router';
import App from './App.vue';
import { createAppRouter } from './router';
import { createServices, servicesKey } from './services';

// Test helpers for the dashboard specs (Story 1.13). A fake `fetch` stands in for the server so a
// screen can be driven through its real router, services and API client without a network.

export interface FakeReply {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}
export interface FakeCall {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}
export type FakeRoutes = Record<string, FakeReply | ((call: FakeCall) => FakeReply)>;

export function fakeFetch(routes: FakeRoutes): { fetchImpl: typeof fetch; calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: FakeCall = {
      method: init?.method ?? 'GET',
      path: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const route = routes[`${call.method} ${call.path}`];
    const reply: FakeReply =
      route === undefined
        ? { status: 404, body: { error: 'not_found' } }
        : typeof route === 'function'
          ? route(call)
          : route;
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
      status: reply.status,
      headers: { 'content-type': 'application/json', ...reply.headers },
    });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

// The router loads each screen on first use. Loading them all once up front keeps a test from
// racing the first import, so "after one tick the new screen is shown" holds for every test.
// The load starts on the first `openApp` call, not when this module is imported: a spec that only
// uses `fakeFetch` must not leave imports running after its environment is torn down (CI failed
// with EnvironmentTeardownError on a slower runner, Story 1.14 push).
let preloaded: Promise<unknown> | undefined;
function preloadScreens(): Promise<unknown> {
  preloaded ??= Promise.all([
    import('./views/SetupView.vue'),
    import('./views/SignInView.vue'),
    import('./views/UnavailableView.vue'),
    import('./views/NotFoundView.vue'),
    import('./views/AccountView.vue'),
    import('./views/UsersView.vue'),
  ]);
  return preloaded;
}

const mounted: VueWrapper[] = [];
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
});

/** Mounts the whole app at a path, with its real router, services and API client. */
export async function openApp(routes: FakeRoutes, path: string) {
  await preloadScreens();
  const { fetchImpl, calls } = fakeFetch(routes);
  const services = createServices({ fetchImpl });
  const router = createAppRouter(services, createMemoryHistory());
  await router.push(path);
  await router.isReady();
  const wrapper = mount(App, {
    attachTo: document.body,
    global: { plugins: [router], provide: { [servicesKey as symbol]: services } },
  });
  mounted.push(wrapper);
  await flushPromises();
  return { wrapper, router, services, calls };
}

/** Types into the input whose label has this text. */
export async function fill(wrapper: VueWrapper, label: string, value: string): Promise<void> {
  const labelElement = wrapper.findAll('label').find((element) => element.text() === label);
  if (labelElement === undefined) throw new Error(`No field labelled "${label}".`);
  await wrapper.get(`#${CSS.escape(labelElement.attributes('for') ?? '')}`).setValue(value);
}

export async function press(wrapper: VueWrapper, text: string): Promise<void> {
  const button = wrapper.findAll('button').find((element) => element.text() === text);
  if (button === undefined) throw new Error(`No button "${text}".`);
  await button.trigger('click');
  await flushPromises();
}

export async function submitForm(wrapper: VueWrapper): Promise<void> {
  await wrapper.get('form').trigger('submit');
  await flushPromises();
}

export const SETUP_DONE: FakeRoutes = {
  'GET /v1/setup/status': { status: 200, body: { setupRequired: false } },
};
export const SETUP_PENDING: FakeRoutes = {
  'GET /v1/setup/status': { status: 200, body: { setupRequired: true } },
};
export const SIGNED_OUT: FakeRoutes = {
  ...SETUP_DONE,
  'GET /v1/session': { status: 401, body: { error: 'unauthenticated' } },
};
export function signedInAs(role: string, userId = 'u1'): FakeRoutes {
  return {
    ...SETUP_DONE,
    'GET /v1/session': { status: 200, body: { userId, role, csrfToken: 'csrf-1' } },
    'GET /v1/account/totp': {
      status: 200,
      body: { enabled: false, pending: false, backupCodesRemaining: 0 },
    },
    'GET /v1/account/sessions': { status: 200, body: { sessions: [] } },
  };
}
