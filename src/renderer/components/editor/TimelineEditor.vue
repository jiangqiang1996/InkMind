<template>
  <section class="timeline-editor" tabindex="-1" aria-label="时间轴编辑器" @keydown="onEditorKeydown">
    <header class="timeline-header">
      <span class="timeline-title">{{ path }}</span>
      <span v-if="saveState === 'dirty'" class="timeline-save-state is-dirty">未保存</span>
      <span v-else-if="saveState === 'saving'" class="timeline-save-state is-saving">保存中…</span>
      <span v-else-if="saveState === 'saved'" class="timeline-save-state is-saved">已保存</span>
      <span v-if="error" class="timeline-error" role="alert">{{ error }}</span>
      <div class="timeline-header-spacer" />
      <template v-if="mode === 'canvas'">
        <div class="timeline-view-switch" role="group" aria-label="时间轴视图">
          <button type="button" :class="{ active: view === 'chapter' }" :aria-pressed="view === 'chapter'" title="章节视图：按章号排布事件（每章一格）" @click="switchView('chapter')">章节视图</button>
          <button type="button" :class="{ active: view === 'time' }" :aria-pressed="view === 'time'" title="编年视图：按自定义时间刻度排布事件（刻度即轴）" @click="switchView('time')">编年视图</button>
        </div>
        <div class="timeline-orientation-switch" role="group" aria-label="时间轴朝向">
          <button type="button" :class="{ active: orientation === 'horizontal' }" :aria-pressed="orientation === 'horizontal'" title="横轴：时间自左向右，滚轮左右滚动" @click="setOrientation('horizontal')">横轴</button>
          <button type="button" :class="{ active: orientation === 'vertical' }" :aria-pressed="orientation === 'vertical'" title="竖轴：时间自上向下，滚轮上下滚动" @click="setOrientation('vertical')">竖轴</button>
        </div>
        <button type="button" class="timeline-chip" @click="addItem">＋ 事件</button>
        <button type="button" class="timeline-chip tl-marks-trigger" :aria-expanded="marksOpen" @click="marksOpen = !marksOpen">时间刻度（{{ doc.marks.length }}）</button>
        <div class="timeline-zoom" role="group" aria-label="视图缩放">
          <button type="button" class="timeline-zoom-btn" aria-label="缩小" :title="shortcut('缩小（Ctrl+滚轮；到可读下限为止）')" :disabled="!canZoomOut" @click="canvasRef?.zoomOut()">－</button>
          <span class="timeline-zoom-level" aria-label="当前缩放">{{ zoomPercent }}%</span>
          <button type="button" class="timeline-zoom-btn" aria-label="放大" :title="shortcut('放大（Ctrl+滚轮）')" :disabled="!canZoomIn" @click="canvasRef?.zoomIn()">＋</button>
          <button type="button" class="timeline-zoom-btn" :aria-label="fitLabel" :title="`${fitLabel}（不低于可读缩放）`" @click="canvasRef?.fit()">适应</button>
        </div>
      </template>
      <div class="timeline-mode-switch" role="group" aria-label="编辑模式">
        <button type="button" :class="{ active: mode === 'canvas' }" :aria-pressed="mode === 'canvas'" @click="switchToCanvas">画布</button>
        <button type="button" :class="{ active: mode === 'source' }" :aria-pressed="mode === 'source'" @click="switchToSource">源码</button>
      </div>
      <template v-if="mode === 'canvas'">
        <button type="button" class="timeline-chip" :disabled="!canUndo" :aria-label="shortcut('撤销（Ctrl+Z）')" :title="shortcut('撤销（Ctrl+Z）')" @click="undo">撤销</button>
        <button type="button" class="timeline-chip" :disabled="!canRedo" :aria-label="shortcut('重做（Ctrl+Shift+Z）')" :title="shortcut('重做（Ctrl+Shift+Z）')" @click="redo">重做</button>
      </template>
      <button type="button" class="timeline-chip" :disabled="saving || !stamp" :title="saving ? '正在保存' : !stamp ? '文件尚未加载完成，加载后可保存' : shortcut('保存（Ctrl+S）')" @click="saveActive">保存</button>
    </header>

    <div v-if="marksOpen" class="tl-marks-panel" role="dialog" aria-label="时间刻度">
      <p class="tl-marks-title">时间刻度（列表顺序即轴的顺序）</p>
      <p v-if="doc.marks.length === 0" class="tl-marks-empty">还没有刻度：添加如「天启元年」「星历 2177」「百年后」这样的时间点</p>
      <div v-for="(mark, index) in doc.marks" :key="mark.id" class="tl-mark-row">
        <span class="tl-mark-index">{{ index + 1 }}</span>
        <input
          :value="mark.label"
          class="tl-mark-input"
          :aria-label="`刻度 ${index + 1} 名称`"
          @focus="beginMarkEdit(mark.id)"
          @input="onMarkLabelInput(mark, $event)"
          @blur="commitMarkLabel(mark)"
          @keydown.enter="onMarkLabelEnter($event, mark)"
        >
        <button type="button" class="timeline-chip" :disabled="index === 0" aria-label="上移刻度" title="上移" @click="onMoveMark(mark.id, -1)">↑</button>
        <button type="button" class="timeline-chip" :disabled="index === doc.marks.length - 1" aria-label="下移刻度" title="下移" @click="onMoveMark(mark.id, 1)">↓</button>
        <button type="button" class="timeline-chip danger" aria-label="删除刻度" title="删除" @click="confirmRemoveMark(mark)">删除</button>
      </div>
      <div class="tl-marks-add">
        <input v-model="newMarkLabel" class="tl-mark-input" placeholder="新刻度名称，如 天启三年" aria-label="新刻度名称" @keydown.enter="onAddMarkEnter($event)">
        <button type="button" class="timeline-chip" @click="addMark">添加刻度</button>
      </div>
      <p class="tl-marks-hint">刻度是自由文本，适配任意纪年；删除刻度后，引用它的事件会变为「未定位」</p>
    </div>

    <p v-if="loading" class="timeline-state" role="status">正在读取时间轴…</p>
    <div v-else-if="readError" class="timeline-state">
      <p class="timeline-state-title">{{ readError }}</p>
      <button type="button" class="timeline-chip" @click="load()">重新加载</button>
    </div>
    <div v-else class="timeline-body">
      <template v-if="mode === 'canvas'">
        <div ref="mainRef" class="timeline-main">
          <TimelineCanvas
            ref="canvasRef"
            :view="view"
            :marks="doc.marks"
            :items="doc.items"
            :selected-id="selectedId"
            :orientation="orientation"
            @select="selectedId = $event"
            @move="onItemMove"
            @rename="onItemRename"
            @remove="onItemRemove"
            @open-chapter="openChapter"
            @slot-dblclick="onSlotDblClick"
            @context-menu="onCanvasMenu"
            @zoom-change="zoomPercent = $event"
          />
          <div v-if="doc.items.length === 0" class="timeline-empty">
            <p>从零排第一条时间轴</p>
            <p class="timeline-empty-hint">
              双击画布空白处就地新增；拖动条目改{{ view === 'chapter' ? '章号' : '刻度' }}，拖两端伸缩范围。
            </p>
            <div class="timeline-empty-actions">
              <button type="button" class="timeline-chip" @click="addItem">添加第一个事件</button>
              <button type="button" class="timeline-chip" @click="marksOpen = true">添加时间刻度</button>
            </div>
          </div>
          <div v-if="menu" class="timeline-menu" :style="menuStyle" role="menu" aria-label="操作菜单" @pointerdown.stop @contextmenu.prevent>
            <button
              v-for="entry in menuEntries"
              :key="entry.id"
              type="button"
              class="timeline-menu-item"
              :class="{ danger: entry.danger }"
              :disabled="entry.disabled"
              role="menuitem"
              @click="runMenu(entry)"
            >{{ entry.label }}</button>
          </div>
          <div v-if="dockGhost" class="tl-dock-ghost" :style="{ left: `${dockGhost.x}px`, top: `${dockGhost.y}px` }">{{ dockGhost.text }}</div>
        </div>
        <footer v-if="pendingItems.length > 0" class="tl-dock" aria-label="未定位事件">
          <span class="tl-dock-label">未定位事件</span>
          <button
            v-for="item in pendingItems"
            :key="item.id"
            type="button"
            class="tl-dock-chip"
            :class="{ 'is-selected': item.id === selectedId }"
            :title="`选中后填锚点，或拖到画布上落位`"
            @pointerdown="onChipPointerDown($event, item)"
          >{{ item.title === '' ? '（未命名）' : item.title }}</button>
          <span class="tl-dock-hint">拖到画布上落位，或选中后在检查器里填锚点</span>
        </footer>
        <aside v-if="selectedItem" class="timeline-inspector" aria-label="事件详情">
          <p class="timeline-inspector-anchor">当前锚点：{{ selectedAnchorLabel }}</p>
          <p class="timeline-inspector-hint">当前视图：{{ view === 'chapter' ? '章节视图（按章号排布）' : '编年视图（按时间刻度排布）' }}；两族锚点可并存，双锚条目即倒叙叙述</p>
          <label class="timeline-field">
            <span>标题</span>
            <input v-model="selectedItem.title" class="timeline-input" @input="onInspectorInput" @blur="endInspectorEdit" />
          </label>
          <label class="timeline-field">
            <span>时间短语（不解析，仅展示）</span>
            <input v-model="selectedItem.time" class="timeline-input" placeholder="如 卯时 / 三日后" @input="onInspectorInput" @blur="endInspectorEdit" />
          </label>
          <label class="timeline-field">
            <span>起始章号（留空 = 未定位）</span>
            <input v-model="chapterDraft" class="timeline-input" inputmode="numeric" placeholder="如 12" @change="commitChapterDraft" @keydown.enter.prevent="commitChapterDraft" />
          </label>
          <label class="timeline-field">
            <span>结束章号（可空；填了即跨章范围）</span>
            <input v-model="endChapterDraft" class="timeline-input" inputmode="numeric" placeholder="如 15" @change="commitEndChapterDraft" @keydown.enter.prevent="commitEndChapterDraft" />
          </label>
          <label class="timeline-field">
            <span>起始刻度</span>
            <select v-model="fromDraft" class="timeline-input" @change="commitFromDraft">
              <option value="">（未定位）</option>
              <option v-for="mark in doc.marks" :key="mark.id" :value="mark.id">{{ mark.label }}</option>
            </select>
          </label>
          <label class="timeline-field">
            <span>结束刻度（可空；填了即范围）</span>
            <select v-model="toDraft" class="timeline-input" :disabled="fromDraft === ''" @change="commitToDraft">
              <option value="">（无）</option>
              <option v-for="mark in doc.marks" :key="mark.id" :value="mark.id">{{ mark.label }}</option>
            </select>
          </label>
          <p v-if="doc.marks.length === 0" class="timeline-field-hint">还没有刻度，先在上方「时间刻度」里添加</p>
          <label class="timeline-field">
            <span>摘要</span>
            <textarea v-model="selectedItem.summary" class="timeline-textarea" rows="5" @input="onInspectorInput" @blur="endInspectorEdit" />
          </label>
          <div class="timeline-actions">
            <button v-if="selectedChapterEntry" type="button" class="timeline-chip" @click="openSelectedChapter">定位到章纲</button>
            <button v-if="isSelectedPositioned" type="button" class="timeline-chip" :title="clearAnchorTitle" @click="clearSelectedAnchor">移入未定位</button>
            <button type="button" class="timeline-chip" @click="askAiSelected">对 AI 下指令</button>
            <button type="button" class="timeline-chip danger" @click="removeSelected">删除事件</button>
          </div>
        </aside>
      </template>
      <JsonSourcePane
        v-else
        v-model="sourceDraft"
        :errors="sourceErrors"
        label="时间轴源码编辑器（JSON）"
        :hint="sourceHint"
        @update:model-value="onSourceInput"
      >
        <template #actions>
          <button type="button" class="timeline-chip" :disabled="sourceErrors.length > 0" @click="saveSource">保存</button>
          <button type="button" class="timeline-chip" :disabled="sourceErrors.length > 0" @click="applySourceAndReturn">应用并返回画布</button>
          <button type="button" class="timeline-chip" @click="discardSource">放弃草稿</button>
        </template>
      </JsonSourcePane>
    </div>
  </section>
