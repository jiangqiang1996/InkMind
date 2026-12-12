<script setup lang="ts">
// 单个区块节点卡片（递归组件的叶子与容器共用一枚卡片）
//
// 三种形态共用一张卡：任务（目标 + 代理 + 产出）、循环（重复对象 + 范围）、分组（执行方式）。
// 字段编辑走本地 emit，形态规则（id 程序生成且全树唯一、深度上限、子块数量）由
// utils/block-tree-editor 裁决；展示名程序派生（代理名 · 目标首行），界面不暴露 id / 名称。

import { computed, ref, watch } from 'vue'
import {
  NButton,
  NIcon,
  NInput,
  NInputNumber,
  NPopconfirm,
  NSelect,
  NSwitch,
  NTag,
} from 'naive-ui'
import { ArrowDown, ArrowUp, Trash } from '@vicons/tabler'
import type { AgentMeta } from '@shared/types/agent'
import type {
  PipelineBlock,
  PipelineGroupBlock,
  PipelineLoopBlock,
  PipelineTaskBlock,
  PipelineWorkSetSelect,
  PipelineWorkSetSource,
} from '@shared/types/pipeline'
import { C } from '@shared/app-config'
import {
  rangeFormFromSelect,
  rangeFormValid,
  rangeSelectFromForm,
  type RangeFormState,
  type RangeMode,
} from '@shared/pipeline/work-sets'
import type { BlockFieldPatch } from '../../utils/block-tree-editor'
import InstructionVariablesHelp from './InstructionVariablesHelp.vue'

const props = defineProps<{
  block: PipelineBlock
  /** 同级块数（首/末项禁用上移下移） */
  index: number
  siblingCount: number
  canRemove: boolean
  agents: readonly AgentMeta[]
  agentsError: string | null
}>()

const emit = defineEmits<{
  patch: [id: string, patch: BlockFieldPatch]
  remove: [id: string]
  move: [id: string, offset: -1 | 1]
  toggle: [id: string, enabled: boolean]
}>()

const ui = C().pipeline.ui
const config = C().pipeline
const dirNames = C().dirNames

const kindLabel = computed(() => props.block.kind === 'task' ? ui.taskKindLabel : props.block.kind === 'loop' ? ui.loopKindLabel : ui.groupKindLabel)
const enabled = computed(() => props.block.enabled !== false)
const task = computed(() => props.block.kind === 'task' ? props.block as PipelineTaskBlock : null)
const loop = computed(() => props.block.kind === 'loop' ? props.block as PipelineLoopBlock : null)
const group = computed(() => props.block.kind === 'group' ? props.block as PipelineGroupBlock : null)

const agentOptions = computed(() => props.agents.map(agent => ({ label: agent.label, value: agent.agentId })))

function emitPatch(patch: BlockFieldPatch): void {
  emit('patch', props.block.id, patch)
}

/** 多行字段的编辑草稿（产出路径 / 内联工作项）：受控输入每次击键都会把「解析后的数组」
 *  回填成 `:value`，换行在下一帧被抹掉，手敲永远打不出第二行（只能粘贴）。
 *  编辑期间保留原始文本（含空行与待提交的换行），失焦后交还模型值。 */
const writesDraft = ref<string | null>(null)
const itemsDraft = ref<string | null>(null)
watch([() => props.block.id, () => props.block.kind], () => {
  writesDraft.value = null
  itemsDraft.value = null
})

// ── 任务字段 ────────────────────────────────────────────────────────

const instructionMax = computed(() => config.instructionMaxLength)

/** 产出路径占位示例（目录名取 constants，句子本体在 ui.writesPlaceholder） */
const writesPlaceholder = computed(() => ui.writesPlaceholder.replace('{dir}', dirNames.mainText))

/** 产出声明：清空即去掉该字段（不留空数组，宿主对空数组是硬拒绝）。
 *  原始文本留在 writesDraft：受控输入若立刻回填解析结果，换行会在下一帧被抹掉。 */
function setWrites(text: string): void {
  writesDraft.value = text
  const writes = text.split('\n').map(line => line.trim()).filter(Boolean)
  emitPatch(writes.length > 0 ? { writes } : { writes: undefined })
}

// ── 循环字段 ────────────────────────────────────────────────────────

const sourceKinds = [
  { label: ui.sourceChaptersOutline, value: 'chapters:outline' },
  { label: ui.sourceChaptersBody, value: 'chapters:body' },
  { label: ui.sourceVolumes, value: 'volumes' },
  { label: ui.sourceFiles, value: 'files' },
  { label: ui.sourceManifest, value: 'manifest' },
  { label: ui.sourceCatalog, value: 'catalog' },
  { label: ui.sourceItems, value: 'items' },
]

