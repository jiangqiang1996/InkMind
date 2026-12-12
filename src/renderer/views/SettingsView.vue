<template>
  <div class="settings-view">
    <SettingsLayout />
  </div>
</template>

<script setup lang="ts">
import SettingsLayout from '../components/settings/SettingsLayout.vue'
</script>

<style scoped>
.settings-view {
  height: 100dvh;
  display: flex;
  flex-direction: column;
  background: var(--ink-bg);
}
</style>
