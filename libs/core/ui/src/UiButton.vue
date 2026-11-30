<script setup lang="ts">
// A button with three looks. `busy` disables it and tells assistive technology, so a double click
// cannot send a request twice (Story 1.13).
withDefaults(
  defineProps<{
    variant?: 'primary' | 'secondary' | 'danger';
    type?: 'button' | 'submit';
    busy?: boolean;
    disabled?: boolean;
  }>(),
  { variant: 'primary', type: 'button', busy: false, disabled: false },
);

const looks = {
  primary: 'bg-blue-800 text-white border-blue-800 hover:bg-blue-900',
  secondary: 'bg-white text-gray-900 border-gray-600 hover:bg-gray-100',
  danger: 'bg-red-800 text-white border-red-800 hover:bg-red-900',
} as const;
</script>

<template>
  <button
    :type="type"
    :disabled="disabled || busy"
    :aria-busy="busy ? 'true' : undefined"
    :class="[
      'inline-block rounded border px-4 py-2 font-semibold cursor-pointer',
      'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-900',
      'disabled:opacity-60 disabled:cursor-not-allowed',
      looks[variant],
    ]"
  >
    <slot />
  </button>
</template>