const sourceKind = computed({
  get: () => loop.value ? sourceKeyOf(loop.value.source) : 'chapters:outline',
  set: (value: string) => { if (loop.value) emitPatch({ source: sourceFromKey(value) }) },
})

function sourceKeyOf(source: PipelineWorkSetSource): string {
  return source.kind === 'chapters' ? `chapters:${source.from}` : source.kind
}

/** 内联工作项：与产出路径同款编辑草稿，手敲换行不被解析结果回填抹掉 */
function setItems(text: string): void {
  itemsDraft.value = text
  patchSource({ items: text.split('\n').map(line => line.trim()).filter(Boolean) })
}

/** 切换重复对象：给出该对象的最小可用参数骨架（作者再按需改） */
function sourceFromKey(key: string): PipelineWorkSetSource {
  if (key.startsWith('chapters:')) return { kind: 'chapters', from: key.slice('chapters:'.length) === 'body' ? 'body' : 'outline' }
  if (key === 'volumes') return { kind: 'volumes' }
  if (key === 'files') return { kind: 'files', baseDir: dirNames.mainText, match: `*${dirNames.bodyFileExt}` }
  if (key === 'manifest') return { kind: 'manifest', file: `${dirNames.mainOutline}/章节清单.md` }
  if (key === 'catalog') return { kind: 'catalog', key: dirNames.design }
  return { kind: 'items', items: [] }
}

function patchSource(patch: Record<string, unknown>): void {
  if (!loop.value) return
  emitPatch({ source: { ...loop.value.source, ...patch } as PipelineWorkSetSource })
}

const selectOptions: Array<{ label: string; value: NonNullable<PipelineWorkSetSelect['only']> }> = [
  { label: ui.selectAll, value: 'all' },
  { label: ui.selectOnlyMissing, value: 'missing' },
  { label: ui.selectOnlyUnsatisfied, value: 'unsatisfied' },
]

const onlyValue = computed<PipelineWorkSetSelect['only']>({
  get: () => loop.value?.select?.only ?? 'all',
  set: (value) => patchSelect({ only: value }),
})

function patchSelect(patch: Partial<PipelineWorkSetSelect>): void {
  if (!loop.value) return
  emitPatch({ select: { ...(loop.value.select ?? {}), ...patch } })
}

// ── 范围位置区间（与运行弹窗同一份读写规则：全部 / 前 N / 后 N / 第 M–N） ──────────
const rangeModeOptions = [
  { label: ui.rangeModeAll, value: 'all' },
  { label: ui.rangeModeFirst, value: 'first' },
  { label: ui.rangeModeLast, value: 'last' },
  { label: ui.rangeModeRange, value: 'range' },
]

/** 已有 select 反推控件态（打开卡片即显示当前范围形态）。
 *  只在「卡片身份变化」时重播种：每次 applyRange 都会把 select 写回 props，若跟着 props 重播种，
 *  「第 M–N 项」填了一半（两键尚未齐备 → 写回空 select）就会被重置回「全部」，用户根本填不下去。 */
const rangeForm = ref<RangeFormState>(rangeFormFromSelect(loop.value?.select))
watch(() => props.block.id, () => {
  rangeForm.value = rangeFormFromSelect(loop.value?.select)
})

function applyRange(patch: { mode?: RangeMode, count?: number | null, start?: number | null }): void {
  const next: RangeFormState = { ...rangeForm.value, ...patch }
  rangeForm.value = next
  // 先清两个位置键再写解析结果：切换模式时不能残留上一种模式的键（「全部」必须两键都不写）
  emitPatch({ select: { ...(loop.value?.select ?? {}), limit: undefined, from: undefined, ...rangeSelectFromForm(next), only: loop.value?.select?.only } })
}

const rangeInvalid = computed(() => !rangeFormValid(rangeForm.value))

// ── 分组字段 ────────────────────────────────────────────────────────

const groupModeOptions: Array<{ label: string; value: PipelineGroupBlock['mode'] }> = [
  { label: ui.groupModeSequence, value: 'sequence' },
  { label: ui.groupModeParallel, value: 'parallel' },
]
</script>