</template>

<script setup lang="ts">
import { shortcut } from '@renderer/utils/shortcut'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { registerPendingSave } from '../../utils/pending-saves'
import { C } from '@shared/app-config'
import {
  clearChapterAnchor,
  clearTimeAnchor,
  countPendingItems,
  createTimelineDocument,
  createTimelineItem,
  createTimelineMark,
  isPositioned,
  itemSlotSpan,
  itemSpanLabel,
  markIndexOf,
  moveMark as moveMarkAt,
  nextItemId,
  nextMarkId,
  parseTimeline,
  removeMark as removeMarkAt,
  resolveTimelineView,
  serializeTimeline,
  type TimelineAxis,
  type TimelineDocument,
  type TimelineItem,
  type TimelineMark,
} from '@shared/timeline-format'
import { discreteMessage } from '../../composables/discrete'
import { useOutlineCasPersist } from '../../composables/useOutlineCasPersist'
import { useConfirmDialog } from '../../composables/useConfirmDialog'
import { useLocalHistory } from '../../composables/useLocalHistory'
import { registerEscapeLayer } from '../../utils/escape-layers'
import { describeThrown } from '../../utils/errors'
import { isImeComposing } from '../../utils/ime'
import { clampMenuPosition } from '../../utils/context-menu-position'
import { normalizeChapterKey, type ChapterIndexEntry } from '../../utils/outline-chapters'
import type { TimelineOrientation } from '../../utils/timeline-layout'
import JsonSourcePane from './JsonSourcePane.vue'
import TimelineCanvas from './TimelineCanvas.vue'

/**
 * 时间轴（.tl）：磁盘 JSON 为唯一真源，画布（自研离散槽位）与 JSON 源码两个编辑面共用
 * 同一读写通道（OUTLINE_READ/APPLY 带 mtime+hash 的 CAS 回写）。
 * 一份事件清单 + 两个视图：章节视图（按章号排布）与编年视图（按时间刻度排布）。
 * 条目可同时带两族锚点（`chapter`/`endChapter` 与 `from`/`to`）——双锚条目即倒叙叙述，
 * 在两个视图里各落其位；视图切换是纯读法切换：不改数据、不写盘、不做迁移转换。
 * 文件内的 `axis` 只是默认视图提示（作者/AI 声明），不约束条目形状。
 */
const props = defineProps<{ path: string; chapters?: Record<string, ChapterIndexEntry> }>()
const emit = defineEmits<{ 'ask-ai': [prompt: string]; 'open-chapter': [path: string] }>()
/** 应用内确认框（删除被引用刻度等破坏性动作）：与全仓其它确认入口同源，不用原生 window.confirm */
const { confirm } = useConfirmDialog()

interface TimelineCanvasApi {
  zoomIn: () => void
  zoomOut: () => void
  fit: () => void
  slotAtPoint: (clientX: number, clientY: number) => number | null
  revealSlot: (slot: number) => void
  /** 是否有正在进行的就地改名（改名期间不重载画布） */
  isEditing: () => boolean
}

/** 拖拽幽灵的定位宿主（.timeline-main，position:relative）：坐标必须相对它而非整个编辑器——
 *  编辑器根还包着头部与刻度面板，用它的矩形会让幽灵恒定偏移一个头部高度，与光标对不上。 */
