<template>
  <section class="idea-diff-view" aria-label="双栏差异对比" @keydown.capture="handleKeydown">
    <div class="idea-diff-toolbar">
      <span class="idea-diff-mode">双栏对比 · 同步滚动</span>
      <div class="idea-diff-navigation">
        <button type="button" title="上一处差异（Shift+F7）" aria-label="上一处差异" :disabled="!differenceCount" @click="navigate(-1)"><ArrowUp /></button>
        <button type="button" title="下一处差异（F7）" aria-label="下一处差异" :disabled="!differenceCount" @click="navigate(1)"><ArrowDown /></button>
        <span class="idea-diff-position" aria-live="polite">{{ differenceCount ? `${activeDifference + 1} / ${differenceCount} 处差异` : '内容一致' }}</span>
      </div>
      <label><input v-model="collapsed" type="checkbox">折叠未改动区域</label>
      <label><input v-model="wrapped" type="checkbox">自动换行</label>
    </div>
    <div class="idea-diff-headings">
      <div><span>{{ originalLabel }}</span><span class="idea-diff-readonly">只读</span></div>
      <div><span>{{ modifiedLabel }}</span><span class="idea-diff-readonly">{{ readonly ? '只读' : '可编辑 · 保存后写入' }}</span></div>
    </div>
    <div ref="host" class="idea-diff-editor" />
    <div class="idea-diff-legend">
      <span class="legend-added">新增</span><span class="legend-modified">修改</span><span class="legend-deleted">删除</span>
      <span v-if="approximate" class="idea-diff-precision">大幅改动已聚合显示</span>
      <span v-if="!readonly" class="idea-diff-precision">两栏之间 ⟲ 可逐块回退，保留即接受</span>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import { ArrowUp, ArrowDown } from '@vicons/tabler'
import { Compartment, EditorState, type Range } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, lineNumbers, drawSelection, keymap, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { MergeView, getChunks, type DirectMergeConfig } from '@codemirror/merge'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { useTheme } from '../../composables/useTheme'

const props = withDefaults(defineProps<{
  original: string
  modified: string
  originalLabel?: string
  modifiedLabel?: string
  readonly?: boolean
}>(), { originalLabel: '原版本', modifiedLabel: '新版本', readonly: true })
const emit = defineEmits<{ 'update:modified': [content: string] }>()

const host = ref<HTMLElement | null>(null)
const collapsed = ref(true)
const wrapped = ref(true)
const differenceCount = ref(0)
const activeDifference = ref(0)
const approximate = ref(false)
const wrapping = new Compartment()
const editing = new Compartment()
const labels = new Compartment()
const theming = new Compartment()
let merge: MergeView | undefined
let updatingFromProps = false
// CM 语法高亮 token 面向浅底设计：暗色主题下须经 EditorView.darkTheme 切换 CM 基础主题
//（与 EditorCanvas 同口径），scoped CSS 只覆盖容器色，覆盖不到 CM 内部高亮色
const { theme: inkTheme } = useTheme()
const isDarkTheme = computed(() => inkTheme.value === 'dark')
let scrollFrame: number | undefined
// rAF 挂起期间到达的 scroll 事件暂存于此：尾随补偿，避免最后一个事件落在窗口内被丢弃导致双栏错位不自愈。
// 目标栏与位置成对暂存——挂起窗口内的后续事件可能来自另一栏，若只存位置，
// 尾随补偿会把值写进调度时的旧目标栏（方向颠倒），错位反而加剧
let pendingScroll: { target: EditorView; left: number } | undefined

