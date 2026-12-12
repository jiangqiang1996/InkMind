<script setup lang="ts">
// 模板卡网格（建书弹窗与「从模板创建」弹窗共用）
//
// 单一职责：把模板清单铺成「随容器宽度变列数、超高内部滚动」的卡网格，并提供名称/说明过滤。
// 两处弹窗统一为「选中 → 确认」的同一交互：卡片是互斥单选项（role=radio），
// 确认动作收在弹窗底部一枚按钮上——卡面不再挂动作钮（卡更矮、误触多建的风险归零），
// 两处交互也同形，不再一个「点卡即建」一个「选中再建」。
//
// 版式口径：列数由 auto-fill + minmax 决定（容器越宽列越多 → 行数越少 → 弹窗越矮），
// 网格自身有高度上限并内部滚动，弹窗因此不会被模板数量撑高（17 套出厂模板的实测口径）。
import { computed, nextTick, ref, watch } from 'vue'
import { NEmpty, NIcon, NInput, NTag } from 'naive-ui'
import { Search } from '@vicons/tabler'
import type { PipelineTemplate } from '@shared/types/pipeline'
import { C } from '@shared/app-config'
import { radiogroupNextIndex } from '../../utils/radiogroup-nav'

const props = defineProps<{
  /** 参与展示的模板（调用方已剔除不可用项，如零区块的空白骨架不产出流水线） */
  templates: readonly PipelineTemplate[]
  /** 选中的模板 id（空串 = 未选） */
  selectedId: string
  /** 单选组的无障碍名 */
  ariaLabel?: string
  /** 单选组容器的 testid（供 e2e 精确命中整组） */
  testid?: string
  /** 单卡 testid 前缀（拼上模板 id，供 e2e 精确命中） */
  cardTestidPrefix?: string
  /** 过滤框占位文案（缺省取出厂文案） */
  searchPlaceholder?: string
  /** 一份模板都没有时的空态文案（与「过滤没命中」区分） */
  emptyText: string
}>()

const emit = defineEmits<{ 'update:selectedId': [id: string] }>()

const keyword = ref('')

const searchText = computed(() => props.searchPlaceholder ?? C().pipeline.ui.templateSearchPlaceholder)

/** 过滤命中为空时的文案（与「一份模板都没有」区分开：后者由调用方给 emptyText） */
const noMatchText = computed(() => C().pipeline.ui.templateNoMatch)

/** 过滤：名称与说明都参与匹配（说明常写着适用场景，作者多半按场景找模板） */
const visibleTemplates = computed(() => {
  const key = keyword.value.trim().toLowerCase()
  if (!key) return props.templates
  return props.templates.filter(template =>
    template.name.toLowerCase().includes(key)
    || (template.description ?? '').toLowerCase().includes(key))
})

/** 过滤把当前选中项藏起来时必须清除选择：否则「创建」仍会使用一张用户看不见、
 *  也无法取消的模板（确认按钮只看 selectedId，不看可见性）。 */
watch(visibleTemplates, list => {
  if (props.selectedId && !list.some(template => template.id === props.selectedId)) emit('update:selectedId', '')
})

/** 单选组的唯一 Tab 停点：选中项；未选中（或被过滤掉）时落在首项。
 *  与 WAI-ARIA radiogroup 一致——Tab 进组一次，组内用方向键换选，而不是逐卡停留。 */
function isTabStop(id: string, index: number): boolean {
  const selectedVisible = visibleTemplates.value.some(template => template.id === props.selectedId)
  return selectedVisible ? props.selectedId === id : index === 0
}

/** 方向键换选并把焦点带到新选中项（←/↑ 上一项、→/↓ 下一项、Home/End 首尾） */
function handleGroupKeydown(event: KeyboardEvent): void {
  const templates = visibleTemplates.value
  const next = radiogroupNextIndex(event.key, templates.length, templates.findIndex(template => template.id === props.selectedId))
  if (next === null) return
  event.preventDefault()
  const target = templates[next]
  if (!target) return
  const root = event.currentTarget as HTMLElement | null
  emit('update:selectedId', target.id)
  void nextTick(() => {
    const cards = Array.from(root?.querySelectorAll<HTMLElement>('[role="radio"]') ?? [])
    cards[next]?.focus()
  })
}
</script>

