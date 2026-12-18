<template>
  <!-- 工具条：过滤 + 排序 + 计数 + 多选删除 + 工作空间扫描。列表窗唯一的检索入口
       （小说数量增长后逐张扫卡片不可行）；排序档与过滤命中数都由 utils/novel-list 单一实现裁决，
       本组件只负责输入与派发 -->
  <div class="list-toolbar" role="search" aria-label="作品列表工具条">
    <n-checkbox
      class="list-toolbar-select-all"
      :checked="selectAll"
      :indeterminate="indeterminate"
      :disabled="matchedCount === 0"
      :title="TOOLBAR.selectAllTitle"
      :aria-label="TOOLBAR.selectAllTitle"
      data-testid="novel-list-select-all"
      @update:checked="selectAll = $event"
    >{{ TOOLBAR.selectAllLabel }}</n-checkbox>
    <n-input
      v-model:value="query"
      size="small"
      class="list-toolbar-search"
      clearable
      :placeholder="TOOLBAR.searchPlaceholder"
      :aria-label="TOOLBAR.searchPlaceholder"
      data-testid="novel-list-search"
    >
      <template #prefix><n-icon :component="Search" /></template>
    </n-input>
    <div class="list-toolbar-right">
      <!-- 已勾选才出现的批量操作段：取消选择与删除所选（未勾选时无意义且占位） -->
      <span v-if="selectedCount > 0" class="list-toolbar-batch">
        <span class="list-toolbar-selected" data-testid="novel-list-selected-count">{{ selectedText }}</span>
        <n-button size="small" text data-testid="novel-list-clear-selection" @click="emit('clearSelection')">
          {{ TOOLBAR.clearSelectionLabel }}
        </n-button>
        <n-button size="small" type="error" data-testid="novel-list-delete-selected" @click="emit('deleteSelected')">
          {{ TOOLBAR.deleteSelectedLabel }}
        </n-button>
      </span>
      <span class="list-toolbar-count" data-testid="novel-list-count">{{ countText }}</span>
      <!-- 排序：分段控件（样本语言：少档位互斥选择用分段，不占下拉展开的一步）；
           role=radiogroup + aria-checked，键盘可达性与下拉等价；组根保留 data-testid 供既有用例定位 -->
      <div class="list-toolbar-sort" role="radiogroup" :aria-label="TOOLBAR.sortLabel" :title="TOOLBAR.sortLabel" data-testid="novel-list-sort" @keydown="handleSortKeydown">
        <button
          v-for="option in sortOptions"
          :key="option.value"
          type="button"
          class="list-toolbar-sort-btn"
          role="radio"
          :aria-checked="sortKey === option.value"
          :tabindex="sortKey === option.value ? 0 : -1"
          :class="{ active: sortKey === option.value }"
          :data-testid="`novel-list-sort-${option.value}`"
          @click="handleSortChange(option.value)"
        >{{ option.label }}</button>
      </div>
      <!-- 工作空间扫描：把磁盘上已有但未登记的小说目录重新加入列表（删本不删文件后的找回入口） -->
      <n-button
        size="small"
        class="list-toolbar-scan"
        :loading="scanning"
        :disabled="scanning"
        :title="TOOLBAR.scanTitle"
        data-testid="novel-list-scan"
        @click="emit('scan')"
      >{{ TOOLBAR.scanLabel }}</n-button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick } from 'vue'
import { Search } from '@vicons/tabler'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
import type { NovelListSortKey } from '@shared/app-constants'
import type { WorkTrack } from '@shared/types'
import { radiogroupNextIndex } from '../../utils/radiogroup-nav'

const TOOLBAR = C().novelListUi.toolbar
const SORT_LABELS = C().novelListUi.sortOptions