<template>
  <article class="block-card" :class="{ disabled: !enabled }" :data-block-kind="props.block.kind">
    <header class="block-card-head">
      <n-tag size="tiny" round>{{ kindLabel }}</n-tag>
      <span class="block-card-head-spacer" />
      <n-switch
        size="small"
        :value="enabled"
        :aria-label="enabled ? ui.disableBlock : ui.enableBlock"
        @update:value="value => emit('toggle', props.block.id, value)"
      />
      <n-button
        size="tiny"
        quaternary
        :disabled="props.index <= 0"
        :aria-label="ui.moveUp"
        @click="emit('move', props.block.id, -1)"
      >
        <template #icon><n-icon><ArrowUp /></n-icon></template>
      </n-button>
      <n-button
        size="tiny"
        quaternary
        :disabled="props.index >= props.siblingCount - 1"
        :aria-label="ui.moveDown"
        @click="emit('move', props.block.id, 1)"
      >
        <template #icon><n-icon><ArrowDown /></n-icon></template>
      </n-button>
      <n-popconfirm @positive-click="emit('remove', props.block.id)">
        <template #trigger>
          <n-button
            size="tiny"
            quaternary
            type="error"
            :disabled="!props.canRemove"
            :aria-label="ui.removeBlock"
          >
            <template #icon><n-icon><Trash /></n-icon></template>
          </n-button>
        </template>
        {{ ui.removeBlockConfirm }}
      </n-popconfirm>
    </header>

    <div class="block-fields">
      <!-- 任务字段：目标 / 代理 / 产出（判定、上下文注入与修复全部由系统按目标自动决定） -->
      <template v-if="task">
        <label class="block-field">
          <span>{{ ui.goalLabel }}</span>
          <n-input
            type="textarea"
            size="small"
            :value="task.goal"
            :maxlength="instructionMax"
            :autosize="{ minRows: 3, maxRows: 10 }"
            :placeholder="ui.goalPlaceholder"
            @update:value="value => emitPatch({ goal: value })"
          />
          <p class="block-field-hint">{{ ui.hintGoal }}</p>
        </label>
        <label class="block-field">
          <span>{{ ui.agentLabel }}</span>
          <n-select
            size="small"
            filterable
            :value="task.agentId"
            :options="agentOptions"
            :disabled="props.agentsError !== null"
            :placeholder="props.agentsError ?? ui.agentPlaceholder"
            @update:value="value => emitPatch({ agentId: value })"
          />
          <p class="block-field-hint">{{ ui.hintAgent }}</p>
        </label>
        <label class="block-field">
          <span>{{ ui.writesLabel }}</span>
          <n-input
            type="textarea"
            size="small"
            :value="writesDraft ?? (task.writes ?? []).join('\n')"
            :autosize="{ minRows: 2, maxRows: 5 }"
            :placeholder="writesPlaceholder"
            @update:value="setWrites"
            @blur="writesDraft = null"
          />
          <p class="block-field-hint">{{ ui.hintWrites }}</p>
        </label>
        <!-- 可用变量：一行提示 + 悬浮展开完整表（目标与产出路径共用同一套占位符） -->
        <InstructionVariablesHelp />
      </template>

      <!-- 循环字段：重复对象 + 级联参数 + 范围 -->
      <template v-else-if="loop">
        <label class="block-field">
          <span>{{ ui.sourceLabel }}</span>
          <n-select size="small" :value="sourceKind" :options="sourceKinds" @update:value="value => sourceKind = value" />
          <p class="block-field-hint">{{ loop.source.kind.startsWith('chapters') ? ui.hintSourceChapters : ui.hintSource }}</p>
        </label>
        <template v-if="loop.source.kind === 'files'">
          <label class="block-field">
            <span>{{ ui.sourceFilesDir }}</span>
            <n-input size="small" :value="loop.source.baseDir" @update:value="value => patchSource({ baseDir: value })" />
          </label>
          <label class="block-field">
            <span>{{ ui.sourceFilesMatch }}</span>
            <n-input size="small" :value="loop.source.match" @update:value="value => patchSource({ match: value })" />
            <p class="block-field-hint">{{ ui.hintSourceFiles }}</p>
          </label>
        </template>
        <template v-else-if="loop.source.kind === 'manifest'">
          <label class="block-field">
            <span>{{ ui.sourceManifestFile }}</span>
            <n-input size="small" :value="loop.source.file" @update:value="value => patchSource({ file: value })" />
            <p class="block-field-hint">{{ ui.hintSourceManifest }}</p>
          </label>
        </template>
        <template v-else-if="loop.source.kind === 'catalog'">
          <label class="block-field">
            <span>{{ ui.sourceCatalogKey }}</span>
            <n-input size="small" :value="loop.source.key" @update:value="value => patchSource({ key: value })" />
            <p class="block-field-hint">{{ ui.hintSourceCatalog }}</p>
          </label>
        </template>
        <template v-else-if="loop.source.kind === 'items'">
          <label class="block-field">
            <span>{{ ui.sourceItemsList }}</span>
            <n-input
              type="textarea"
              size="small"
              :value="itemsDraft ?? loop.source.items.join('\n')"
              :autosize="{ minRows: 2, maxRows: 5 }"
              :placeholder="loop.source.items.length === 0 ? ui.emptyItems : ui.itemsPlaceholder"
              @update:value="setItems"
              @blur="itemsDraft = null"
            />
            <p class="block-field-hint">{{ ui.hintSourceItems }}</p>
          </label>
        </template>

        <label class="block-field">
          <span>{{ ui.selectLabel }}</span>
          <div class="block-range">
            <n-select class="block-range-mode" size="small" :value="rangeForm.mode" :options="rangeModeOptions" @update:value="value => applyRange({ mode: value })" />
            <template v-if="rangeForm.mode === 'range'">
              <n-input-number
                size="small"
                :value="rangeForm.start"
                :min="1"
                :placeholder="ui.rangeStartPlaceholder"
                clearable
                @update:value="value => applyRange({ start: typeof value === 'number' ? value : null })"
              />
              <span class="block-range-sep">–</span>
              <n-input-number
                size="small"
                :value="rangeForm.count"
                :min="1"
                :placeholder="ui.rangeEndPlaceholder"
                clearable
                @update:value="value => applyRange({ count: typeof value === 'number' ? value : null })"
              />
            </template>
            <n-input-number
              v-else-if="rangeForm.mode !== 'all'"
              class="block-range-count"
              size="small"
              :value="rangeForm.count"
              :min="1"
              :placeholder="ui.rangeCountPlaceholder"
              clearable
              @update:value="value => applyRange({ count: typeof value === 'number' ? value : null })"
            />
            <n-select class="block-range-only" size="small" :value="onlyValue" :options="selectOptions" @update:value="value => onlyValue = value" />
          </div>
          <p v-if="rangeInvalid" class="block-field-hint block-field-hint-error">{{ ui.rangeInvalidHint }}</p>
          <p class="block-field-hint">{{ ui.hintSelect }}</p>
        </label>
      </template>

      <!-- 分组字段：执行方式 -->
      <template v-else-if="group">
        <label class="block-field">
          <span>{{ ui.groupModeLabel }}</span>
          <n-select
            size="small"
            :value="group.mode"
            :options="groupModeOptions"
            @update:value="value => emitPatch({ mode: value })"
          />
          <p class="block-field-hint">{{ ui.hintGroupMode }}</p>
        </label>
      </template>
    </div>
  </article>
