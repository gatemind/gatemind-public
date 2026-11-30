<script setup lang="ts">
import { ref } from 'vue';
import UiButton from './UiButton.vue';

// Shows secrets the server will never show again (a TOTP secret, backup codes, an initial
// password). The parent drops the values when `dismiss` fires; nothing here is stored, and the
// values are only ever drawn as text (Story 1.13).
const props = defineProps<{ title: string; description: string; values: readonly string[] }>();
const emit = defineEmits<{ dismiss: [] }>();

const copied = ref(false);

async function copy(): Promise<void> {
  try {
    await navigator.clipboard.writeText(props.values.join('\n'));
    copied.value = true;
  } catch {
    // Copying can be refused (no permission, no secure context). The values stay readable.
    copied.value = false;
  }
}
</script>

<template>
  <section class="mb-4 rounded border-2 border-gray-800 bg-gray-50 p-4">
    <h3 class="text-lg font-bold mb-1">{{ title }}</h3>
    <p class="mb-2">{{ description }}</p>
    <ul class="mb-3 list-none p-0">
      <li v-for="value in values" :key="value" class="mb-1">
        <code class="font-mono break-all">{{ value }}</code>
      </li>
    </ul>
    <div class="flex gap-2">
      <UiButton variant="secondary" @click="copy">Copy</UiButton>
      <UiButton @click="emit('dismiss')">I have saved this</UiButton>
    </div>
    <p v-if="copied" role="status" class="mt-2 text-sm">Copied to the clipboard.</p>
  </section>
</template>
