<template>
  <section class="novel-list">
    <!-- 新建入口收敛到顶部 AppHeader；此处不再重复放置「新建小说」按钮 -->
    <div class="novel-list-grid" role="list" aria-label="作品列表">
      <NovelCard
        v-for="novel in novels"
        :key="novel.id"
        :novel="novel"
        :opening="openingNovelIds.has(novel.id)"
        :exporting="exportingNovelIds.has(novel.id)"
        :progress="exportProgress?.[novel.id]"
        :fallback-author="fallbackAuthor"
        :selected="props.selectedIds.includes(novel.id)"
        @open="handleOpen"
        @delete="handleNovelDelete"
        @export="handleNovelExport"
        @toggle-select="handleToggleSelect"
        @rename="handleNovelRename"
        @update-author="handleNovelUpdateAuthor"
      />
    </div>
  </section>
</template>

<script setup lang="ts">
import NovelCard from './NovelCard.vue'
import type { NovelItem } from '@shared/types'

const props = withDefaults(defineProps<{
  novels: NovelItem[]
  /** 正在打开窗口的小说集合（对应卡片呈 loading 态；多本可并行） */
  openingNovelIds?: ReadonlySet<string>
  /** 正在导出的小说集合（对应卡片导出按钮呈 loading 态；多本可并行） */
  exportingNovelIds?: ReadonlySet<string>
  /** 导出进度投影（novelId → done/total；主进程节流推送） */
  exportProgress?: Record<string, { done: number; total: number }>
  /** 全局默认作者名（卡片副标题的作者名回退源） */
  fallbackAuthor?: string
  /** 批量删除的勾选集（novelId 列表；缺省空集即全不勾选） */
  selectedIds?: string[]
}>(), { openingNovelIds: () => new Set<string>(), exportingNovelIds: () => new Set<string>(), selectedIds: () => [] })
const emit = defineEmits<{
  select: [novelId: string]
  delete: [novel: NovelItem]
  export: [novel: NovelItem]
  'toggle-select': [novelId: string, selected: boolean]
  rename: [novel: NovelItem, name: string]
  'update-author': [novel: NovelItem, author: string]
}>()

// 命名统一：NovelCard 发 open → handleOpen；对外 emit 保持 select（父组件 NovelListView 绑定 @select，不改父组件）
const handleOpen = (novelId: string) => {
  emit('select', novelId)
}

const handleToggleSelect = (novelId: string, selected: boolean) => {
  emit('toggle-select', novelId, selected)
}

const handleNovelDelete = (novel: NovelItem) => {
  emit('delete', novel)
}

const handleNovelExport = (novel: NovelItem) => {
  emit('export', novel)
}

const handleNovelRename = (novel: NovelItem, name: string) => {
  emit('rename', novel, name)
}

const handleNovelUpdateAuthor = (novel: NovelItem, author: string) => {
  emit('update-author', novel, author)
}
</script>

<style scoped>
.novel-list {
  /* 页面 padding ≥32px 为设计硬约束（layout-assertions e2e 钉住）：sp-8=40px。
     与 page-intro 等兄弟区块（水平 sp-6=24px）存在 16px 水平差，属既有视觉瑕疵；
     收窄该差须整体抬高兄弟区块，不得下调本容器（违反约束且失配 VR-004 金标） */
  padding: var(--ink-sp-8);
}
.novel-list-grid {
  display: grid;
  /* 卡片下限 300px（「封面 + 文本列」横排后 280px 会挤掉书名可用宽度）；
     间距 ≥24px 是既有设计与 layout-assertions e2e 的双向约束，不因卡片改版放宽 */
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  gap: var(--ink-sp-6);
}
</style>
