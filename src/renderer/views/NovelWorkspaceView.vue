<template>
  <div class="novel-workspace-view">
    <EditorLayout />
  </div>
</template>

<script setup lang="ts">
import EditorLayout from '../components/editor/EditorLayout.vue'
</script>

<style scoped>
.novel-workspace-view {
  height: 100dvh;
  display: flex;
  flex-direction: column;
}
</style>
