<!-- 思考档位编辑器：自建模型「编辑/添加模型」弹窗使用。
     档位 id 限 pi-ai 协议七档（官方桥只认这七个键，其余被静默丢弃）；标签沿用既有中文名，
     未登记的档位原样显示（不新造译名、不丢信息）。 -->
<template>
  <div class="efforts-editor">
    <div v-for="(row, index) in rows" :key="row.level" class="efforts-row">
      <n-select
        :value="row.level"
        :options="levelOptions(row.level)"
        size="small"
        :disabled="disabled"
        class="efforts-level"
        @update:value="(level: string) => changeLevel(index, level)"
      />
      <n-input
        :value="row.wire"
        size="small"
        :disabled="disabled"
        :placeholder="row.level === 'off' ? UI.thinkingOff : UI.modelReasoningEffortsWirePlaceholder"
        :title="UI.modelReasoningEffortsWireTitle"
        class="ink-mono"
        @update:value="(value: string) => setWire(index, value)"
      />
      <n-button size="small" :disabled="disabled" @click="removeRow(index)">{{ FORM.rowRemove }}</n-button>
    </div>
    <n-button size="small" :disabled="disabled || rows.length >= THINKING_LEVELS.length" @click="addRow()">
      {{ UI.modelReasoningEffortsAdd }}
    </n-button>
    <span class="model-discovery-status">{{ hint }}</span>
  </div>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue'
import { C } from '@shared/app-config'
import { THINKING_LEVELS } from '@shared/reasoning-efforts'

interface Props {
  /** 档位表（档位 id → 该档实际发送的参数；undefined/空 = 未声明） */
  modelValue?: Record<string, string | null> | undefined
  disabled?: boolean
  /** 块说明文案（缺省用自建模型的通用说明） */
  hint?: string
}

const props = withDefaults(defineProps<Props>(), {
  modelValue: undefined,
  disabled: false,
  hint: '',
})

const emit = defineEmits<{ 'update:modelValue': [value: Record<string, string | null> | undefined] }>()

/** 设置窗口界面文案（真源 defaults/constants.json settings.ui） */
const UI = C().settings.ui
/** 表单按钮文案（真源 settings.form） */
const FORM = C().settings.form

/** 编辑器行（档位 id + 该档实际发送的参数；空串 = 未填） */
interface EffortRow {
  level: string
  wire: string
}

const rows = ref<EffortRow[]>([])
/** 最近一次对外发出的表：父级把它原样回传时据此识别「同一份值」，不重建行（否则输入被打断） */
const lastEmitted = ref<Record<string, string | null> | undefined>(undefined)

/** 两份档位表是否同值（键集与值逐项相同） */
function sameTable(left: Record<string, string | null> | undefined, right: Record<string, string | null> | undefined): boolean {
  if (left === right) return true
  if (!left || !right) return false
  const leftKeys = Object.keys(left)
  if (leftKeys.length !== Object.keys(right).length) return false
  return leftKeys.every(key => left[key] === right[key])
}

/** 外部表 → 编辑器行（按档位表声明顺序回填；「不思考」的空值回填为空串 = 未填） */
function rowsFromTable(table: Record<string, string | null> | undefined): EffortRow[] {
  if (!table) return []
  return Object.entries(table).map(([level, wire]) => ({ level, wire: typeof wire === 'string' ? wire : '' }))
}

/**
 * 编辑器行 → 档位表（无变体 = undefined = 未声明；「不思考」空值 = null）。
 * 值原样透传（不 trim）：输入过程中不吞空格、不打断光标；落盘前的归一由消费方做。
 */
function tableFromRows(list: EffortRow[]): Record<string, string | null> | undefined {
  if (list.length === 0) return undefined
  const table: Record<string, string | null> = {}
  for (const row of list) {
    table[row.level] = row.level === 'off' && !row.wire ? null : row.wire
  }
  return table
}

function publish(): void {
  const table = tableFromRows(rows.value)
  lastEmitted.value = table
  emit('update:modelValue', table)
}

// 外部表变化 → 重置编辑态（父级换模型/重新打开弹窗时同步；自己刚发出的那份不回灌）
watch(() => props.modelValue, table => {
  if (sameTable(table, lastEmitted.value)) return
  rows.value = rowsFromTable(table)
}, { immediate: true, deep: true })

/** 档位名选项（已占用的档位在他人行里不重复出现；标签取既有中文名，未登记的档位原样显示） */
function levelOptions(current: string) {
  const used = new Set(rows.value.map(row => row.level))
  return THINKING_LEVELS
    .filter(level => level === current || !used.has(level))
    .map(level => ({ label: level === 'off' ? UI.thinkingOff : (UI.thinkingLevelNames[level] ?? level), value: level }))
}

/** 新增变体：取第一个未占用档位；参数按档位名预填。 */
function addRow(): void {
  const used = new Set(rows.value.map(row => row.level))
  const level = THINKING_LEVELS.find(candidate => !used.has(candidate))
  if (level === undefined) return
  rows.value.push({ level, wire: level === 'off' ? '' : level })
  publish()
}

/** 删除变体行 */
function removeRow(index: number): void {
  rows.value.splice(index, 1)
  publish()
}

/** 改某行的档位名（下拉只列未占用档位，故不会撞名；参数保持用户已填值） */
function changeLevel(index: number, level: string): void {
  const row = rows.value[index]
  if (!row || row.level === level) return
  row.level = level
  publish()
}

/** 改某行的参数（原样透传，落盘前再归一） */
function setWire(index: number, wire: string): void {
  const row = rows.value[index]
  if (!row || row.wire === wire) return
  row.wire = wire
  publish()
}
</script>

<style scoped>
/* 变体编辑器：逐变体一行（变体名下拉 + 常量输入 + 移除），竖排占满字段宽 */
.efforts-editor {
  display: grid;
  gap: var(--ink-sp-2);
  width: 100%;
  justify-items: start;
}
.efforts-row {
  display: grid;
  grid-template-columns: 7em minmax(0, 1fr) auto;
  gap: var(--ink-sp-2);
  align-items: center;
  width: 100%;
}
.efforts-level { width: 7em; }
</style>
