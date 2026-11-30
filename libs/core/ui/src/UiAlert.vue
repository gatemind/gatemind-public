<script setup lang="ts">
// A short message. Errors use role "alert" (read out at once); other messages use role "status".
withDefaults(defineProps<{ kind?: 'error' | 'success' | 'info' }>(), { kind: 'info' });

const looks = {
  error: 'bg-red-50 text-red-900 border-red-800',
  success: 'bg-green-50 text-green-900 border-green-800',
  info: 'bg-blue-50 text-blue-900 border-blue-800',
} as const;
</script>

<template>
  <div
    :role="kind === 'error' ? 'alert' : 'status'"
    :class="['mb-4 rounded border-l-4 px-4 py-3', looks[kind]]"
  >
    <slot />
  </div>
</template>