const query = defineModel<string>('query', { required: true })
const sortKey = defineModel<NovelListSortKey>('sortKey', { required: true })
const selectAll = defineModel<boolean>('selectAll', { required: true })
const props = withDefaults(defineProps<{
  /** 过滤后的条数（计数文案口径与实际渲染的卡片数同源） */
  matchedCount: number
  /** 全量条数 */
  totalCount: number
  /** 已勾选小说数（批量删除的计数；0 时不渲染批量操作段） */
  selectedCount?: number
  /** 工作空间扫描在途（按钮 loading 与重入互斥） */
  scanning?: boolean
  /** 当前作品类型：剧本列表的排序档「章节数」显示为「集数」 */
  kind?: WorkTrack
}>(), { selectedCount: 0, scanning: false, kind: 'novel' })
const emit = defineEmits<{
  (e: 'clearSelection'): void
  (e: 'deleteSelected'): void
  (e: 'scan'): void
}>()

/** 排序档选项：Record 键序即渲染序（真源 defaults/constants.json novelListUi.sortOptions） */
const sortOptions = computed(() =>
  (Object.entries(SORT_LABELS) as Array<[NovelListSortKey, string]>).map(([value, label]) => ({
    value,
    label: props.kind === 'screenplay' && value === 'chapters' ? '集数' : label,
  }))
)

/** 计数文案：无过滤时只报总数，过滤时报「筛出 / 共」，让用户知道还有多少被隐藏 */
const countText = computed(() => {
  const total = String(props.totalCount)
  if (props.matchedCount === props.totalCount) {
    return replacePlaceholder(TOOLBAR.countLabel, '{count}', total)
  }
  return replacePlaceholder(
    replacePlaceholder(TOOLBAR.filteredCountLabel, '{count}', String(props.matchedCount)),
    '{total}', total,
  )
})

const selectedText = computed(() => replacePlaceholder(TOOLBAR.selectedCountLabel, '{count}', String(props.selectedCount)))
/** 全选复选框的半选态：有勾选但当前筛选结果未全选（naive 的 indeterminate 只能配插槽，故只给 indeterminate 属性 + 常态标签） */
const indeterminate = computed(() => props.selectedCount > 0 && !selectAll.value)

function handleSortChange(value: NovelListSortKey) {
  // defineModel 的 setter 已负责 emit('update:sortKey')：再显式 emit 会重复派发
  sortKey.value = value
}

/** 排序分段控件的键盘契约（role=radiogroup）：←/→ 与 ↑/↓ 切换档位并把焦点带到新选中项，
 *  Home/End 跳到首/末档。焦点只在选中项上（roving tabindex），Tab 不会逐档停留。 */
function handleSortKeydown(event: KeyboardEvent) {
  const options = sortOptions.value
  const next = radiogroupNextIndex(event.key, options.length, options.findIndex(option => option.value === sortKey.value))
  if (next === null) return
  event.preventDefault()
  const target = options[next]
  if (!target) return
  const root = event.currentTarget as HTMLElement | null
  handleSortChange(target.value)
  // 激活后 roving tabindex 移到新选中项，等 DOM 结算再聚焦
  void nextTick(() => {
    root?.querySelector<HTMLElement>(`[data-testid="novel-list-sort-${target.value}"]`)?.focus()
  })
}
</script>

<style scoped>
/* 粘顶：约束盒是滚动容器 .list-main（本组件在 .list-content 内，sticky 沿最近滚动祖先生效）。
   top:0 贴容器顶边，不留 inset——负 top 或半吊子偏移会让工具条在滚动时露出一条内容缝。
   浮起卡片形态（圆角 + 描边 + 半透明底 + 磨砂）：滚动时卡片行从下方穿过，
   半透明底透出内容形成「浮在内容之上」的层级，而不是一条实心横带。 */