const mainRef = ref<HTMLElement | null>(null)
const canvasRef = ref<TimelineCanvasApi | null>(null)

const loading = ref(true)
const readError = ref('')
const error = ref('')
const saving = ref(false)
const saveState = ref<'clean' | 'dirty' | 'saving' | 'saved'>('clean')
const stamp = ref<{ mtimeMs: number; hash: string } | null>(null)

const doc = ref<TimelineDocument>(createTimelineDocument())
const mode = ref<'canvas' | 'source'>('canvas')
const zoomPercent = ref(100)
/** 缩放上下限（画布侧按同一组常量钳制；按钮在端点置灰，明确告诉用户「已经到头了」） */
const zoomMinPercent = Math.round(C().timeline.zoomMin * 100)
const zoomMaxPercent = Math.round(C().timeline.zoomMax * 100)
const canZoomOut = computed(() => zoomPercent.value > zoomMinPercent)
const canZoomIn = computed(() => zoomPercent.value < zoomMaxPercent)
/** 当前视图（章节/编年）：纯读法态——不改数据、不写盘；按文件路径记忆（localStorage） */
const view = ref<TimelineAxis>('chapter')
/** 画布朝向（视图态，不进文件）：横轴=时间自左向右、竖轴=时间自上向下 */
const orientation = ref<TimelineOrientation>('horizontal')
const fitLabel = computed(() => (orientation.value === 'vertical' ? '适应高度' : '适应宽度'))
const marksOpen = ref(false)
const newMarkLabel = ref('')
const sourceDraft = ref('')
/** 源码面基线（画布/保存后的规范化文本）：草稿与基线不同即视为有未保存改动 */
const sourceBaseline = ref('')
const sourceErrors = ref<string[]>([])
const sourceDirty = computed(() => mode.value === 'source' && sourceDraft.value !== sourceBaseline.value)
const sourceHint = computed(() => (sourceDirty.value ? '有未保存的源码草稿' : '与磁盘一致'))

const history = useLocalHistory('', C().editor.localHistoryLimit)
const canUndo = history.canUndo
const canRedo = history.canRedo

const selectedId = ref<string | null>(null)
const selectedItem = computed<TimelineItem | null>(() => doc.value.items.find(item => item.id === selectedId.value) ?? null)
const isSelectedPositioned = computed(() => (selectedItem.value ? isPositioned(selectedItem.value, view.value, doc.value.marks) : false))
/** 当前视图下未定位的条目（该视图缺锚点者；另一族有锚点的条目照常进画布） */
const pendingItems = computed(() => doc.value.items.filter(item => !isPositioned(item, view.value, doc.value.marks)))
/** 锚点文案：两族都给（双锚条目显示「第30章 · 洪武元年」；未定位给明确字面） */
const selectedAnchorLabel = computed(() => {
  const item = selectedItem.value
  if (!item) return ''
  const parts = [itemSpanLabel(item, 'chapter', doc.value.marks), itemSpanLabel(item, 'time', doc.value.marks)]
    .filter(part => part !== '未定位')
  return parts.length > 0 ? parts.join(' · ') : '未定位'
})
/** 「移入未定位」的作用面提示：只清当前视图那一族锚点，另一族保留 */
const clearAnchorTitle = computed(() => (view.value === 'chapter'
  ? '清空章号锚点（移出章节视图；编年锚点保留）'
  : '清空刻度锚点（移出编年视图；章号锚点保留）'))

// 检查器草稿（章号/刻度选择进检查器前先落文本草稿，提交时校验）
const chapterDraft = ref('')
const endChapterDraft = ref('')
const fromDraft = ref('')
const toDraft = ref('')
/** 同一次聚焦会话内的连续输入合并为一条撤销记录（失焦即重置） */
let inspectorEditing = false
watch(
  () => {
    const item = selectedItem.value
    // 锚点子字段必须逐个进依赖：拖拽/快捷键会原地改已选中的同一条目（对象引用不变），
    // 只 watch(selectedItem) 不会触发重同步，草稿会停留在拖拽前的旧值，回车又以旧值覆盖模型。
    return [item?.id ?? '', item?.chapter ?? null, item?.endChapter ?? null, item?.from ?? null, item?.to ?? null].join('|')
  },
  () => {
    const item = selectedItem.value
    chapterDraft.value = item?.chapter != null ? String(item.chapter) : ''
    endChapterDraft.value = item?.endChapter != null ? String(item.endChapter) : ''
    fromDraft.value = item?.from ?? ''
    toDraft.value = item?.to ?? ''
    inspectorEditing = false
  },
  { immediate: true },
)
watch(selectedId, () => { inspectorEditing = false })

function chapterEntry(chapter: number | null): ChapterIndexEntry | null {
  if (chapter === null) return null
  const key = normalizeChapterKey(String(chapter))
  return key ? props.chapters?.[key] ?? null : null
}

/** 模型变更后的统一收口：撤销快照 + 脏标记 + 防抖保存 */
function afterModelMutation(): void {
  history.record(serializeTimeline(doc.value))
  saveState.value = 'dirty'
  schedulePersist()
}

// ── 工具栏动作 ──
function addItem(): void {
  const model = createTimelineItem('新事件')
  model.id = nextItemId(doc.value.items)
  doc.value.items.push(model)
  selectedId.value = model.id
  afterModelMutation()
}
function onSlotDblClick(slot: number): void {
  if (view.value === 'time' && doc.value.marks.length === 0) {
    marksOpen.value = true
    discreteMessage.info('先添加一个时间刻度，再把事件放上去')
    return
  }
  addItemAtSlot(slot)
}
function addItemAtSlot(slot: number): void {
  const model = createTimelineItem('新事件')
  model.id = nextItemId(doc.value.items)
  applySlotSpan(model, slot, slot)
  doc.value.items.push(model)
  selectedId.value = model.id
  afterModelMutation()
}
/** 槽位区间 → 锚点字段（只写当前视图那一族；另一族锚点原样保留——倒叙条目即两族并存） */
function applySlotSpan(item: TimelineItem, start: number, end: number): void {
  if (view.value === 'chapter') {
    item.chapter = start + 1
    item.endChapter = end > start ? end + 1 : null
    return
  }
  item.from = doc.value.marks[start]?.id ?? null
  item.to = end > start ? doc.value.marks[end]?.id ?? null : null
}
function onItemMove(id: string, start: number, end: number): void {
  const item = doc.value.items.find(candidate => candidate.id === id)
  if (!item) return
  applySlotSpan(item, start, end)
  selectedId.value = id
  afterModelMutation()
}
function onItemRename(id: string, title: string): void {
  const item = doc.value.items.find(candidate => candidate.id === id)
  if (!item || item.title === title) return
  item.title = title
  afterModelMutation()
}
function onItemRemove(id: string): void {
  const index = doc.value.items.findIndex(item => item.id === id)
  if (index < 0) return
  doc.value.items.splice(index, 1)
  if (selectedId.value === id) selectedId.value = null
  afterModelMutation()
}
/**
 * 视图切换：纯读法——不改数据、不写盘、不进版本历史（两族锚点都在条目上，切视图只是换排布坐标）。
 * 编年视图若无刻度则自动打开刻度面板（否则用户面对空画布不知从哪下手）。
 */
function switchView(next: TimelineAxis): void {
  if (view.value === next) return
  view.value = next
  saveViewPreference(next)
  if (next === 'time' && doc.value.marks.length === 0) marksOpen.value = true
  // 槽位布局整体换了：滚动位置在新视图里没有意义，滚到首个定位条目
  void nextTick(() => revealContent())
  const pending = countPendingItems(doc.value, next)
  if (pending > 0) {
    discreteMessage.info(`已切到${next === 'chapter' ? '章节' : '编年'}视图；${pending} 个事件在该视图下缺锚点，暂列「未定位」`)
  }
}

