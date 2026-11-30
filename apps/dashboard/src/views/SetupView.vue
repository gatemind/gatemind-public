<script setup lang="ts">
import { reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { UiAlert, UiButton, UiField } from '@gatemind/ui';
import { ApiError } from '../api/client';
import { describeFailure } from '../messages';
import { useServices } from '../services';

// First-run setup (FR-17, AC1). Shown only while the server says no administrator exists. The
// token, e-mail and password are sent once; the token and password are cleared from this screen
// whatever the outcome, and nothing is stored or logged.
const { api, setupRequired } = useServices();
const router = useRouter();

const token = ref('');
const email = ref('');
const password = ref('');
const busy = ref(false);
const failure = ref<string | undefined>();
const fieldErrors = reactive<{ email?: string; password?: string }>({});

async function submit(): Promise<void> {
  busy.value = true;
  failure.value = undefined;
  delete fieldErrors.email;
  delete fieldErrors.password;
  try {
    await api.post('/v1/setup/first-admin', {
      token: token.value,
      email: email.value,
      password: password.value,
    });
    setupRequired.value = false;
    await router.replace({ name: 'sign-in', query: { setup: 'done' } });
  } catch (error) {
    if (error instanceof ApiError && error.code === 'already_set_up') {
      setupRequired.value = false;
      await router.replace({ name: 'sign-in' });
    } else if (error instanceof ApiError && error.code === 'invalid_token') {
      failure.value =
        'The setup token was not accepted. Use the one printed in the server log at start-up, or the one you set in GATEMIND_SETUP_TOKEN.';
    } else if (error instanceof ApiError && error.code === 'invalid_input') {
      if (error.fields.includes('email')) fieldErrors.email = 'Enter a valid email address.';
      if (error.fields.includes('password')) fieldErrors.password = 'Use 12 to 128 characters.';
      failure.value = 'Check the highlighted fields.';
    } else {
      failure.value = describeFailure(error);
    }
  } finally {
    token.value = '';
    password.value = '';
    busy.value = false;
  }
}
</script>

<template>
  <h1 id="page-title" tabindex="-1" class="mb-2 text-2xl font-bold outline-none">
    Set up Gatemind
  </h1>
  <p class="mb-4">
    Create the first administrator. This screen is only available until that is done.
  </p>
  <UiAlert v-if="failure !== undefined" kind="error">{{ failure }}</UiAlert>
  <form class="max-w-md" @submit.prevent="submit">
    <UiField
      v-model="token"
      label="Setup token"
      type="password"
      autocomplete="off"
      hint="Printed in the server log when it started, or the value of GATEMIND_SETUP_TOKEN."
    />
    <UiField
      v-model="email"
      label="Email"
      type="email"
      autocomplete="username"
      inputmode="email"
      :error="fieldErrors.email"
    />
    <UiField
      v-model="password"
      label="Password"
      type="password"
      autocomplete="new-password"
      hint="At least 12 characters."
      :error="fieldErrors.password"
    />
    <UiButton type="submit" :busy="busy">Create administrator</UiButton>
  </form>
</template>