// IDEA 的新增/修改/删除采用不同底色；CodeMirror 负责行对齐、行内差异与虚拟化。
// 仅为可见行添加语义装饰，整章比较保持按视口渲染。
function semanticLines(view: EditorView): DecorationSet {
  const state = getChunks(view.state)
  if (!state) return Decoration.none
  const decorations: Range<Decoration>[] = []
  const sideA = state.side === 'a'
  for (const range of view.visibleRanges) {
    for (const chunk of state.chunks) {
      const from = sideA ? chunk.fromA : chunk.fromB
      const to = sideA ? chunk.toA : chunk.toB
      // chunks 按位置升序：越过可见区间末尾即可提前退出（长章节滚动重建成本 O(可见块) 而非 O(全块)）
      if (from > range.to) break
      if (from === to || to <= range.from) continue
      // 增/删/改语义拆解为显式分支（禁嵌套三元）：双侧均有内容=改，仅本侧=删，仅对侧=增
      let kind: 'modified' | 'deleted' | 'added'
      if (chunk.fromA < chunk.toA && chunk.fromB < chunk.toB) kind = 'modified'
      else if (sideA) kind = 'deleted'
      else kind = 'added'
      const last = Math.min(to, range.to + 1, view.state.doc.length + 1)
      let line = view.state.doc.lineAt(Math.min(Math.max(from, range.from), view.state.doc.length))
      while (line.from < last) {
        decorations.push(Decoration.line({ class: `idea-diff-${kind}` }).range(line.from))
        if (line.number === view.state.doc.lines) break
        line = view.state.doc.line(line.number + 1)
      }
    }
  }
  return Decoration.set(decorations, true)
}

const semanticHighlight = ViewPlugin.fromClass(class {
  decorations: DecorationSet
  constructor(view: EditorView) { this.decorations = semanticLines(view) }
  update(update: ViewUpdate) {
    // 仅在文档/视口/chunks 变化时重建：update.transactions.length 恒真（任何派发都有事务），
    // 并入会让每次选区移动都全文重扫 chunk 装饰。
    // 编辑右栏时 @codemirror/merge 向左栏派发仅含 setChunks effect 的事务（文档与视口均未变），
    // setChunks 整体替换 getChunks 状态字段值、引用必变，按引用比较补上这类重建，
    // 否则左栏语义装饰停留在旧 chunks 的行范围直到滚动自愈
    if (update.docChanged || update.viewportChanged || getChunks(update.startState)?.chunks !== getChunks(update.state)?.chunks) {
      this.decorations = semanticLines(update.view)
    }
  }
}, { decorations: value => value.decorations })

function updatePosition(update: ViewUpdate) {
  const chunks = getChunks(update.state)?.chunks ?? []
  differenceCount.value = chunks.length
  approximate.value = chunks.some(chunk => !chunk.precise)
  activeDifference.value = Math.min(activeDifference.value, Math.max(0, chunks.length - 1))
  if (update.selectionSet) {
    const side = getChunks(update.state)?.side
    const position = update.state.selection.main.head
    const index = chunks.findIndex(chunk => position >= (side === 'a' ? chunk.fromA : chunk.fromB)
      && position <= (side === 'a' ? chunk.toA : chunk.toB))
    if (index >= 0) activeDifference.value = index
  }
}

function renderRevertControl() {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'idea-diff-revert'
  button.textContent = '⟲ 回退此块'
  button.title = '用左侧原文替换右侧本块改动（可撤销，可逐块取舍后保存）'
  button.setAttribute('aria-label', '回退此块改动')
  return button
}

function navigate(direction: number) {
  if (!merge?.chunks.length) return
  activeDifference.value = (activeDifference.value + direction + merge.chunks.length) % merge.chunks.length
  const chunk = merge.chunks[activeDifference.value]
  const anchorA = Math.min(chunk.fromA, merge.a.state.doc.length)
  const anchorB = Math.min(chunk.fromB, merge.b.state.doc.length)
  // 左栏只读：仅派发 scrollIntoView effect，不移动光标——selection 派发会触发 updatePosition
  // 的 selectionSet 分支二次重算 activeDifference，且编辑焦点应始终留在右栏（可编辑侧）
  merge.a.dispatch({ effects: EditorView.scrollIntoView(anchorA, { y: 'center' }) })
  merge.b.dispatch({ selection: { anchor: anchorB }, effects: EditorView.scrollIntoView(anchorB, { y: 'center' }) })
}

// 逐块回退由 @codemirror/merge 的 revertControls: 'a-to-b'（右栏块内控件）承担；
// 本组件只暴露导航（宿主无 ref 调用面）。
defineExpose({ navigate })

function handleKeydown(event: KeyboardEvent) {
  if (event.key !== 'F7') return
  event.preventDefault()
  event.stopPropagation()
  navigate(event.shiftKey ? -1 : 1)
}

