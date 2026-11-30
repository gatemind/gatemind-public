<script setup lang="ts">
import { useRouter } from 'vue-router';
import { UiAlert, UiButton } from '@gatemind/ui';
import { useServices } from '../services';

// Shown when the server cannot say what state it is in. Better than guessing a screen.
const services = useServices();
const router = useRouter();

async function retry(): Promise<void> {
  services.setupRequired.value = undefined;
  services.session.reset();
  await router.replace({ name: 'account' });
}
</script>

<template>
  <h1 id="page-title" tabindex="-1" class="mb-4 text-2xl font-bold outline-none">
    Gatemind is not reachable
  </h1>
  <UiAlert kind="error">The server did not answer. It may still be starting.</UiAlert>
  <UiButton @click="retry">Try again</UiButton>
</template>