// ── 视图记忆（纯读法态：按文件路径存 localStorage，与画布朝向同款）──
/** 视图记忆键：前缀单一来源 C().storageKeys.timelineView，后接文件路径（按文件各记各的） */
function viewStorageKey(path: string): string {
  return `${C().storageKeys.timelineView}${path}`
}
function loadViewPreference(path: string): TimelineAxis | undefined {
  try {
    const raw = localStorage.getItem(viewStorageKey(path))
    return raw === 'chapter' || raw === 'time' ? raw : undefined
  } catch {
    return undefined
  }
}
function saveViewPreference(next: TimelineAxis): void {
  try {
    localStorage.setItem(viewStorageKey(props.path), next)
  } catch {
    /* localStorage 不可用（隐私模式/配额）：本次会话内仍生效，不阻断 */
  }
}

// ── 画布朝向（纯视图态：只决定时间走向与滚动方向，不进 .tl 文件）──
/** 朝向记忆键：前缀单一来源 C().storageKeys.timelineOrientation，后接文件路径（按文件各记各的） */
function orientationStorageKey(path: string): string {
  return `${C().storageKeys.timelineOrientation}${path}`
}
function loadOrientation(path: string): TimelineOrientation {
  try {
    return localStorage.getItem(orientationStorageKey(path)) === 'vertical' ? 'vertical' : 'horizontal'
  } catch {
    return 'horizontal'
  }
}
function setOrientation(next: TimelineOrientation): void {
  if (orientation.value === next) return
  orientation.value = next
  try {
    localStorage.setItem(orientationStorageKey(props.path), next)
  } catch {
    /* localStorage 不可用（隐私模式/配额）：本次会话内仍生效，不阻断 */
  }
}
watch(() => props.path, path => { orientation.value = loadOrientation(path) }, { immediate: true })

// ── 停靠条（未定位事件；拖入画布落位）──
const dockGhost = ref<{ x: number; y: number; text: string } | null>(null)
let dockDrag: { itemId: string; startX: number; startY: number; moved: boolean } | null = null
function detachChipDragListeners(): void {
  window.removeEventListener('pointermove', onChipPointerMove)
  window.removeEventListener('pointerup', onChipPointerUp)
  window.removeEventListener('pointercancel', onChipPointerCancel)
  window.removeEventListener('blur', onChipPointerCancel)
}
function onChipPointerDown(event: PointerEvent, item: TimelineItem): void {
  if (event.button !== 0) return
  selectedId.value = item.id
  dockDrag = { itemId: item.id, startX: event.clientX, startY: event.clientY, moved: false }
  ;(event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId)
  window.addEventListener('pointermove', onChipPointerMove)
  window.addEventListener('pointerup', onChipPointerUp)
  window.addEventListener('pointercancel', onChipPointerCancel)
  window.addEventListener('blur', onChipPointerCancel)
}
function onChipPointerMove(event: PointerEvent): void {
  if (!dockDrag) return
  const dx = event.clientX - dockDrag.startX
  const dy = event.clientY - dockDrag.startY
  if (!dockDrag.moved && Math.abs(dx) < 4 && Math.abs(dy) < 4) return
  dockDrag.moved = true
  const rect = mainRef.value?.getBoundingClientRect()
  if (!rect) return
  const item = doc.value.items.find(candidate => candidate.id === dockDrag?.itemId)
  dockGhost.value = { x: event.clientX - rect.left + 8, y: event.clientY - rect.top + 8, text: item && item.title !== '' ? item.title : '（未命名）' }
}
function onChipPointerCancel(): void {
  detachChipDragListeners()
  dockDrag = null
  dockGhost.value = null
}
function onChipPointerUp(event: PointerEvent): void {
  detachChipDragListeners()
  const current = dockDrag
  dockDrag = null
  dockGhost.value = null
  if (!current || !current.moved) return
  const slot = canvasRef.value?.slotAtPoint(event.clientX, event.clientY) ?? null
  if (slot === null) return
  if (view.value === 'time' && doc.value.marks.length === 0) {
    marksOpen.value = true
    discreteMessage.info('先添加一个时间刻度，再把事件放上去')
    return
  }
  onItemMove(current.itemId, slot, slot)
}

// ── 时间刻度管理 ──
/** 刻度名「上次已提交值」台账（按刻度 id）：清空名称后提交时回退到此值。
 *  不能只靠一次性焦点备份——提交后即清空备份，同一焦点会话内「改名 → Enter → 清空 → Enter」
 *  会退化到占位文案「新刻度」，把真实刻度名直接覆盖掉（实测数据损坏）。
 *  台账三条更新点：聚焦时以当前模型值覆盖（撤销/重做/热刷新后自动对齐）、提交成功时写终值、
 *  新增刻度时写初始值；条目数受 maxMarks 约束，不构成泄漏。 */
const markLabelBackups = new Map<string, string>()
/** 正在输入的刻度名：失焦/回车正常提交；组件卸载时补提交，避免未失焦的最后输入随卸载丢失 */
let editingMark: TimelineMark | null = null
function beginMarkEdit(id: string): void {
  const mark = doc.value.marks.find(candidate => candidate.id === id)
  editingMark = mark ?? null
  if (mark) markLabelBackups.set(id, mark.label)
}
function onMarkLabelInput(mark: TimelineMark, event: Event): void {
  mark.label = (event.target as HTMLInputElement).value
  editingMark = mark
  // 输入即标脏并按防抖落盘（与检查器输入同口径）：切标签/卸载时补落盘不会丢最后改名
  saveState.value = 'dirty'
  if (mark.label.trim() === '') {
    // 空名在提交时回退备份，不得经防抖写入空标签
    window.clearTimeout(saveTimer)
    saveTimer = undefined
    return
  }
  schedulePersist()
}
/** 持久化前把正在输入的刻度名收口为合法标签，避免 Ctrl+S/关窗把空标签写入磁盘 */
function normalizeEditingMark(): void {
  const mark = editingMark
  if (!mark) return
  editingMark = null
  const trimmed = mark.label.trim()
  if (trimmed !== '') {
    mark.label = trimmed
    markLabelBackups.set(mark.id, trimmed)
    return
  }
  const fallback = markLabelBackups.get(mark.id)
  mark.label = fallback ?? '新刻度'
  markLabelBackups.set(mark.id, mark.label)
  discreteMessage.warning('刻度名称不能为空')
}

function commitMarkLabel(mark: TimelineMark): void {
  if (editingMark === mark) editingMark = null
  const trimmed = mark.label.trim()
  if (trimmed === '') {
    const fallback = markLabelBackups.get(mark.id)
    if (fallback !== undefined) {
      mark.label = fallback
      discreteMessage.warning('刻度名称不能为空')
      // 输入期间已置 dirty：恢复原名后统一收口（记录当前快照并落盘，避免脏态悬挂）
      afterModelMutation()
      return
    }
    // 台账缺席只可能来自异常路径（无聚焦即编辑）：保守回退占位文案，不落空串
    mark.label = '新刻度'
    discreteMessage.warning('刻度名称不能为空')
    afterModelMutation()
    return
  }
  const previous = markLabelBackups.get(mark.id)
  mark.label = trimmed
  markLabelBackups.set(mark.id, trimmed)
  // 输入事件已即时改模型：此处只负责落盘（git 式历史按内容去重，重复提交无副作用）
  if (previous === trimmed) return
  afterModelMutation()
}
function addMark(): void {
  const label = newMarkLabel.value.trim()
  if (label === '') {
    discreteMessage.warning('刻度名称不能为空')
    return
  }
  if (doc.value.marks.length >= C().timeline.maxMarks) {
    discreteMessage.warning(`刻度数量已达上限（${C().timeline.maxMarks}）`)
    return
  }
  const mark = createTimelineMark(label)
  mark.id = nextMarkId(doc.value.marks)
  doc.value.marks.push(mark)
  markLabelBackups.set(mark.id, label)
  newMarkLabel.value = ''
  afterModelMutation()
}
/** 刻度名的两个 Enter 入口（已有刻度改名 / 新增刻度）：IME 合成期放行给输入法 */
function onMarkLabelEnter(event: KeyboardEvent, mark: TimelineMark): void {
  if (isImeComposing(event)) return
  event.preventDefault()
  commitMarkLabel(mark)
}
function onAddMarkEnter(event: KeyboardEvent): void {
  if (isImeComposing(event)) return
  event.preventDefault()
  addMark()
}
function onMoveMark(id: string, delta: number): void {
  if (moveMarkAt(doc.value, id, delta)) afterModelMutation()
}
async function confirmRemoveMark(mark: TimelineMark): Promise<void> {
  const referenced = doc.value.items.filter(item => item.from === mark.id || item.to === mark.id).length
  if (referenced > 0) {
    // 应用内确认框（useConfirmDialog → naive dialog）：window.confirm 走 Chromium 原生弹窗，
    // 与应用主题/排版完全脱节，全仓统一不用原生确认框
    const ok = await confirm({
      title: '删除刻度',
      content: `「${mark.label}」被 ${referenced} 个事件引用，删除后它们会变为「未定位」。继续删除吗？`,
      positiveText: '删除',
      negativeText: '取消',
    })
    if (!ok) return
  }
  if (removeMarkAt(doc.value, mark.id)) {
    afterModelMutation()
  }
}

