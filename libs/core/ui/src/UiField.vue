<script setup lang="ts">
import { Label } from 'reka-ui';
import { computed, ref, useId } from 'vue';

// A labelled text input. The label, the hint and the error are tied to the input for screen
// readers, and nothing the person typed is ever written to storage or logged (Story 1.13).
const props = withDefaults(
  defineProps<{
    label: string;
    modelValue: string;
    type?: 'text' | 'email' | 'password';
    autocomplete?: string;
    hint?: string;
    error?: string;
    required?: boolean;
    inputmode?: 'text' | 'numeric' | 'email';
    maxlength?: number;
  }>(),
  { type: 'text', required: true, inputmode: 'text' },
);
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();

const id = useId();
const input = ref<HTMLInputElement | null>(null);
// The parent moves focus here when a form changes step (for example to the second-factor code).
defineExpose({ focus: (): void => input.value?.focus() });
const hintId = computed(() => `${id}-hint`);
const errorId = computed(() => `${id}-error`);
const describedBy = computed(() => {
  const ids: string[] = [];
  if (props.hint !== undefined) ids.push(hintId.value);
  if (props.error !== undefined) ids.push(errorId.value);
  return ids.length > 0 ? ids.join(' ') : undefined;
});

function onInput(event: Event): void {
  emit('update:modelValue', (event.target as HTMLInputElement).value);
}
</script>

<template>
  <div class="mb-4">
    <Label :for="id" class="block font-semibold mb-1">{{ label }}</Label>
    <p v-if="hint !== undefined" :id="hintId" class="text-sm text-gray-800 mb-1">{{ hint }}</p>
    <input
      :id="id"
      ref="input"
      :type="type"
      :value="modelValue"
      :required="required"
      :autocomplete="autocomplete"
      :inputmode="inputmode"
      :maxlength="maxlength"
      :aria-describedby="describedBy"
      :aria-invalid="error !== undefined ? 'true' : undefined"
      autocapitalize="off"
      spellcheck="false"
      class="block w-full rounded border border-gray-700 bg-white px-3 py-2 text-gray-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-900"
      @input="onInput"
    />
    <p v-if="error !== undefined" :id="errorId" class="text-sm text-red-900 mt-1">{{ error }}</p>
  </div>
</template>
