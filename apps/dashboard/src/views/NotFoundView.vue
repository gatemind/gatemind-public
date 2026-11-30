<script setup lang="ts">
import { RouterLink } from 'vue-router';
</script>

<template>
  <h1 id="page-title" tabindex="-1" class="mb-4 text-2xl font-bold outline-none">Page not found</h1>
  <p>
    There is nothing at this address.
    <RouterLink :to="{ name: 'account' }" class="text-blue-900 underline"
      >Go to your account</RouterLink
    >.
  </p>
</template>
