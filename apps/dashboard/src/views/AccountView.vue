<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { UiAlert, UiButton, UiField, UiOneTimeSecret, UiQrCode } from '@gatemind/ui';
import { ApiError } from '../api/client';
import { describeFailure, formatDateTime } from '../messages';
import { useServices } from '../services';

// Account security (FR-3): two-step verification and the caller's own sessions. Every secret the
// server shows once (the setup key, the backup codes) lives in a ref only until the person says
// they saved it, is drawn as text or an SVG, and is never written to storage or logged.
const { api, session } = useServices();
const router = useRouter();

interface TotpStatus {
  enabled: boolean;
  pending: boolean;
  backupCodesRemaining: number;
}
interface SessionEntry {
  id: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  current: boolean;
}

const totp = ref<TotpStatus | undefined>();
const sessions = ref<SessionEntry[]>([]);
const enrolment = ref<{ secret: string; otpauthUri: string } | undefined>();
const backupCodes = ref<string[]>([]);
const confirmCode = ref('');
const disableCode = ref('');
const regenerateCode = ref('');
const busy = ref(false);
const failure = ref<string | undefined>();
const notice = ref<string | undefined>();

async function load(): Promise<void> {
  try {
    const [status, list] = await Promise.all([
      api.get<TotpStatus>('/v1/account/totp'),
      api.get<{ sessions: SessionEntry[] }>('/v1/account/sessions'),
    ]);
    totp.value = status;
    sessions.value = list.sessions;
  } catch (error) {
    failure.value = describeFailure(error);
  }
}

/** Runs one action: clears the old messages, shows `busy`, and turns a failure into a sentence. */
async function act(action: () => Promise<void>, invalid?: string): Promise<void> {
  busy.value = true;
  failure.value = undefined;
  notice.value = undefined;
  try {
    await action();
  } catch (error) {
    failure.value =
      invalid !== undefined && error instanceof ApiError && error.code === 'invalid_code'
        ? invalid
        : describeFailure(error);
  } finally {
    confirmCode.value = '';
    disableCode.value = '';
    regenerateCode.value = '';
    busy.value = false;
  }
}

const beginEnrolment = (): Promise<void> =>
  act(async () => {
    enrolment.value = await api.post('/v1/account/totp');
  });

const cancelEnrolment = (): void => {
  enrolment.value = undefined;
  confirmCode.value = '';
};

const confirmEnrolment = (): Promise<void> =>
  act(async () => {
    const result = await api.post<{ backupCodes: string[] }>('/v1/account/totp/confirm', {
      code: confirmCode.value,
    });
    enrolment.value = undefined;
    backupCodes.value = result.backupCodes;
    await load();
  }, 'That code was not accepted. Check the time on your device and try the next code.');

const disableTotp = (): Promise<void> =>
  act(async () => {
    await api.post('/v1/account/totp/disable', { code: disableCode.value });
    notice.value = 'Two-step verification is off.';
    await load();
  }, 'That code was not accepted.');

const regenerate = (): Promise<void> =>
  act(async () => {
    const result = await api.post<{ backupCodes: string[] }>('/v1/account/totp/backup-codes', {
      code: regenerateCode.value,
    });
    backupCodes.value = result.backupCodes;
    await load();
  }, 'That code was not accepted.');

const revoke = (entry: SessionEntry): Promise<void> =>
  act(async () => {
    await api.delete(`/v1/account/sessions/${encodeURIComponent(entry.id)}`);
    if (entry.current) {
      // The server also ended the cookie: this browser is signed out.
      session.markSignedOut();
      await router.replace({ name: 'sign-in' });
      return;
    }
    notice.value = 'That session was ended.';
    await load();
  });

onMounted(load);
</script>

