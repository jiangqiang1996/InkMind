<template>
  <div class="novel-empty-state">
    <div class="empty-icon ink-empty-mark" aria-hidden="true">墨</div>
    <p class="novel-empty-title">{{ copy.title }}</p>
    <p class="novel-empty-hint">{{ copy.hint }}</p>
    <div class="novel-empty-actions">
      <n-button type="primary" @click="emit('create')">{{ copy.createLabel }}</n-button>
      <!-- 列表空但工作空间可能仍有小说目录（删除时选了「仅移除列表」，或换了工作空间指向旧目录）：
           扫描入口在此常驻，空列表态也能把磁盘上已有的书找回 -->
      <n-button
        :loading="scanning"
        :disabled="scanning"
        :title="SCAN.title"
        data-testid="novel-empty-scan"
        @click="emit('scan')"
      >{{ SCAN.label }}</n-button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { C } from '@shared/app-config'
import type { WorkTrack } from '@shared/types'

const props = withDefaults(defineProps<{ scanning?: boolean; kind?: WorkTrack }>(), { scanning: false, kind: 'novel' })
const emit = defineEmits<{
  create: []
  scan: []
}>()

/** 扫描入口文案（真源 defaults/constants.json novelListUi.toolbar，与工具条同一份） */
const SCAN = { label: C().novelListUi.toolbar.scanLabel, title: C().novelListUi.toolbar.scanTitle }
const copy = computed(() => {
  const empty = C().novelListUi.kindEmpty
  return props.kind === 'screenplay'
    ? { title: empty.screenplayTitle, hint: empty.screenplayHint, createLabel: empty.screenplayCreateLabel }
    : { title: empty.novelTitle, hint: empty.novelHint, createLabel: empty.novelCreateLabel }
})
</script>

<style scoped>
.novel-empty-state {
  display: flex;
  justify-content: center;
  align-items: center;
  min-height: 0;
  padding: var(--ink-sp-8) var(--ink-sp-6);
  flex-direction: column;
  gap: var(--ink-sp-3);
  color: var(--ink-text-sub);
}
.novel-empty-actions {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-3);
  flex-wrap: wrap;
  justify-content: center;
}
/* 空态徽章：基类 .ink-empty-mark（global.scss）提供渐变徽章外观，此处只保留尺寸差异 */
.empty-icon {
  width: 64px;
  height: 64px;
  border-radius: var(--ink-radius-xl);
  font-size: 26px;
  box-shadow: var(--ink-shadow-xs);
}
.novel-empty-title {
  color: var(--ink-text);
  font-size: var(--ink-fs-xl);
  font-weight: 600;
  margin: 0;
}
.novel-empty-hint {
  max-width: 380px;
  margin: 0;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-base);
  line-height: 1.7;
  text-align: center;
}
</style>