// ── 右键菜单 ──
interface MenuEntry { id: string; label: string; danger?: boolean; disabled?: boolean; action: () => void }
const menu = ref<{ x: number; y: number; itemId: string | null; slot: number } | null>(null)
function onCanvasMenu(payload: { x: number; y: number; itemId: string | null; slot: number }): void {
  menu.value = payload
  if (payload.itemId) selectedId.value = payload.itemId
}
const menuEntries = computed<MenuEntry[]>(() => {
  const current = menu.value
  if (!current) return []
  if (current.itemId === null) {
    const entries: MenuEntry[] = [
      { id: 'add', label: '在此新增事件', action: () => addItemAtSlot(current.slot) },
      { id: 'marks', label: '管理时间刻度', action: () => { marksOpen.value = true } },
    ]
    entries.push({ id: 'fit', label: fitLabel.value, action: () => canvasRef.value?.fit() })
    return entries
  }
  const model = doc.value.items.find(item => item.id === current.itemId) ?? null
  const entry = model ? chapterEntry(model.chapter) : null
  return [
    { id: 'open-chapter', label: '定位到章纲', disabled: !entry, action: () => { if (entry) emit('open-chapter', entry.path) } },
    { id: 'clear-anchor', label: '移入未定位', disabled: !model || !isPositioned(model, view.value, doc.value.marks), action: () => { selectedId.value = current.itemId; clearSelectedAnchor() } },
    { id: 'ask-ai', label: '对 AI 下指令', action: () => { selectedId.value = current.itemId; askAiSelected() } },
    { id: 'remove', label: '删除事件', danger: true, action: () => { selectedId.value = current.itemId; void removeSelected() } },
  ]
})
/** 菜单钳制在画布容器内（容器 overflow:hidden，靠边时不做钳制会让末项被裁掉） */
const menuStyle = computed(() => {
  const current = menu.value
  if (!current) return {}
  const main = mainRef.value
  const position = clampMenuPosition(current.x, current.y, menuEntries.value.length, {
    width: main?.clientWidth ?? window.innerWidth,
    height: main?.clientHeight ?? window.innerHeight,
  })
  return { left: `${position.x}px`, top: `${position.y}px` }
})
function runMenu(entry: MenuEntry): void {
  menu.value = null
  entry.action()
}
function onDocumentPointerDown(event: PointerEvent): void {
  if (!menu.value) return
  const target = event.target as Element | null
  if (target?.closest('.timeline-menu')) return
  menu.value = null
}

// ── 检查器 ──
function onInspectorInput(): void {
  saveState.value = 'dirty'
  const snapshot = serializeTimeline(doc.value)
  if (!inspectorEditing) {
    history.record(snapshot)
    inspectorEditing = true
  } else {
    history.amend(snapshot)
  }
  schedulePersist()
}
function endInspectorEdit(): void {
  inspectorEditing = false
}
function commitChapterDraft(): void {
  const item = selectedItem.value
  if (!item) return
  const raw = chapterDraft.value.trim()
  if (raw === '') {
    item.chapter = null
    item.endChapter = null
    endChapterDraft.value = ''
    afterModelMutation()
    return
  }
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1) {
    discreteMessage.warning('章号必须是 1 起的整数')
    chapterDraft.value = item.chapter != null ? String(item.chapter) : ''
    return
  }
  if (value === item.chapter) return
  item.chapter = value
  if (item.endChapter !== null && item.endChapter < value) item.endChapter = null
  endChapterDraft.value = item.endChapter != null ? String(item.endChapter) : ''
  afterModelMutation()
}
function commitEndChapterDraft(): void {
  const item = selectedItem.value
  if (!item) return
  const raw = endChapterDraft.value.trim()
  if (raw === '') {
    if (item.endChapter !== null) {
      item.endChapter = null
      afterModelMutation()
    }
    return
  }
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1) {
    discreteMessage.warning('章号必须是 1 起的整数')
    endChapterDraft.value = item.endChapter != null ? String(item.endChapter) : ''
    return
  }
  if (item.chapter === null) {
    discreteMessage.warning('先填起始章号再填结束章号')
    endChapterDraft.value = ''
    return
  }
  if (value < item.chapter) {
    discreteMessage.warning('结束章号不能小于起始章号')
    endChapterDraft.value = item.endChapter != null ? String(item.endChapter) : ''
    return
  }
  if (value === item.chapter) {
    item.endChapter = null
    endChapterDraft.value = ''
    afterModelMutation()
    return
  }
  if (value === item.endChapter) return
  item.endChapter = value
  afterModelMutation()
}
function commitFromDraft(): void {
  const item = selectedItem.value
  if (!item) return
  const value = fromDraft.value === '' ? null : fromDraft.value
  if (value === item.from) return
  item.from = value
  // 清空起始刻度 = 事件回到未定位：结束刻度必须一并清掉。
  // 保留 to 会写出「有 to 无 from」的非法锚点（serializeTimeline 省略 from、validateItemAnchors 报错），
  // 整份 .tl 之后无法解析；该分支的界面也无法再把悬空 to 清掉（结束刻度在未定位时禁用）。
  if (value === null) {
    item.to = null
  } else if (item.to !== null && markIndexOf(doc.value.marks, item.to) < markIndexOf(doc.value.marks, value)) {
    item.to = null
  }
  toDraft.value = item.to ?? ''
  afterModelMutation()
}
function commitToDraft(): void {
  const item = selectedItem.value
  if (!item) return
  const value = toDraft.value === '' ? null : toDraft.value
  if (value === item.to) return
  // 起始刻度缺失时先拒绝：markIndexOf(null) 恒为 -1，靠下标比较兜不住（合法值下标恒 >= 0），
  // 放行会写出「有 to 无 from」的非法锚点（serializeTimeline 省略 from，整份 .tl 无法解析）
  if (item.from === null) {
    discreteMessage.warning('先填起始刻度再填结束刻度')
    toDraft.value = ''
    return
  }
  if (value !== null && markIndexOf(doc.value.marks, value) <= markIndexOf(doc.value.marks, item.from)) {
    if (value !== item.from) discreteMessage.warning('结束刻度不能早于起始刻度')
    toDraft.value = ''
    return
  }
  item.to = value
  afterModelMutation()
}
const selectedChapterEntry = computed<ChapterIndexEntry | null>(() => {
  const item = selectedItem.value
  if (!item) return null
  return chapterEntry(item.chapter)
})
function openSelectedChapter(): void {
  const entry = selectedChapterEntry.value
  if (entry) emit('open-chapter', entry.path)
}
function openChapter(chapter: number): void {
  const entry = chapterEntry(chapter)
  if (entry) emit('open-chapter', entry.path)
}
/** 「移入未定位」：只清当前视图那一族锚点，另一族保留（双锚条目退出一个视图不牵连另一个） */
function clearSelectedAnchor(): void {
  const item = selectedItem.value
  if (!item) return
  if (view.value === 'chapter') clearChapterAnchor(item)
  else clearTimeAnchor(item)
  afterModelMutation()
}
async function removeSelected(): Promise<void> {
  const item = selectedItem.value
  if (!item) return
  const ok = await confirm({
    title: '删除事件',
    content: `确定删除事件「${item.title || '（未命名）'}」吗？删除后可从版本历史恢复。`,
    positiveText: '删除',
    negativeText: '取消',
  })
  if (!ok) return
  onItemRemove(item.id)
}
function askAiSelected(): void {
  const item = selectedItem.value
  if (!item) return
  emit('ask-ai', `修改时间轴 ${props.path} 中的「${item.title || '（未命名）'}」事件：`)
}

