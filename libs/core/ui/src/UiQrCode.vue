<script setup lang="ts">
import { encode } from 'uqr';
import { computed } from 'vue';

// A QR code drawn in the browser as one SVG path from the text it is given. The text never leaves
// the page: no request, no image URL, no third-party service (Story 1.13, CSP `img-src 'self'`).
const props = defineProps<{ text: string; label: string }>();

const BORDER = 2;
const qr = computed(() => encode(props.text, { ecc: 'M', border: BORDER }));
const path = computed(() => {
  const parts: string[] = [];
  qr.value.data.forEach((row, y) =>
    row.forEach((dark, x) => {
      if (dark) parts.push(`M${x} ${y}h1v1h-1z`);
    }),
  );
  return parts.join('');
});
</script>

<template>
  <svg
    role="img"
    :aria-label="label"
    :viewBox="`0 0 ${qr.size} ${qr.size}`"
    width="192"
    height="192"
    shape-rendering="crispEdges"
    xmlns="http://www.w3.org/2000/svg"
  >
    <rect :width="qr.size" :height="qr.size" fill="#ffffff" />
    <path :d="path" fill="#000000" />
  </svg>
</template>
