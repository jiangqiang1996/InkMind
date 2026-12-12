<template>
  <div class="error-state" role="alert">
    <!-- title 由使用方按失败场景传入：NovelListView 路径错误态传「工作空间读取失败」、
         列表错误态传「小说列表加载失败」，避免路径失败时标题与描述自相矛盾 -->
    <!-- description 兜底：上游 describeThrown 已归一 null/undefined，但使用方传入的 store 错误文案
         （pathError/listError）仍可能是空串（如错误对象 message 为空），空 description 会让用户面对
         无说明的错误态，双保险兜底 -->
    <n-result status="error" :title="title" :description="message || '未知错误'">
      <template #footer>
        <n-button type="primary" @click="$emit('retry')">重新加载</n-button>
      </template>
    </n-result>
  </div>
</template>

<script setup lang="ts">
defineProps<{ message: string; title: string }>()
defineEmits<{ retry: [] }>()
</script>

<style scoped>
.error-state {
  display: flex;
  min-height: 360px;
  align-items: center;
  justify-content: center;
}
</style>