// ── 撤销 / 重做（会话内本地栈，快照 = 序列化文档）──
function undo(): void {
  const snapshot = history.undo()
  if (snapshot === null) return
  const parsed = parseTimeline(snapshot)
  if (!parsed.ok) return
  editingMark = null
  inspectorEditing = false
  doc.value = parsed.doc
  selectedId.value = null
  saveState.value = 'dirty'
  schedulePersist()
}
function redo(): void {
  const snapshot = history.redo()
  if (snapshot === null) return
  const parsed = parseTimeline(snapshot)
  if (!parsed.ok) return
  editingMark = null
  inspectorEditing = false
  doc.value = parsed.doc
  selectedId.value = null
  saveState.value = 'dirty'
  schedulePersist()
}

// ── 源码面 ──
function switchToSource(): void {
  if (mode.value === 'source') return
  menu.value = null
  marksOpen.value = false
  sourceBaseline.value = serializeTimeline(doc.value)
  sourceDraft.value = sourceBaseline.value
  validateSource(sourceDraft.value)
  mode.value = 'source'
}
function validateSource(value: string): void {
  const parsed = parseTimeline(value)
  sourceErrors.value = parsed.ok ? [] : parsed.errors
}
function onSourceInput(value: string): void {
  validateSource(value)
  window.clearTimeout(saveTimer)
  saveTimer = undefined
  if (sourceErrors.value.length === 0 && value !== sourceBaseline.value) {
    // 合法即自动落盘（走源码采纳通道，绝不回写旧模型）；非法停在草稿态并显式报错
    saveState.value = 'dirty'
    saveTimer = window.setTimeout(() => { saveTimer = undefined; void saveSource() }, C().editor.saveDebounceMs)
  }
}
async function saveSource(): Promise<boolean> {
  for (;;) {
    const submitted = sourceDraft.value
    const parsed = parseTimeline(submitted)
    if (!parsed.ok) {
      sourceErrors.value = parsed.errors
      discreteMessage.warning('源码不是合法格式，未保存')
      return false
    }
    const canonical = serializeTimeline(parsed.doc)
    const ok = await persist(canonical)
    if (!ok) return false
    const previousAxis = doc.value.axis
    doc.value = parsed.doc
    selectedId.value = null
    // 源码面改 `axis`（文件声明的默认视图）即改视图：这是用户显式声明的读法，随之生效
    if (parsed.doc.axis !== previousAxis) {
      view.value = parsed.doc.axis
      saveViewPreference(parsed.doc.axis)
    }
    sourceBaseline.value = canonical
    sourceErrors.value = []
    history.reset(canonical)
    if (sourceDraft.value === submitted) {
      sourceDraft.value = canonical
      return true
    }
    // 保存期间继续敲入的新草稿不得被旧保存回写覆盖：保留草稿并继续保存最新版本；
    // 新草稿非法则停在 dirty 等用户修正
    validateSource(sourceDraft.value)
    if (sourceErrors.value.length > 0) {
      saveState.value = 'dirty'
      return false
    }
    const latest = parseTimeline(sourceDraft.value)
    if (latest.ok && serializeTimeline(latest.doc) === canonical) {
      sourceDraft.value = canonical
      return true
    }
  }
}
async function applySourceAndReturn(): Promise<void> {
  if (sourceErrors.value.length > 0) {
    discreteMessage.warning('源码不是合法格式，无法返回画布')
    return
  }
  if (sourceDirty.value && !(await saveSource())) return
  mode.value = 'canvas'
  void nextTick(revealContent)
}
/** 打开/返回画布时横向滚到首个定位条目的槽位（不整轴缩放，标签格距保持稳定） */
function revealContent(): void {
  let minStart = -1
  for (const item of doc.value.items) {
    const span = itemSlotSpan(item, view.value, doc.value.marks)
    if (!span) continue
    if (minStart === -1 || span.start < minStart) minStart = span.start
  }
  canvasRef.value?.revealSlot(minStart === -1 ? 0 : minStart)
}
function discardSource(): void {
  window.clearTimeout(saveTimer)
  saveTimer = undefined
  sourceDraft.value = sourceBaseline.value
  validateSource(sourceDraft.value)
  sourceErrors.value = []
  saveState.value = 'clean'
}
function switchToCanvas(): void {
  if (mode.value === 'canvas') return
  void applySourceAndReturn()
}

// ── 读盘 / 写回（CAS）──
let saveTimer: number | undefined
/** 已解析视图的文件路径（换文件才重解视图；热刷新不重解） */
let viewResolvedPath = ''
let readRevision = 0
async function load(preserveMode = false): Promise<void> {
  // 热刷新静默重读：不翻转 loading 门（翻转会卸载画布 DOM，令既有实例失联）
  const silent = preserveMode
  if (!silent) loading.value = true
  readError.value = ''
  error.value = ''
  try {
    const revision = ++readRevision
    const previous = stamp.value
    const result = await window.inkmind.editor.readOutline({ filePath: props.path })
    // 目录广播也会回送自己的保存。读盘期间有新编辑或新版本时，不覆盖缓冲区。
    if (silent && (revision !== readRevision || previous !== stamp.value || sourceDirty.value || saveState.value === 'dirty' || saveState.value === 'saving')) return
    stamp.value = { mtimeMs: result.mtimeMs, hash: result.hash }
    // 同内容只更新版本戳，保留撤销栈、选择和保存提示。
    if (silent && previous?.hash === result.hash) return
    editingMark = null
    const parsed = parseTimeline(result.content)
    if (!parsed.ok) {
      doc.value = createTimelineDocument()
      history.reset(serializeTimeline(doc.value))
      sourceBaseline.value = result.content
      sourceDraft.value = result.content
      sourceErrors.value = parsed.errors
      mode.value = 'source'
      saveState.value = 'clean'
      return
    }
    doc.value = parsed.doc
    selectedId.value = null
    history.reset(serializeTimeline(doc.value))
    const keepSourceDraft = preserveMode && mode.value === 'source' && sourceDirty.value
    sourceBaseline.value = serializeTimeline(doc.value)
    if (!keepSourceDraft) sourceDraft.value = sourceBaseline.value
    sourceErrors.value = keepSourceDraft ? sourceErrors.value : []
    saveState.value = keepSourceDraft ? 'dirty' : 'clean'
    // 视图解析：只在「换了文件」时定一次（用户上次的视图记忆优先，其次文件声明的默认视图提示）；
    // 热刷新保留用户当前视图，不被外部写入拽回
    if (viewResolvedPath !== props.path) {
      viewResolvedPath = props.path
      view.value = resolveTimelineView(doc.value, loadViewPreference(props.path))
    }
    // 热刷新且停留在源码面：同步源码内容、保留编辑面
    if (preserveMode && mode.value === 'source') {
      validateSource(sourceDraft.value)
      return
    }
    mode.value = 'canvas'
    if (!silent) void nextTick(revealContent)
  } catch (cause) {
    readError.value = describeThrown(cause)
  } finally {
    if (!silent) loading.value = false
  }
}

