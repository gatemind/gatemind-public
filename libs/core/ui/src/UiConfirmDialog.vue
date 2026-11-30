<script setup lang="ts">
import {
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogOverlay,
  AlertDialogPortal,
  AlertDialogRoot,
  AlertDialogTitle,
  AlertDialogTrigger,
} from 'reka-ui';

// Asks before something that cannot be undone (removing a user). Built on Reka UI's alert dialog,
// which traps focus, closes on Escape and returns focus to the trigger (Story 1.13, WCAG 2.2 AA).
defineProps<{ title: string; description: string; confirmLabel: string; triggerLabel: string }>();
const emit = defineEmits<{ confirm: [] }>();
</script>

<template>
  <AlertDialogRoot>
    <AlertDialogTrigger
      class="rounded border border-red-800 bg-white px-3 py-1 text-red-900 font-semibold cursor-pointer hover:bg-red-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-900"
    >
      {{ triggerLabel }}
    </AlertDialogTrigger>
    <AlertDialogPortal>
      <AlertDialogOverlay class="fixed inset-0 bg-black/60" />
      <AlertDialogContent
        class="fixed left-1/2 top-1/2 w-11/12 max-w-md -translate-x-1/2 -translate-y-1/2 rounded bg-white p-6 text-gray-900 shadow-xl"
      >
        <AlertDialogTitle class="text-lg font-bold mb-2">{{ title }}</AlertDialogTitle>
        <AlertDialogDescription class="mb-4">{{ description }}</AlertDialogDescription>
        <div class="flex justify-end gap-2">
          <AlertDialogCancel
            class="rounded border border-gray-600 bg-white px-4 py-2 font-semibold cursor-pointer hover:bg-gray-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-900"
          >
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            class="rounded border border-red-800 bg-red-800 px-4 py-2 font-semibold text-white cursor-pointer hover:bg-red-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-900"
            @click="emit('confirm')"
          >
            {{ confirmLabel }}
          </AlertDialogAction>
        </div>
      </AlertDialogContent>
    </AlertDialogPortal>
  </AlertDialogRoot>
</template>