</template>

<style scoped>
.block-card {
  display: grid;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-2);
  border: 1px solid var(--ink-line);
  /* 区块类型色条（颜色即数据）：task=天蓝 / loop=紫 / group=琥珀，色相取 L4 分类色板单源 */
  border-left: 3px solid var(--block-hue, var(--ink-line-strong));
  border-radius: var(--ink-radius-md);
  background: var(--ink-surface-card);
}
/* 类型色条（按 data-block-kind，由宿主写入的无障碍/测试属性同源，不另造类名） */
.block-card[data-block-kind="task"] { --block-hue: var(--ink-cat-sky); }
.block-card[data-block-kind="loop"] { --block-hue: var(--ink-cat-violet); }
.block-card[data-block-kind="group"] { --block-hue: var(--ink-cat-amber); }
.block-card.disabled { opacity: 0.6; }
.block-card-head { display: flex; align-items: center; gap: var(--ink-sp-1); }
.block-card-head-spacer { flex: 1 1 auto; }
.block-fields { display: grid; gap: var(--ink-sp-2); }
.block-field { display: grid; grid-template-columns: 96px minmax(0, 1fr); align-items: center; gap: var(--ink-sp-2); }
.block-field > span { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
/* 字段含义说明：挂在控件下方（第二列），与控件保持贴身；不占第一列标签宽度 */
.block-field-hint {
  grid-column: 2;
  align-self: start;
  margin: calc(-1 * var(--ink-sp-1)) 0 0;
  color: var(--ink-text-disabled);
  font-size: var(--ink-fs-xs);
  line-height: 1.5;
}
.block-inline { display: flex; align-items: center; gap: var(--ink-sp-1); min-width: 0; }
.block-range { display: flex; align-items: center; gap: var(--ink-sp-1); min-width: 0; flex-wrap: wrap; }
/* 三件套同行：模式下拉按内容自适应、数量框吃掉剩余宽度、筛选下拉定宽（13 个汉字档） */
.block-range .n-select { flex: 0 1 auto; min-width: 96px; }
.block-range .n-select.block-range-only { flex: 0 0 132px; }
.block-range .n-input-number { flex: 1 1 64px; min-width: 0; }
.block-range-sep { color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.block-field-hint-error { color: var(--ink-error); }
</style>