function synchronizeHorizontal(event: Event) {
  if (!merge) return
  const source = event.target === merge.a.scrollDOM ? merge.a : merge.b
  const target = source === merge.a ? merge.b : merge.a
  if (scrollFrame !== undefined) {
    // 挂起窗口内：记录「目标栏 + 最新位置」对，由 rAF 回调补一次同步
    pendingScroll = { target, left: source.scrollDOM.scrollLeft }
    return
  }
  target.scrollDOM.scrollLeft = source.scrollDOM.scrollLeft
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = undefined
    if (pendingScroll && merge) {
      const pending = pendingScroll
      pendingScroll = undefined
      pending.target.scrollDOM.scrollLeft = pending.left
    }
  })
}

onMounted(() => {
  if (!host.value) return
  const common = [lineNumbers(), drawSelection(), semanticHighlight, history(), keymap.of([...defaultKeymap, ...historyKeymap]),
    wrapping.of(EditorView.lineWrapping), theming.of(EditorView.darkTheme.of(isDarkTheme.value)),
    EditorView.updateListener.of(updatePosition),
    EditorState.phrases.of({ '$ unchanged lines': '已折叠 $ 行未改动内容' })]
  const config: DirectMergeConfig = {
    parent: host.value,
    a: { doc: props.original, extensions: [...common, EditorState.readOnly.of(true), EditorView.editable.of(false),
      labels.of(EditorView.contentAttributes.of({ 'aria-label': props.originalLabel }))] },
    b: { doc: props.modified, extensions: [...common,
      editing.of([EditorState.readOnly.of(props.readonly), EditorView.editable.of(!props.readonly)]),
      labels.of(EditorView.contentAttributes.of({ 'aria-label': props.modifiedLabel })),
      EditorView.updateListener.of(update => {
        if (update.docChanged && !updatingFromProps) emit('update:modified', update.state.doc.toString())
      })] },
    gutter: true,
    revertControls: props.readonly ? undefined : 'a-to-b',
    renderRevertControl: props.readonly ? undefined : renderRevertControl,
    highlightChanges: true,
    collapseUnchanged: {},
  }
  merge = new MergeView(config)
  differenceCount.value = merge.chunks.length
  approximate.value = merge.chunks.some(chunk => !chunk.precise)
  merge.a.scrollDOM.addEventListener('scroll', synchronizeHorizontal)
  merge.b.scrollDOM.addEventListener('scroll', synchronizeHorizontal)
  // 挂载期不定位首处差异：打开对比即向右栏 dispatch 选区属抢占焦点/选区，非用户预期；
  // 定位统一交给 F7/导航按钮显式触发（内容换基线时的 navigate(0) 在下方 watcher 保留）
})

watch([() => props.original, () => props.modified], ([original, modified]) => {
  if (!merge) return
  updatingFromProps = true
  try {
    let changed = false
    // 右栏以编辑器文档为真源：宿主草稿经 update:modified 回显时 props.modified 与文档全等（跳过派发），
    // 仅宿主主动换基线（重置编辑/重新生成/切换对比主体）才回灌右栏。
    // 基线语义（无版本号下的固化约定）：本守卫无法区分「回显」与「内容恰好等于当前文档的外部更新」，
    // 但两者派发与否结果等价（内容全等，派发是空操作）——跳过不丢失任何外部更新；
    // 内容不同的外部更新一律按换基线回灌，会覆盖右栏在途编辑，这是宿主换基线的预期语义
    for (const [view, content] of [[merge.a, original], [merge.b, modified]] as const) {
      if (view.state.doc.toString() !== content) {
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: content } })
        changed = true
      }
    }
    if (changed) {
      // 整替重置 undo 为有意设计（注释固化）：宿主换基线（重置编辑/重新生成/切换对比主体）后，
      // 旧基线下的撤销栈已无意义——整替以单事务入栈，撤销仅回退到本次基线切换点，
      // 不跨基线回滚（跨基线对比与恢复走版本时间轴，不在本组件职责内）
      activeDifference.value = 0
      navigate(0)
    }
  } finally { updatingFromProps = false }
})
watch(() => props.readonly, readonly => {
  if (!merge) return
  merge.b.dispatch({ effects: editing.reconfigure([EditorState.readOnly.of(readonly), EditorView.editable.of(!readonly)]) })
  // 回退控件随只读态动态增删：readonly 下 ⟲ 按钮可绕过 readOnly 直接 dispatch 改写右栏。
  // 只传本次变更的键——MergeView.reconfigure 以「键是否存在于传入对象」为生效判据
  //（@codemirror/merge 的 `"collapseUnchanged" in config`），整份配置展开会把挂载初值的
  // collapseUnchanged: {} 一并重放：用户取消「折叠未改动区域」后（collapsed watcher 已置空），
  // 任何一次 readonly 变动都会把未改动区域重新折叠，而复选框仍显示未勾选
  merge.reconfigure({
    revertControls: readonly ? undefined : 'a-to-b',
    renderRevertControl: readonly ? undefined : renderRevertControl,
  })
})
watch([() => props.originalLabel, () => props.modifiedLabel], ([originalLabel, modifiedLabel]) => {
  if (!merge) return
  for (const [view, label] of [[merge.a, originalLabel], [merge.b, modifiedLabel]] as const) {
    view.dispatch({ effects: labels.reconfigure(EditorView.contentAttributes.of({ 'aria-label': label })) })
  }
})
watch(collapsed, value => { merge?.reconfigure({ collapseUnchanged: value ? {} : undefined }) })
watch(wrapped, value => {
  if (!merge) return
  for (const view of [merge.a, merge.b]) view.dispatch({ effects: wrapping.reconfigure(value ? EditorView.lineWrapping : []) })
})
watch(isDarkTheme, dark => {
  if (!merge) return
  for (const view of [merge.a, merge.b]) view.dispatch({ effects: theming.reconfigure(EditorView.darkTheme.of(dark)) })
})