function schedulePersist(): void {
  window.clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => { saveTimer = undefined; void persist(serializeTimeline(doc.value)) }, C().editor.saveDebounceMs)
}

/** 落盘串行队列（与 MindmapEditor 共用 useOutlineCasPersist）：并发写入（防抖保存 + 手动保存 +
 *  卸载补落盘）排队执行；CAS 冲突走保留模式重载，画布取景不被整块卸载重建 */
const { persist, waitIdle } = useOutlineCasPersist({
  path: props.path,
  stamp,
  saving,
  saveState,
  cancelSaveTimer: () => window.clearTimeout(saveTimer),
  getCurrentContent: () => {
    if (mode.value === 'source') {
      const parsed = parseTimeline(sourceDraft.value)
      return parsed.ok ? serializeTimeline(parsed.doc) : sourceDraft.value
    }
    return serializeTimeline(doc.value)
  },
  error,
})
async function saveActive(): Promise<void> {
  normalizeEditingMark()
  if (mode.value === 'source') await saveSource()
  else await persist(serializeTimeline(doc.value))
}

const hasUnsavedOutline = (): boolean =>
  sourceDirty.value || saveState.value === 'dirty' || saveState.value === 'saving'

/** 立即落盘并等待在途队列收口（关窗/切书探针）；返回是否已无待保存内容 */
async function flushOutlineNow(): Promise<boolean> {
  normalizeEditingMark()
  if (mode.value === 'source') {
    if (sourceDirty.value && !(await saveSource())) return false
  } else if (saveState.value === 'dirty') {
    if (!(await persist(serializeTimeline(doc.value)))) return false
  }
  if (!(await waitIdle())) return false
  // 在途窗口内可能又有新改动：再收口一次
  if (hasUnsavedOutline()) {
    if (mode.value === 'source') {
      if (sourceDirty.value && !(await saveSource())) return false
    } else if (saveState.value === 'dirty') {
      if (!(await persist(serializeTimeline(doc.value)))) return false
    }
    if (!(await waitIdle())) return false
  }
  return !hasUnsavedOutline()
}

// 关窗/切书前的统一落盘探针（宿主 EditorLayout 在 beforeunload / 路由离开时调用）
const unregisterPendingSave = registerPendingSave({
  hasPending: hasUnsavedOutline,
  flush: flushOutlineNow,
  path: () => props.path,
})

// ── 键盘（画布加速；源码面交给 CodeMirror；条目键盘交互归画布）──
function onEditorKeydown(event: KeyboardEvent): void {
  if (event.defaultPrevented) return
  // 输入法组合期（刻度名/检查器输入）：Esc 取消候选词、Enter 上屏都归 IME，宿主让位。
  if (isImeComposing(event)) return
  const inCodeMirror = Boolean((event.target as Element | null)?.closest?.('.cm-editor'))
  // 文本编辑目标：Ctrl+Z/Y 属输入框自己的撤销栈（检查器标题/摘要、刻度名等），宿主不得抢
  const inEditable = Boolean((event.target as Element | null)?.closest?.('input, textarea, [contenteditable="true"]'))
  if (event.ctrlKey || event.metaKey) {
    const key = event.key.toLowerCase()
    if (key === 's') {
      event.preventDefault()
      event.stopPropagation()
      void saveActive()
      return
    }
    if (inCodeMirror || inEditable) return
    if (key === 'z') {
      event.preventDefault()
      event.stopPropagation()
      if (event.shiftKey) redo()
      else undo()
    } else if (key === 'y') {
      event.preventDefault()
      event.stopPropagation()
      redo()
    }
    return
  }
  if (inCodeMirror) return
  if (event.key === 'Escape' && marksOpen.value) {
    // 元素级消费（preventDefault）：仲裁分发器据 defaultPrevented 让位，一次按键只收刻度菜单
    event.preventDefault()
    marksOpen.value = false
  }
}

// ── 生命周期 ──
let unsubscribeFileChange: (() => void) | null = null
/** 目录监听：外部编辑器/脚本直接改盘时同样热刷新（AGENT_FILE_CHANGE 只覆盖产品写入车道） */
let unsubscribeTreeChange: (() => void) | null = null
let unregisterEscape: (() => void) | null = null
onMounted(() => {
  void load()
  window.addEventListener('pointerdown', onDocumentPointerDown)
  // 右键菜单的 Esc 归口：画布元素级 Escape 只在有选中项时才消费，菜单走仲裁栈收口，
  // 与 MindmapEditor 的菜单同口径（否则菜单只能靠点空白处关闭）
  unregisterEscape = registerEscapeLayer(() => {
    if (!menu.value) return false
    menu.value = null
    return true
  })
  unsubscribeFileChange = window.inkmind.agent.onFileChange(payload => {
    if (payload.filePath !== props.path) return
    if (sourceDirty.value || saveState.value === 'dirty' || saveState.value === 'saving') return
    // 正在就地改名时不重载画布：重载会重建输入框、焦点随之丢失，
    // 后续按键落到画布 → Backspace 把正在改的事件删掉（外部改动由落盘 CAS 兜底）
    if (canvasRef.value?.isEditing()) return
    void load(true)
  })
  unsubscribeTreeChange = window.inkmind.editor.onTreeChanged(payload => {
    if (!payload.changedPaths.includes(props.path)) return
    if (sourceDirty.value || saveState.value === 'dirty' || saveState.value === 'saving') return
    if (canvasRef.value?.isEditing()) return
    void load(true)
  })
})
onBeforeUnmount(() => {
  unregisterPendingSave()
  // 未失焦的刻度改名先规范化提交（修剪/空名回退），再走下面的补落盘
  normalizeEditingMark()
  // 卸载前补一次在途防抖落盘（best-effort）：切标签/切文件让组件卸载时，防抖窗口内的改动
  // 别无触发点——只清定时器等于把「编辑即保存」降级为「编辑或丢」（与 cgraph 面板同口径）
  if (mode.value === 'source') {
    if (sourceDirty.value) void saveSource()
  } else if (saveState.value === 'dirty') {
    void persist(serializeTimeline(doc.value))
  }
  window.clearTimeout(saveTimer)
  unregisterEscape?.()
  unregisterEscape = null
  window.removeEventListener('pointerdown', onDocumentPointerDown)
  detachChipDragListeners()
  dockDrag = null
  dockGhost.value = null
  unsubscribeFileChange?.()
  unsubscribeFileChange = null
  unsubscribeTreeChange?.()
  unsubscribeTreeChange = null
})

// 宿主 Ctrl+S / 命令面板「保存」的统一入口：按当前模式落盘（源码面非法 JSON 时拒绝并提示）
defineExpose({ saveActive })
</script>

