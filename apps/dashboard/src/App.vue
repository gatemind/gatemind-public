<script setup lang="ts">
import { computed, nextTick } from 'vue';
import { RouterLink, RouterView, useRouter } from 'vue-router';
import { UiButton } from '@gatemind/ui';
import { useServices } from './services';

// The page frame (Story 1.13). Authorization is enforced by the server; the navigation only hides
// what a role cannot use. After each navigation, focus moves to the page heading so a keyboard or
// screen-reader user starts at the top of the new screen (WCAG 2.2 AA).
const { session } = useServices();
const router = useRouter();

const signedIn = computed(() => session.state.status === 'signed_in');
const canManageUsers = computed(
  () => session.state.role === 'owner' || session.state.role === 'admin',
);

router.afterEach(async () => {
  await nextTick();
  document.getElementById('page-title')?.focus();
});

function skipToMain(): void {
  document.getElementById('main')?.focus();
}

async function signOut(): Promise<void> {
  await session.signOut();
  await router.push({ name: 'sign-in' });
}
</script>

<template>
  <a
    href="#main"
    class="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:bg-white focus:p-2 focus:text-blue-900"
    @click.prevent="skipToMain"
  >
    Skip to main content
  </a>
  <header class="border-b border-gray-300 bg-gray-50">
    <div class="mx-auto flex max-w-4xl items-center justify-between gap-4 p-4">
      <p class="m-0 text-xl font-bold">Gatemind</p>
      <nav v-if="signedIn" aria-label="Main" class="flex items-center gap-4">
        <RouterLink :to="{ name: 'account' }" class="text-blue-900 underline">Account</RouterLink>
        <RouterLink v-if="canManageUsers" :to="{ name: 'users' }" class="text-blue-900 underline">
          Users
        </RouterLink>
        <UiButton variant="secondary" @click="signOut">Sign out</UiButton>
      </nav>
    </div>
  </header>
  <main id="main" tabindex="-1" class="mx-auto max-w-4xl p-4 text-gray-900 outline-none">
    <RouterView />
  </main>
</template>
