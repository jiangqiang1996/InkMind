<template>
  <n-modal
    v-model:show="dialogVisible"
    preset="card"
    class="ink-modal-sm table-picker-modal"
    title="插入表格"
    aria-label="插入表格"
    :mask-closable="true"
    :close-on-esc="false"
  >
    <div class="table-picker-body">
      <div ref="gridRef" class="table-picker-grid" @mouseleave="hover = { rows: 0, cols: 0 }">
        <div v-for="r in MAX_ROWS" :key="r" class="table-picker-row">
          <button
            v-for="c in MAX_COLS"
            :key="c"
            type="button"
            class="table-picker-cell"
            :class="{ active: r <= hover.rows && c <= hover.cols }"
            :data-row="r"
            :data-col="c"
            :tabindex="isActiveCell(r, c) ? 0 : -1"
            :aria-label="`${r} 行 ${c} 列`"
            @mouseenter="setActive(r, c)"
            @focus="setActive(r, c)"
            @keydown="handleCellKeydown($event, r, c)"
            @click="choose(r, c)"
          />
        </div>
      </div>
      <div class="table-picker-readout" aria-live="polite">
        <strong class="table-picker-value">{{ hover.rows > 0 ? `${hover.rows} × ${hover.cols}` : '—' }}</strong>
        <span class="table-picker-unit">{{ hover.rows > 0 ? '行 × 列' : '移动鼠标或用方向键选择行列' }}</span>
      </div>
    </div>
    <template #footer>
      <div class="table-picker-footer">
        <button type="button" class="table-picker-cancel" @click="dialogVisible = false">取消</button>
      </div>
    </template>
  </n-modal>
</template>

<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import { NModal } from 'naive-ui'
import { C } from '@shared/app-config'
import { useEscapeClose } from '../../composables/useEscapeClose'

const props = withDefaults(defineProps<{ visible: boolean }>(), { visible: false })
const emit = defineEmits<{
  'update:visible': [value: boolean]
  select: [size: { rows: number; cols: number }]
}>()

// 选择网格上限（交互规格：超出此规模用手写语法更省事）——真源 defaults/constants.json editor.tablePicker
const TABLE_PICKER = C().editor.tablePicker
const MAX_ROWS = TABLE_PICKER.rows
const MAX_COLS = TABLE_PICKER.cols

const dialogVisible = ref(props.visible)
useEscapeClose(() => dialogVisible.value, () => { dialogVisible.value = false })
const hover = ref<{ rows: number; cols: number }>({ rows: 0, cols: 0 })
/** 漫游焦点格（roving tabindex）：Tab 只停一格，方向键在网格内移动 */
const active = ref<{ rows: number; cols: number }>({ rows: 1, cols: 1 })
const gridRef = ref<HTMLElement | null>(null)

watch(() => props.visible, value => { dialogVisible.value = value })
watch(dialogVisible, value => { emit('update:visible', value) })
watch(() => props.visible, value => {
  if (!value) return
  hover.value = { rows: 0, cols: 0 }
  active.value = { rows: 1, cols: 1 }
  // 打开即把焦点放进网格：键盘用户不必先 Tab 过整栏控件
  void nextTick(() => cellAt(1, 1)?.focus())
})

function cellAt(rows: number, cols: number): HTMLButtonElement | null {
  return gridRef.value?.querySelector<HTMLButtonElement>(`[data-row="${rows}"][data-col="${cols}"]`) ?? null
}

function isActiveCell(rows: number, cols: number): boolean {
  return active.value.rows === rows && active.value.cols === cols
}

/** 高亮随指针/焦点移动；不改漫游格以外的 DOM 焦点（mouseenter 时指针不在焦点上） */
function setActive(rows: number, cols: number): void {
  active.value = { rows, cols }
  hover.value = { rows, cols }
}

/** 网格键盘导航：方向键移动一格，Home/End 跳到本行首/末格；Enter/Space 由原生按钮 click 选择 */
function handleCellKeydown(event: KeyboardEvent, rows: number, cols: number): void {
  let nextRows = rows
  let nextCols = cols
  switch (event.key) {
    case 'ArrowUp': nextRows = Math.max(1, rows - 1); break
    case 'ArrowDown': nextRows = Math.min(MAX_ROWS, rows + 1); break
    case 'ArrowLeft': nextCols = Math.max(1, cols - 1); break
    case 'ArrowRight': nextCols = Math.min(MAX_COLS, cols + 1); break
    case 'Home': nextCols = 1; break
    case 'End': nextCols = MAX_COLS; break
    default: return
  }
  event.preventDefault()
  setActive(nextRows, nextCols)
  cellAt(nextRows, nextCols)?.focus()
}

function choose(rows: number, cols: number): void {
  emit('select', { rows, cols })
  dialogVisible.value = false
}
</script>

<style scoped>
.table-picker-body { display: flex; align-items: center; gap: var(--ink-sp-4); }
.table-picker-grid { display: flex; flex-direction: column; gap: 3px; }
.table-picker-row { display: flex; gap: 3px; }
.table-picker-cell {
  width: 22px;
  height: 22px;
  padding: 0;
  border: 1px solid var(--ink-border);
  border-radius: var(--ink-radius-xs);
  background: var(--ink-bg-sub);
  cursor: pointer;
  transition: background var(--ink-duration-fast), border-color var(--ink-duration-fast);
}
.table-picker-cell:hover,
.table-picker-cell.active { border-color: var(--ink-accent-line); background: var(--ink-accent-soft); }
.table-picker-cell:focus-visible { outline: 2px solid var(--ink-accent); outline-offset: 0; }
/* 读数区：固定宽度避免行/列数变化时弹窗抖动 */
.table-picker-readout { display: flex; flex-direction: column; gap: var(--ink-sp-1); min-width: 96px; }
.table-picker-value { font-size: var(--ink-fs-hero); font-weight: 700; color: var(--ink-accent); font-variant-numeric: tabular-nums; line-height: 1; }
.table-picker-unit { font-size: var(--ink-fs-sm); color: var(--ink-text-sub); }
.table-picker-footer { display: flex; justify-content: flex-end; }
.table-picker-cancel {
  font: inherit;
  font-size: var(--ink-fs-sm);
  color: var(--ink-text);
  background: var(--ink-panel-raised);
  border: 1px solid var(--ink-border);
  border-radius: var(--ink-radius-sm);
  padding: 4px var(--ink-sp-3);
  cursor: pointer;
}
.table-picker-cancel:hover { border-color: var(--ink-accent-line); }
</style>