<style scoped>
.timeline-editor { position: relative; display: flex; min-width: 0; min-height: 0; flex: 1; flex-direction: column; overflow: hidden; background: var(--ink-canvas-sub); outline: none; }
.timeline-header { display: flex; flex-wrap: wrap; align-items: center; gap: var(--ink-sp-2); row-gap: var(--ink-sp-1); min-height: 40px; padding: var(--ink-sp-1) var(--ink-sp-3); border-bottom: 1px solid var(--ink-line); background: var(--ink-panel); }
.timeline-title { font-family: var(--ink-font-mono); font-size: var(--ink-fs-sm); color: var(--ink-text-sub); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.timeline-header-spacer { flex: 1 1 auto; }
.timeline-save-state { font-size: var(--ink-fs-xs); }
.timeline-save-state.is-dirty { color: var(--ink-warning); }
.timeline-save-state.is-saving { color: var(--ink-accent); }
.timeline-save-state.is-saved { color: var(--ink-success); }
.timeline-error { font-size: var(--ink-fs-xs); color: var(--ink-error); max-width: 40%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.timeline-chip { font: inherit; font-size: var(--ink-fs-sm); color: var(--ink-text); background: var(--ink-panel-raised); border: 1px solid var(--ink-border); border-radius: var(--ink-radius-sm); padding: 2px var(--ink-sp-2); cursor: pointer; white-space: nowrap; }
.timeline-chip:hover:not(:disabled) { border-color: var(--ink-accent-line); }
.timeline-chip:disabled { opacity: 0.5; cursor: not-allowed; }
.timeline-chip.danger { color: var(--ink-error); }
.timeline-view-switch, .timeline-orientation-switch, .timeline-mode-switch { display: inline-flex; gap: 2px; padding: 2px; border: 1px solid var(--ink-border); border-radius: var(--ink-radius-pill); background: var(--ink-panel-sub); }
.timeline-view-switch button, .timeline-orientation-switch button, .timeline-mode-switch button { font: inherit; font-size: var(--ink-fs-sm); color: var(--ink-text-sub); background: none; border: 1px solid transparent; border-radius: var(--ink-radius-pill); padding: 2px var(--ink-sp-3); cursor: pointer; }
.timeline-view-switch button.active, .timeline-orientation-switch button.active, .timeline-mode-switch button.active { border-color: var(--ink-accent-line); background: var(--ink-panel-raised); color: var(--ink-text); }
.timeline-zoom { display: inline-flex; align-items: center; gap: 2px; padding: 2px; border: 1px solid var(--ink-border); border-radius: var(--ink-radius-pill); background: var(--ink-panel-raised); }
.timeline-zoom-btn { min-width: 22px; height: 22px; padding: 0 var(--ink-sp-1); border: 1px solid transparent; border-radius: var(--ink-radius-pill); background: none; color: var(--ink-text); font: inherit; font-size: var(--ink-fs-sm); line-height: 1; cursor: pointer; white-space: nowrap; }
.timeline-zoom-btn:hover:not(:disabled) { background: var(--ink-surface-hover); color: var(--ink-accent); }
.timeline-zoom-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.timeline-zoom-level { min-width: 44px; text-align: center; color: var(--ink-text-sub); font-size: var(--ink-fs-xs); font-variant-numeric: tabular-nums; }
.timeline-state { display: grid; flex: 1; place-content: center; justify-items: center; gap: var(--ink-sp-2); color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.timeline-state-title { margin: 0; }
.timeline-body { display: flex; min-height: 0; flex: 1; }
.timeline-main { position: relative; display: flex; flex: 1 1 auto; min-width: 0; min-height: 0; flex-direction: column; }
.timeline-empty { position: absolute; inset: 0; display: grid; place-content: center; justify-items: center; gap: var(--ink-sp-2); color: var(--ink-text-sub); background: var(--ink-panel-sub); pointer-events: none; }
.timeline-empty p { margin: 0; }
.timeline-empty-hint { font-size: var(--ink-fs-xs); color: var(--ink-text-disabled); }
.timeline-empty-actions { display: flex; gap: var(--ink-sp-2); pointer-events: auto; }
.timeline-menu { position: absolute; z-index: 8; display: flex; min-width: 132px; flex-direction: column; padding: var(--ink-sp-1); border: 1px solid var(--ink-border); border-radius: var(--ink-radius-sm); background: var(--ink-panel); box-shadow: var(--ink-shadow-sm); }
.timeline-menu-item { font: inherit; font-size: var(--ink-fs-sm); text-align: start; color: var(--ink-text); background: none; border: 1px solid transparent; border-radius: var(--ink-radius-xs); padding: 3px var(--ink-sp-2); cursor: pointer; white-space: nowrap; }
.timeline-menu-item:hover:not(:disabled) { background: var(--ink-surface-hover); color: var(--ink-accent); }
.timeline-menu-item:disabled { color: var(--ink-text-disabled); cursor: default; }
.timeline-menu-item.danger { color: var(--ink-error); }
.tl-dock { display: flex; flex-wrap: wrap; align-items: center; gap: var(--ink-sp-1); padding: var(--ink-sp-1) var(--ink-sp-3); border-top: 1px solid var(--ink-line); background: var(--ink-panel-sub); }
.tl-dock-label { font-size: var(--ink-fs-xs); color: var(--ink-warning); white-space: nowrap; }
.tl-dock-chip { font: inherit; font-size: var(--ink-fs-sm); color: var(--ink-text); background: var(--ink-panel-raised); border: 1px dashed var(--ink-warning); border-radius: var(--ink-radius-sm); padding: 1px var(--ink-sp-2); cursor: grab; max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; touch-action: none; }
.tl-dock-chip.is-selected { border-style: solid; border-color: var(--ink-accent); box-shadow: 0 0 0 2px var(--ink-accent-soft); }
.tl-dock-hint { margin-inline-start: auto; font-size: var(--ink-fs-xs); color: var(--ink-text-disabled); }
.tl-dock-ghost { position: absolute; z-index: 9; padding: 1px var(--ink-sp-2); border-radius: var(--ink-radius-sm); border: 1px dashed var(--ink-warning); background: var(--ink-panel); color: var(--ink-text); font-size: var(--ink-fs-xs); pointer-events: none; white-space: nowrap; }
.timeline-inspector { display: flex; flex: 0 0 300px; flex-direction: column; gap: var(--ink-sp-3); padding: var(--ink-sp-3); border-left: 1px solid var(--ink-line); background: var(--ink-panel); overflow-y: auto; }
.timeline-inspector-anchor { margin: 0; font-size: var(--ink-fs-xs); color: var(--ink-accent); }
.timeline-inspector-hint { margin: 0; font-size: var(--ink-fs-xs); color: var(--ink-text-disabled); }
.timeline-field { display: flex; flex-direction: column; gap: var(--ink-sp-1); font-size: var(--ink-fs-sm); color: var(--ink-text-sub); }
.timeline-field-hint { margin: 0; font-size: var(--ink-fs-xs); color: var(--ink-warning); }
.timeline-input, .timeline-textarea { font: inherit; font-size: var(--ink-fs-base); color: var(--ink-text); background: var(--ink-bg-sub); border: 1px solid var(--ink-border); border-radius: var(--ink-radius-sm); padding: var(--ink-sp-1) var(--ink-sp-2); }
.timeline-textarea { resize: vertical; }
.timeline-actions { display: flex; flex-wrap: wrap; gap: var(--ink-sp-1); }
.tl-marks-panel { position: absolute; z-index: 10; top: 44px; right: 12px; display: flex; width: min(420px, 90%); flex-direction: column; gap: var(--ink-sp-2); padding: var(--ink-sp-3); border: 1px solid var(--ink-border); border-radius: var(--ink-radius-md); background: var(--ink-panel); box-shadow: var(--ink-shadow-md, var(--ink-shadow-sm)); }
.tl-marks-title { margin: 0; font-size: var(--ink-fs-sm); color: var(--ink-text); }
.tl-marks-empty { margin: 0; font-size: var(--ink-fs-xs); color: var(--ink-text-disabled); }
.tl-mark-row { display: flex; align-items: center; gap: var(--ink-sp-1); }
.tl-mark-index { width: 18px; text-align: end; font-size: var(--ink-fs-xs); color: var(--ink-text-disabled); }
.tl-mark-input { flex: 1 1 auto; min-width: 0; font: inherit; font-size: var(--ink-fs-sm); color: var(--ink-text); background: var(--ink-bg-sub); border: 1px solid var(--ink-border); border-radius: var(--ink-radius-sm); padding: 2px var(--ink-sp-2); }
.tl-marks-add { display: flex; gap: var(--ink-sp-1); }
.tl-marks-hint { margin: 0; font-size: var(--ink-fs-xs); color: var(--ink-text-disabled); }
</style>
