import { type InjectionKey, inject, ref } from 'vue';
import { type ApiClient, createApiClient } from './api/client';
import { type SessionStore, createSessionStore } from './session';

/** Everything the screens need from outside themselves, created once and handed down (Story 1.13). */
export interface Services {
  readonly api: ApiClient;
  readonly session: SessionStore;
  /** `undefined` until the server has been asked; then whether the first-run setup is pending. */
  readonly setupRequired: ReturnType<typeof ref<boolean | undefined>>;
  loadSetupStatus(): Promise<void>;
  /** Set by the router: called when a signed-in session is lost (expired, revoked elsewhere). */
  onSessionLost: (() => void) | undefined;
}

export const servicesKey: InjectionKey<Services> = Symbol('gatemind-services');

export function useServices(): Services {
  const services = inject(servicesKey);
  if (services === undefined) throw new Error('The dashboard services were not provided.');
  return services;
}

export function createServices(options: { fetchImpl?: typeof fetch } = {}): Services {
  const holder: { session?: SessionStore; services?: Services } = {};
  const api = createApiClient({
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    onUnauthenticated: () => {
      // Only a session that was signed in can be "lost"; a plain 401 while checking is not news.
      if (holder.session?.state.status !== 'signed_in') return;
      holder.session.markSignedOut();
      holder.services?.onSessionLost?.();
    },
  });
  const session = createSessionStore(api);
  holder.session = session;

  const setupRequired = ref<boolean | undefined>(undefined);
  const services: Services = {
    api,
    session,
    setupRequired,
    async loadSetupStatus() {
      const body = await api.get<{ setupRequired?: unknown }>('/v1/setup/status');
      if (typeof body.setupRequired !== 'boolean') throw new Error('Unreadable setup status.');
      setupRequired.value = body.setupRequired;
    },
    onSessionLost: undefined,
  };
  holder.services = services;
  return services;
}