onBeforeUnmount(() => {
  if (scrollFrame !== undefined) cancelAnimationFrame(scrollFrame)
  merge?.a.scrollDOM.removeEventListener('scroll', synchronizeHorizontal)
  merge?.b.scrollDOM.removeEventListener('scroll', synchronizeHorizontal)
  merge?.destroy()
  merge = undefined
})
</script>

<style scoped>
.idea-diff-view {
  display: flex;
  min-width: 0;
  min-height: 0;
  height: 100%;
  flex: 1;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--ink-line-strong);
  background: var(--ink-panel-raised);
  color: var(--ink-text);
  --diff-added: var(--ink-success);
  --diff-modified: var(--ink-diff-modified);
  --diff-deleted: var(--ink-error);
  --diff-added-bg: var(--ink-diff-add-bg);
  --diff-modified-bg: var(--ink-diff-modified-bg);
  --diff-deleted-bg: var(--ink-diff-del-bg);
}
.idea-diff-toolbar { display: flex; flex: 0 0 auto; align-items: center; flex-wrap: wrap; gap: var(--ink-sp-3); padding: var(--ink-sp-1) var(--ink-sp-2); border-bottom: 1px solid var(--ink-line); background: var(--ink-panel-sub); font-size: var(--ink-fs-xs); }
.idea-diff-mode { color: var(--ink-text-sub); }
.idea-diff-navigation { display: flex; align-items: center; gap: var(--ink-sp-1); margin-right: auto; }
.idea-diff-navigation button { display: grid; place-items: center; padding: var(--ink-sp-1); border: 0; border-radius: var(--ink-radius-xs); background: transparent; color: var(--ink-text-sub); cursor: pointer; }
.idea-diff-navigation :deep(svg) { width: var(--ink-sp-4); height: var(--ink-sp-4); }
.idea-diff-navigation button:hover:enabled { background: var(--ink-accent-soft); color: var(--ink-accent); }
.idea-diff-navigation button:disabled { color: var(--ink-text-disabled); cursor: default; }
.idea-diff-toolbar label { display: flex; align-items: center; gap: var(--ink-sp-1); cursor: pointer; white-space: nowrap; }
.idea-diff-toolbar input { accent-color: var(--ink-accent); }
.idea-diff-headings { display: grid; flex: 0 0 auto; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); background: var(--ink-panel-sub); border-bottom: 1px solid var(--ink-line); }
.idea-diff-headings > div { display: flex; min-width: 0; justify-content: space-between; align-items: center; gap: var(--ink-sp-2); padding: var(--ink-sp-2) var(--ink-sp-3); font-size: var(--ink-fs-xs); }
.idea-diff-headings > div + div { border-left: 1px solid var(--ink-line-strong); }
.idea-diff-headings > div > span:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.idea-diff-readonly { flex-shrink: 0; color: var(--ink-text-sub); font-size: var(--ink-fs-micro); }
.idea-diff-editor { min-height: 0; flex: 1; overflow: hidden; }
.idea-diff-editor :deep(.cm-mergeView) { height: 100%; overflow: auto; }
.idea-diff-editor :deep(.cm-mergeViewEditors) { gap: 1px; background: var(--ink-line-strong); }
.idea-diff-editor :deep(.cm-mergeViewEditor) { background: var(--ink-panel-raised); }
.idea-diff-editor :deep(.cm-editor) { color: var(--ink-text); background: var(--ink-panel-raised); outline: none; font: var(--ink-fs-sm)/1.7 var(--ink-font-mono); }
.idea-diff-editor :deep(.cm-scroller) { font-family: inherit; }
.idea-diff-editor :deep(.cm-content) { padding-block: var(--ink-sp-2); caret-color: var(--ink-text); }
.idea-diff-editor :deep(.cm-line) { padding-inline: var(--ink-sp-2); }
.idea-diff-editor :deep(.cm-gutters) { background: var(--ink-panel-sub); color: var(--ink-text-sub); border-right: 1px solid var(--ink-line); }
.idea-diff-editor :deep(.cm-gutterElement) { padding-inline: var(--ink-sp-1); }
.idea-diff-editor :deep(.cm-cursor) { border-left-color: var(--ink-text); }
.idea-diff-editor :deep(.cm-selectionBackground) { background: var(--ink-focus-ring); }
.idea-diff-editor :deep(.cm-merge-a .cm-changedLine) { background: var(--diff-deleted-bg); }
.idea-diff-editor :deep(.cm-merge-b .cm-changedLine) { background: var(--diff-added-bg); }
.idea-diff-editor :deep(.cm-line.idea-diff-modified) { background: var(--diff-modified-bg); }
.idea-diff-editor :deep(.cm-changedText) { background: color-mix(in srgb, var(--diff-modified) 24%, transparent); border-radius: var(--ink-radius-xs); }
.idea-diff-editor :deep(.idea-diff-added .cm-changedText) { background: color-mix(in srgb, var(--diff-added) 24%, transparent); }
.idea-diff-editor :deep(.idea-diff-deleted .cm-changedText) { background: color-mix(in srgb, var(--diff-deleted) 24%, transparent); }
.idea-diff-editor :deep(.cm-merge-a .cm-changedLineGutter) { background: var(--diff-deleted); }
.idea-diff-editor :deep(.cm-merge-b .cm-changedLineGutter) { background: var(--diff-added); }
.idea-diff-editor :deep(.cm-collapsedLines) { padding: var(--ink-sp-1); border-block: 1px dashed var(--ink-line-strong); background: var(--ink-panel-sub); color: var(--ink-text-sub); cursor: pointer; text-align: center; }
.idea-diff-editor :deep(.idea-diff-revert) { display: inline-block; padding: 0 var(--ink-sp-2); border: 1px solid var(--ink-line-strong); border-radius: var(--ink-radius-xs); background: var(--ink-panel-sub); color: var(--ink-text-sub); font-size: var(--ink-fs-micro); line-height: 1.8; white-space: nowrap; cursor: pointer; }
.idea-diff-editor :deep(.idea-diff-revert:hover) { border-color: var(--ink-accent); background: var(--ink-accent-soft); color: var(--ink-accent); }
.idea-diff-legend { display: flex; flex: 0 0 auto; gap: var(--ink-sp-3); padding: var(--ink-sp-1) var(--ink-sp-3); border-top: 1px solid var(--ink-line); color: var(--ink-text-sub); font-size: var(--ink-fs-micro); }
.idea-diff-legend > span::before { display: inline-block; width: var(--ink-sp-2); height: var(--ink-sp-2); margin-right: var(--ink-sp-1); border-radius: var(--ink-radius-xs); background: currentColor; content: ''; }
.legend-added { color: var(--diff-added); }
.legend-modified { color: var(--diff-modified); }
.legend-deleted { color: var(--diff-deleted); }
.idea-diff-legend .idea-diff-precision { margin-left: auto; }
.idea-diff-legend .idea-diff-precision::before { display: none; }
</style>