.list-toolbar {
  position: sticky;
  top: 0;
  z-index: var(--ink-z-sticky);
  display: flex;
  align-items: center;
  gap: var(--ink-sp-3);
  /* 水平内衬 8 + 外边距 32 = 40，与页首文字（sp-8）和卡片网格（.novel-list 的 sp-8）同一条左边界 */
  margin: 0 var(--ink-sp-7) var(--ink-sp-4);
  padding: var(--ink-sp-1) var(--ink-sp-2);
  border: 1px solid var(--ink-line);
  border-radius: var(--ink-radius-lg);
  background: color-mix(in srgb, var(--ink-surface-card) 88%, transparent);
  box-shadow: var(--ink-shadow-sm);
  backdrop-filter: blur(var(--ink-panel-blur));
}
/* 全选：与搜索框同排的批量入口，标签不折行（窄窗下搜索框先让位，见 flex-shrink） */
.list-toolbar-select-all {
  flex: 0 0 auto;
  white-space: nowrap;
}
.list-toolbar-search {
  flex: 1 1 auto;
  min-width: 0;
  max-width: 320px;
}
.list-toolbar-right {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: var(--ink-sp-3);
  margin-left: auto;
}
/* 批量操作段：勾选后出现，未勾选时不占位 */
.list-toolbar-batch {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-2);
}
.list-toolbar-selected {
  display: inline-flex;
  align-items: center;
  padding: 1px var(--ink-sp-2);
  border-radius: var(--ink-radius-sm);
  background: var(--ink-accent-soft);
  color: var(--ink-accent);
  font-size: var(--ink-fs-meta);
  font-weight: 600;
  white-space: nowrap;
}
.list-toolbar-count {
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-meta);
  white-space: nowrap;
}
/* 排序分段控件：档位互斥（2–3 档）用分段，一次点击完成切换，不占下拉展开的一步 */
.list-toolbar-sort {
  display: inline-flex;
  padding: 2px;
  gap: 2px;
  border-radius: var(--ink-radius-md);
  background: var(--ink-surface-chip);
}
.list-toolbar-sort-btn {
  height: 24px;
  padding: 0 var(--ink-sp-3);
  border: 0;
  border-radius: var(--ink-radius-sm);
  background: transparent;
  color: var(--ink-text-sub);
  cursor: pointer;
  font-size: var(--ink-fs-meta);
  font-weight: 500;
  white-space: nowrap;
  transition: background var(--ink-duration-fast) var(--ink-ease-out), color var(--ink-duration-fast) var(--ink-ease-out);
}
.list-toolbar-sort-btn:hover { color: var(--ink-text); }
.list-toolbar-sort-btn.active {
  background: var(--ink-surface-card);
  color: var(--ink-text);
  box-shadow: var(--ink-shadow-xs);
}
.list-toolbar-sort-btn:focus-visible { outline: 2px solid var(--ink-accent); outline-offset: 1px; }
.list-toolbar-scan { white-space: nowrap; }

/* 窄容器降级（列表被右侧助手抽屉挤压时）：允许折行 + 收紧缝隙与档位按钮内衬。
   折行只在真的放不下时发生（宽容器一切照旧）；右侧控制组 flex:0 0 auto 不可收缩，
   单行硬挤会从尾部开始裁剪（「扫描工作空间」等控件被切掉），故让控制组整体落到第二行右对齐。
   列表保底（constants ui.chatPanel.listMinWidthPx）保证第二行在最紧处仍放得下全部控件 */
@container list-main (max-width: 900px) {
  .list-toolbar { flex-wrap: wrap; gap: var(--ink-sp-2); }
  .list-toolbar-right { gap: var(--ink-sp-2); }
  .list-toolbar-sort-btn { padding: 0 var(--ink-sp-2); }
}

/* 墨灵 2.0：悬浮工具条更轻透、圆角更大 */
.list-toolbar {
  margin-bottom: var(--ink-sp-5);
  padding: 6px 8px;
  border-color: var(--ink-border);
  border-radius: 16px;
  background: color-mix(in srgb, var(--ink-panel-raised) 86%, transparent);
  box-shadow: var(--ink-shadow-sm);
}
.list-toolbar-sort { border-radius: 10px; }
.list-toolbar-sort-btn { border-radius: 8px; }
</style>