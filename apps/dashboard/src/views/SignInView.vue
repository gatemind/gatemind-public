<script setup lang="ts">
import { nextTick, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { UiAlert, UiButton, UiField } from '@gatemind/ui';
import { ApiError } from '../api/client';
import { describeFailure } from '../messages';
import { useServices } from '../services';

// Sign-in (FR-3). With two-step verification on, the server answers "totp_required" after a correct
// password; this screen then asks for a code or a backup code and sends the password again with it.
// The password stays in memory only for that second step and is cleared on success, on "start
// over" and whenever the first step fails. The answer for a wrong password and an unknown account
// is the same sentence (Story 1.10).
const { session } = useServices();
const router = useRouter();
const route = useRoute();

const email = ref('');
const password = ref('');
const code = ref('');
const needsCode = ref(false);
const busy = ref(false);
const failure = ref<string | undefined>();
const codeField = ref<{ focus: () => void } | null>(null);

async function submit(): Promise<void> {
  busy.value = true;
  failure.value = undefined;
  try {
    const outcome = await session.signIn(
      email.value,
      password.value,
      needsCode.value ? code.value : undefined,
    );
    if (outcome === 'totp_required') {
      needsCode.value = true;
      await nextTick();
      codeField.value?.focus();
      return;
    }
    email.value = '';
    password.value = '';
    needsCode.value = false;
    await router.replace({ name: 'account' });
  } catch (error) {
    if (error instanceof ApiError && error.code === 'invalid_credentials') {
      failure.value = needsCode.value
        ? 'That code was not accepted. Try again, or use a backup code.'
        : 'The email or password is incorrect.';
      if (!needsCode.value) password.value = '';
    } else {
      failure.value = describeFailure(error);
    }
  } finally {
    code.value = '';
    busy.value = false;
  }
}

function startOver(): void {
  needsCode.value = false;
  password.value = '';
  code.value = '';
  failure.value = undefined;
}
</script>

<template>
  <h1 id="page-title" tabindex="-1" class="mb-4 text-2xl font-bold outline-none">Sign in</h1>
  <UiAlert v-if="route.query.setup === 'done'" kind="success">
    The administrator account is ready. Sign in to continue.
  </UiAlert>
  <UiAlert v-if="route.query.expired === '1'" kind="info">
    Your session ended. Sign in again to continue.
  </UiAlert>
  <UiAlert v-if="failure !== undefined" kind="error">{{ failure }}</UiAlert>
  <form class="max-w-md" @submit.prevent="submit">
    <template v-if="!needsCode">
      <UiField
        v-model="email"
        label="Email"
        type="email"
        autocomplete="username"
        inputmode="email"
      />
      <UiField
        v-model="password"
        label="Password"
        type="password"
        autocomplete="current-password"
      />
    </template>
    <template v-else>
      <p class="mb-4">
        Two-step verification is on for this account. Enter the code from your authenticator app, or
        one of your backup codes.
      </p>
      <UiField
        ref="codeField"
        v-model="code"
        label="Code"
        autocomplete="one-time-code"
        :maxlength="64"
      />
    </template>
    <div class="flex gap-2">
      <UiButton type="submit" :busy="busy">{{ needsCode ? 'Verify' : 'Sign in' }}</UiButton>
      <UiButton v-if="needsCode" variant="secondary" @click="startOver">Start over</UiButton>
    </div>
  </form>
</template>