<template>
  <h1 id="page-title" tabindex="-1" class="mb-4 text-2xl font-bold outline-none">
    Account security
  </h1>
  <UiAlert v-if="failure !== undefined" kind="error">{{ failure }}</UiAlert>
  <UiAlert v-if="notice !== undefined" kind="success">{{ notice }}</UiAlert>

  <section aria-labelledby="totp-heading" class="mb-8">
    <h2 id="totp-heading" class="mb-2 text-xl font-bold">Two-step verification</h2>

    <UiOneTimeSecret
      v-if="backupCodes.length > 0"
      title="Your backup codes"
      description="Each code works once if you lose your authenticator app. They are shown only now."
      :values="backupCodes"
      @dismiss="backupCodes = []"
    />

    <template v-if="enrolment !== undefined">
      <p class="mb-2">
        Scan this QR code with an authenticator app, or type the key by hand. Then enter the code
        the app shows.
      </p>
      <UiQrCode :text="enrolment.otpauthUri" label="QR code for your authenticator app" />
      <p class="my-2">
        Setup key: <code class="font-mono break-all">{{ enrolment.secret }}</code>
      </p>
      <form class="max-w-md" @submit.prevent="confirmEnrolment">
        <UiField
          v-model="confirmCode"
          label="Code from the app"
          autocomplete="one-time-code"
          inputmode="numeric"
          :maxlength="12"
        />
        <div class="flex gap-2">
          <UiButton type="submit" :busy="busy">Turn on</UiButton>
          <UiButton variant="secondary" @click="cancelEnrolment">Cancel</UiButton>
        </div>
      </form>
    </template>

    <template v-else-if="totp !== undefined && !totp.enabled">
      <p class="mb-2">
        {{
          totp.pending
            ? 'Setup was started but not finished. Start again to get a new key.'
            : 'Two-step verification is off. Turn it on to ask for a code at sign-in.'
        }}
      </p>
      <UiButton :busy="busy" @click="beginEnrolment">Set up two-step verification</UiButton>
    </template>

    <template v-else-if="totp !== undefined">
      <p class="mb-4">
        Two-step verification is on. Backup codes left: {{ totp.backupCodesRemaining }}.
      </p>
      <form class="mb-6 max-w-md" @submit.prevent="regenerate">
        <UiField
          v-model="regenerateCode"
          label="Code to get new backup codes"
          autocomplete="one-time-code"
          :maxlength="64"
          hint="The old backup codes stop working."
        />
        <UiButton type="submit" variant="secondary" :busy="busy">New backup codes</UiButton>
      </form>
      <form class="max-w-md" @submit.prevent="disableTotp">
        <UiField
          v-model="disableCode"
          label="Code to turn off two-step verification"
          autocomplete="one-time-code"
          :maxlength="64"
        />
        <UiButton type="submit" variant="danger" :busy="busy">Turn off</UiButton>
      </form>
    </template>
  </section>

  <section aria-labelledby="sessions-heading">
    <h2 id="sessions-heading" class="mb-2 text-xl font-bold">Your sessions</h2>
    <div class="overflow-x-auto">
      <table class="w-full border-collapse text-left">
        <caption class="sr-only">
          Places you are signed in
        </caption>
        <thead>
          <tr class="border-b-2 border-gray-700">
            <th scope="col" class="p-2">Started</th>
            <th scope="col" class="p-2">Last active</th>
            <th scope="col" class="p-2">Expires</th>
            <th scope="col" class="p-2">Action</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="entry in sessions" :key="entry.id" class="border-b border-gray-300">
            <td class="p-2">
              {{ formatDateTime(entry.createdAt) }}
              <strong v-if="entry.current"> (this session)</strong>
            </td>
            <td class="p-2">{{ formatDateTime(entry.lastSeenAt) }}</td>
            <td class="p-2">{{ formatDateTime(entry.expiresAt) }}</td>
            <td class="p-2">
              <UiButton
                variant="secondary"
                :busy="busy"
                :aria-label="`${entry.current ? 'Sign out of' : 'End'} the session started ${formatDateTime(entry.createdAt)}`"
                @click="revoke(entry)"
              >
                {{ entry.current ? 'Sign out' : 'End session' }}
              </UiButton>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