<template>
  <div class="template-card-grid-wrap">
    <n-input
      v-if="props.templates.length"
      v-model:value="keyword"
      class="template-card-grid-filter"
      size="small"
      clearable
      :placeholder="searchText"
      :aria-label="searchText"
    >
      <template #prefix><n-icon><Search /></n-icon></template>
    </n-input>
    <div class="template-card-grid">
      <!-- 单选组只装单选钮：空态另置，避免把非单选节点塞进 radiogroup -->
      <div
        v-if="visibleTemplates.length"
        class="template-card-grid-items"
        role="radiogroup"
        :aria-label="props.ariaLabel ?? '流水线模板'"
        :data-testid="props.testid"
        @keydown="handleGroupKeydown"
      >
        <button
          v-for="(template, index) in visibleTemplates"
          :key="template.id"
          type="button"
          class="template-card"
          role="radio"
          :aria-checked="props.selectedId === template.id"
          :tabindex="isTabStop(template.id, index) ? 0 : -1"
          :class="{ active: props.selectedId === template.id }"
          :data-testid="props.cardTestidPrefix ? `${props.cardTestidPrefix}-${template.id}` : undefined"
          @click="emit('update:selectedId', template.id)"
        >
          <span class="template-card-head">
            <strong>{{ template.name }}</strong>
            <n-tag size="tiny" round>{{ template.blocks.length ? `${template.blocks.length} 个区块` : '空白骨架' }}</n-tag>
          </span>
          <span v-if="template.description" class="template-card-desc" :title="template.description">{{ template.description }}</span>
        </button>
      </div>
      <n-empty
        v-else
        class="template-card-grid-empty"
        size="small"
        :description="props.templates.length ? noMatchText : props.emptyText"
      />
    </div>
  </div>
</template>

<style scoped>
.template-card-grid-wrap { display: grid; gap: var(--ink-sp-2); min-width: 0; }
.template-card-grid { display: grid; gap: var(--ink-sp-2); min-width: 0; }
/* 列数随容器宽度自动铺开：宽屏列多行少（弹窗更矮），窄屏退回少列（卡内文字换行但可读） */
.template-card-grid-items {
  display: grid;
  gap: var(--ink-sp-2);
  grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
  align-content: start;
  max-height: var(--ink-template-grid-max-h, 320px);
  overflow-y: auto;
  padding-right: var(--ink-sp-1);
}
.template-card {
  display: grid;
  gap: var(--ink-sp-1);
  align-content: start;
  min-width: 0;
  padding: var(--ink-sp-2) var(--ink-sp-3);
  border: 1px solid var(--ink-line);
  border-radius: var(--ink-radius-md);
  background: var(--ink-surface-card);
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: border-color var(--ink-duration-fast) var(--ink-ease-out), background var(--ink-duration-fast) var(--ink-ease-out), box-shadow var(--ink-duration-fast) var(--ink-ease-out);
}
.template-card:hover { border-color: var(--ink-line-strong); }
.template-card.active {
  border-color: var(--ink-accent);
  background: var(--ink-accent-soft);
  box-shadow: 0 0 0 3px var(--ink-accent-soft);
}
.template-card:focus-visible { outline: 2px solid var(--ink-accent); outline-offset: 1px; }
.template-card-head { display: flex; align-items: center; justify-content: space-between; gap: var(--ink-sp-2); min-width: 0; }
.template-card-head strong {
  min-width: 0;
  overflow: hidden;
  color: var(--ink-text);
  font-size: var(--ink-fs-base);
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 说明压到两行：模板一多，卡高不齐会把弹窗撑高；完整说明走 title 悬停 */
.template-card-desc {
  display: -webkit-box;
  overflow: hidden;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-xs);
  line-height: 1.5;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}
.template-card-grid-empty { justify-self: stretch; }
</style>
