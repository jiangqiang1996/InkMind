<template>
  <section ref="rootRef" class="mindmap-editor" tabindex="-1" aria-label="思维导图编辑器" @keydown="onEditorKeydown">
    <header class="mindmap-header">
      <span class="mindmap-title">{{ path }}</span>
      <span v-if="saveState === 'dirty'" class="mindmap-save-state is-dirty">未保存</span>
      <span v-else-if="saveState === 'saving'" class="mindmap-save-state is-saving">保存中…</span>
      <span v-else-if="saveState === 'saved'" class="mindmap-save-state is-saved">已保存</span>
      <span v-if="error" class="mindmap-error" role="alert">{{ error }}</span>
      <div class="mindmap-header-spacer" />
      <template v-if="mode === 'map'">
        <div class="mindmap-zoom" role="group" aria-label="视图缩放">
          <button type="button" class="mindmap-zoom-btn" aria-label="缩小" title="缩小（-；到可读下限为止）" :disabled="!canZoomOut" @click="zoomByStep(1 / zoomStep)">－</button>
          <span class="mindmap-zoom-level" aria-label="当前缩放">{{ zoomPercent }}%</span>
          <button type="button" class="mindmap-zoom-btn" aria-label="放大" title="放大（+）" :disabled="!canZoomIn" @click="zoomByStep(zoomStep)">＋</button>
          <button type="button" class="mindmap-zoom-btn" aria-label="适应画布" title="适应画布（Shift+F；不低于可读缩放）" @click="fitView">适应</button>
          <button type="button" class="mindmap-zoom-btn" aria-label="实际大小" title="实际大小（0）" @click="resetView">100%</button>
        </div>
        <button type="button" class="mindmap-chip" :disabled="!hasBranch" @click="applyExpandLevel(allFolded ? -1 : COLLAPSE_LEVEL)">{{ allFolded ? '展开全部' : '折叠全部' }}</button>
      </template>
      <div class="mindmap-mode-switch" role="group" aria-label="编辑模式">
        <button type="button" :class="{ active: mode === 'map' }" :aria-pressed="mode === 'map'" @click="switchToMap">导图</button>
        <button type="button" :class="{ active: mode === 'source' }" :aria-pressed="mode === 'source'" @click="switchToSource">源码</button>
      </div>
      <template v-if="mode === 'map'">
        <button type="button" class="mindmap-chip" :disabled="!canUndo" :aria-label="shortcut('撤销（Ctrl+Z）')" :title="shortcut('撤销（Ctrl+Z）')" @click="undo">撤销</button>
        <button type="button" class="mindmap-chip" :disabled="!canRedo" :aria-label="shortcut('重做（Ctrl+Shift+Z）')" :title="shortcut('重做（Ctrl+Shift+Z）')" @click="redo">重做</button>
      </template>
      <button type="button" class="mindmap-chip" :disabled="saving || !stamp" :title="saving ? '正在保存' : !stamp ? '文件尚未加载完成，加载后可保存' : shortcut('保存（Ctrl+S）')" @click="saveActive">保存</button>
    </header>

    <p v-if="loading" class="mindmap-state" role="status">正在读取思维导图…</p>
    <div v-else-if="readError" class="mindmap-state">
      <p class="mindmap-state-title">{{ readError }}</p>
      <button type="button" class="mindmap-chip" @click="load()">重新加载</button>
    </div>
    <div v-else class="mindmap-body">
      <div
        v-if="mode === 'map'"
        ref="canvasRef"
        class="mindmap-canvas"
        :class="{ 'markmap-dark': theme === 'dark', 'is-compact': isCompact, 'has-h-scroll': scrollX.visible }"
        data-canvas-zoom-surface
        @click="onCanvasClick"
        @contextmenu.prevent="openCanvasMenu"
      >
        <svg ref="svgRef" class="mindmap-svg" role="img" aria-label="思维导图画布" />
        <div
          ref="scrollTrackYRef"
          class="mindmap-scrollbar is-vertical"
          :class="{ 'is-hidden': !scrollY.visible }"
          :aria-hidden="!scrollY.visible"
          @pointerdown.stop="onScrollTrackDown('y', $event)"
          @click.stop
          @contextmenu.prevent.stop
        >
          <div
            class="mindmap-scrollbar-thumb"
            :class="{ 'is-dragging': scrollDragging === 'y' }"
            :style="{ height: `${scrollY.thumbPx}px`, transform: `translateY(${scrollY.offsetPx}px)` }"
          />
        </div>
        <div
          ref="scrollTrackXRef"
          class="mindmap-scrollbar is-horizontal"
          :class="{ 'is-hidden': !scrollX.visible }"
          :aria-hidden="!scrollX.visible"
          @pointerdown.stop="onScrollTrackDown('x', $event)"
          @click.stop
          @contextmenu.prevent.stop
        >
          <div
            class="mindmap-scrollbar-thumb"
            :class="{ 'is-dragging': scrollDragging === 'x' }"
            :style="{ width: `${scrollX.thumbPx}px`, transform: `translateX(${scrollX.offsetPx}px)` }"
          />
        </div>
        <div v-if="isEmpty" class="mindmap-empty">
          <p>从零画第一笔</p>
          <p class="mindmap-empty-sub">点「添加第一个节点」开始，之后用 Tab 加子节点、Enter 加兄弟节点、{{ shortcut('Ctrl+Enter') }} 加父节点、双击节点改名</p>
          <button type="button" class="mindmap-chip" @click="addFirstNode">添加第一个节点</button>
        </div>
        <div v-if="editor" class="mindmap-node-editor" :style="editorStyle" role="dialog" aria-label="编辑节点">
          <label class="mindmap-node-field">
            <span>节点标题</span>
            <input ref="editorInputRef" v-model="editor.title" class="mindmap-input" @keydown.enter="onEditorTitleEnter" @keydown.esc="onEditorEscape" />
          </label>
          <label class="mindmap-node-field">
            <span>节点正文（可空）</span>
            <textarea v-model="editor.body" class="mindmap-textarea" rows="4" @keydown.esc="onEditorEscape" />
          </label>
          <div class="mindmap-node-actions">
            <button type="button" class="mindmap-chip" @click="editor = null">取消</button>
            <button type="button" class="mindmap-chip primary" @click="confirmEditor">确定</button>
          </div>
        </div>
        <div v-if="menu" class="mindmap-menu" :style="menuStyle" role="menu" aria-label="操作菜单" @pointerdown.stop @contextmenu.prevent>
          <button
            v-for="entry in menuEntries"
            :key="entry.id"
            type="button"
            class="mindmap-menu-item"
            :class="{ danger: entry.danger }"
            :disabled="entry.disabled"
            role="menuitem"
            @click="runMenu(entry)"
          >{{ entry.label }}</button>
        </div>
        <div class="mindmap-status">{{ statusText }}</div>
      </div>
      <JsonSourcePane
        v-else
        v-model="sourceDraft"
        :errors="sourceErrors"
        label="思维导图源码编辑器（JSON）"
        :hint="sourceHint"
        @update:model-value="onSourceInput"
      >
        <template #actions>
          <button type="button" class="mindmap-chip" :disabled="sourceErrors.length > 0" @click="saveSource">保存</button>
          <button type="button" class="mindmap-chip" :disabled="sourceErrors.length > 0" @click="applySourceAndReturn">应用并返回导图</button>
          <button type="button" class="mindmap-chip" @click="discardSource">放弃草稿</button>
        </template>
      </JsonSourcePane>
    </div>
  </section>
</template>

<script setup lang="ts">
import { shortcut } from '@renderer/utils/shortcut'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { registerPendingSave } from '../../utils/pending-saves'
import { Markmap } from 'markmap-view'
import { C } from '@shared/app-config'
import {
  addMindChild,
  addMindParent,
  addMindSibling,
  createMindmapDocument,
  mindNodeAt,
  moveMindSibling,
  moveMindSubtree,
  parseMindmap,
  removeMindSubtree,
  serializeMindmap,
  updateMindNode,
  type MindmapDocument,
  type MindmapNode,
} from '@shared/mindmap-format'
import { discreteMessage } from '../../composables/discrete'
import { useOutlineCasPersist } from '../../composables/useOutlineCasPersist'
import { useConfirmDialog } from '../../composables/useConfirmDialog'
import { useLocalHistory } from '../../composables/useLocalHistory'
import { useTheme } from '../../composables/useTheme'
import { wheelDeltaPx, wheelZoomFactor } from '../../utils/canvas-wheel'
import {
  axisLayout,
  clampToRange,
  progressToTranslation,
  scrollbarMetrics,
  translationToProgress,
  type AxisLayout,
  type ScrollbarMetrics,
} from '../../utils/canvas-pan'
import { escapeHtml } from '../../utils/markdown'
import { categoricalHueAt } from '../../utils/categorical-color'
import { mindPathKey, neighborMindPath, visibleMindPaths } from '../../utils/mindmap-nav'
import { registerEscapeLayer } from '../../utils/escape-layers'
import { describeThrown } from '../../utils/errors'
import { isImeComposing } from '../../utils/ime'
import { clampMenuPosition } from '../../utils/context-menu-position'
import JsonSourcePane from './JsonSourcePane.vue'

/**
 * 思维导图（.mind）：磁盘 JSON 为唯一真源，画布（markmap）与 JSON 源码两个编辑面共用
 * 同一读写通道（OUTLINE_READ/APPLY 带 mtime+hash 的 CAS 回写）。
 * 画布交互：点选节点、双击就地编辑、Tab/Enter/Ctrl+Enter 加子/兄弟/上级、方向键导航、Alt+↑/↓ 同级重排、
 * 拖到另一节点上换父、右键菜单、markmap 原生缩放平移与圆圈折叠（折叠态按节点身份跨重建保持）。
 */
const props = defineProps<{ path: string }>()
const emit = defineEmits<{ 'ask-ai': [prompt: string] }>()
/** 应用内确认框（删除子树等破坏性动作）：与全仓其它确认入口同源，不用原生 window.confirm */
const { confirm } = useConfirmDialog()

/** markmap 结构类型本地自持（markmap-common 的 IPureNode 结构：content + children 必填 + payload 可扩展） */
interface MarkmapNodePayload {
  path?: number[]
  fold?: number
  /** 回指模型节点：节点身份跨重建稳定，折叠态迁移与导航共用 */
  model?: MindmapNode
  [key: string]: unknown
}
interface MarkmapPureNode {
  content: string
  children: MarkmapPureNode[]
  payload?: MarkmapNodePayload
}
/** d3-zoom 的 Transform 结构：k/x/y + 按世界坐标增量的 translate（内部乘 k） */
interface MarkmapZoomTransform {
  k: number
  x: number
  y: number
  translate(x: number, y: number): MarkmapZoomTransform
}

const canvasRef = ref<HTMLElement | null>(null)
const svgRef = ref<SVGSVGElement | null>(null)
const editorInputRef = ref<HTMLInputElement | null>(null)
/** 编辑器根（tabindex=-1）：画布按下时显式聚焦——节点上的 mousedown 已 preventDefault
 *  （阻断 d3-zoom 平移），浏览器的焦点修复随之被跳过，不显式聚焦则键盘加速键（Tab/Enter/
 *  方向键/Delete）在鼠标点选节点后整体失效（事件落在 body，到不了本 section 的 keydown） */
const rootRef = ref<HTMLElement | null>(null)

const loading = ref(true)
const readError = ref('')
const error = ref('')
const saving = ref(false)
const saveState = ref<'clean' | 'dirty' | 'saving' | 'saved'>('clean')
const stamp = ref<{ mtimeMs: number; hash: string } | null>(null)

const doc = ref<MindmapDocument>(createMindmapDocument())
const mode = ref<'map' | 'source'>('map')
const sourceDraft = ref('')
/** 源码面基线（画布/保存后的规范化文本）：草稿与基线不同即视为有未保存改动 */
const sourceBaseline = ref('')
const sourceErrors = ref<string[]>([])
const sourceDirty = computed(() => mode.value === 'source' && sourceDraft.value !== sourceBaseline.value)
const sourceHint = computed(() => (sourceDirty.value ? '有未保存的源码草稿' : '与磁盘一致'))

const history = useLocalHistory('', C().editor.localHistoryLimit)
const canUndo = history.canUndo
const canRedo = history.canRedo

/** 取景手感沿用既有画布常量（constants ui.graphZoom*） */
const zoomStep = C().ui.graphZoomStep
const zoomLimits = { min: C().ui.graphZoomMin, max: C().ui.graphZoomMax }
/** 细节缩放阈值：低于它只保留节点标题（正文整体让位），避免缩小时正文变成噪点 */
const detailZoom = C().ui.graphDetailZoom
const maxInitialScale = C().ui.graphZoomFitMax
/** 「折叠全部」的 markmap 档位：depth 自根为 1，取 2 保留根与第一层可见 */
const COLLAPSE_LEVEL = 2
const zoomPercent = ref(100)
/** 当前缩放（3 位小数的原始值）：读数与按钮端点判定共用，避免两位取整带来的端点抖动 */
const zoomScale = ref(1)
const isCompact = computed(() => zoomScale.value < detailZoom)
const canZoomOut = computed(() => zoomScale.value > zoomLimits.min + 0.001)
const canZoomIn = computed(() => zoomScale.value < zoomLimits.max - 0.001)
const allFolded = ref(false)

/** 滚动条轨道（常驻渲染、隐藏时只淡出，仍参与尺寸测量） */
const scrollTrackYRef = ref<HTMLElement | null>(null)
const scrollTrackXRef = ref<HTMLElement | null>(null)
const scrollY = ref<ScrollbarMetrics>({ visible: false, thumbPx: 0, offsetPx: 0 })
const scrollX = ref<ScrollbarMetrics>({ visible: false, thumbPx: 0, offsetPx: 0 })
/** 正在拖动的滚动条轴（模板据此加拖动态样式） */
const scrollDragging = ref<'x' | 'y' | null>(null)
/** 平移边界留白与滑块最短长度（constants ui.graph*） */
const panMarginPx = C().ui.graphPanMarginPx
const scrollbarMinThumbPx = C().ui.graphScrollbarMinThumbPx

const { theme } = useTheme()

// ── 画布：markmap 实例与数据构建 ──
let map: Markmap | null = null
let mapSvg: SVGSVGElement | null = null
let lastRoot: MarkmapPureNode | null = null
let pendingFit = true
/** 程序性取景动画（fit / rescale）期间不钳制：过渡帧可能短暂越界，钳制会打断 d3 过渡 */
let viewAnimating = 0
/** 正在回写钳制后的 transform：这一轮 zoom 事件不再二次钳制，避免自激 */
let applyingClamp = false
/** 用户是否手动调过取景（滚轮/按钮缩放）：调过之后容器尺寸变化不再自动重新取景，避免打断阅读 */
let userAdjustedView = false
let saveTimer: number | undefined

const isEmpty = computed(() => doc.value.title === '' && doc.value.body === '' && doc.value.children.length === 0)
const hasBranch = computed(() => doc.value.children.length > 0)

/** token 色板（禁硬编码：渲染期现读 CSS 变量，主题切换重渲染即换色） */
function cssToken(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || 'currentColor'
}
function paletteColor(depth: number): string {
  // 分支按层级深度取分类色（颜色即数据）：原实现借 accent/success/warning/error 四个语义色循环，
  // 会把「错误色」画在纯装饰分支上；现取分类色板的有序序列（相邻序号色相相距 ≥100°）。
  // markmap 把颜色写进 SVG 属性（属性不支持 var()），故仍经 cssToken 解析为计算值
  return cssToken(`--ink-cat-${categoricalHueAt(depth)}`)
}

function nodeContent(node: { title: string; body: string }): string {
  const title = escapeHtml(node.title === '' ? '（未命名）' : node.title)
  if (node.body.trim() === '') return `<span class="ink-mm-title">${title}</span>`
  const body = escapeHtml(node.body).replace(/\n/g, '<br>')
  return `<span class="ink-mm-title">${title}</span><span class="ink-mm-body">${body}</span>`
}

/** 折叠态（markmap payload.fold）按模型节点身份迁移：结构化增删改后不串位 */
function foldedModelNodes(): Set<MindmapNode> {
  const folded = new Set<MindmapNode>()
  if (!lastRoot) return folded
  const stack: MarkmapPureNode[] = [lastRoot]
  while (stack.length > 0) {
    const current = stack.pop()!
    if (current.payload?.fold && current.payload.model) folded.add(current.payload.model)
    stack.push(...current.children)
  }
  return folded
}
function isModelFolded(node: MindmapNode): boolean {
  return foldedModelNodes().has(node)
}

function buildPureNode(preserveFolds: boolean): MarkmapPureNode {
  const folded = preserveFolds ? foldedModelNodes() : new Set<MindmapNode>()
  const build = (node: MindmapNode, path: number[]): MarkmapPureNode => {
    const pure: MarkmapPureNode = {
      content: nodeContent(node),
      payload: { path, model: node },
      children: node.children.map((child, index) => build(child, [...path, index])),
    }
    if (folded.has(node)) pure.payload = { ...pure.payload, fold: 1 }
    return pure
  }
  return build(doc.value, [])
}

function mapOptions() {
  return {
    autoFit: false,
    duration: 200,
    maxWidth: 320,
    nodeMinHeight: 24,
    paddingX: 12,
    spacingHorizontal: 72,
    spacingVertical: 12,
    fitRatio: 0.9,
    maxInitialScale,
    initialExpandLevel: allFolded.value ? COLLAPSE_LEVEL : -1,
    // 官方「滚动平移」模式：单独滚轮不缩放（由本组件接管为上下平移），Ctrl+滚轮才缩放
    scrollForPan: true,
    // 官方平移由本组件按「只上下」口径驱动（markmap 自带的是斜向平移），故关掉其滚轮平移
    pan: false,
    color: (node: { state?: { depth?: number } }) => paletteColor(node.state?.depth ?? 0),
    lineWidth: (node: { state?: { depth?: number } }) => ((node.state?.depth ?? 0) <= 1 ? 3 : 2),
  }
}

/**
 * 画布缩放口径（markmap 官方 d3-zoom 行为）：
 * - 限幅到 constants ui.graphZoomMin/Max（官方默认无上限，滚轮可一路放到失控）；
 * - 滚轮灵敏度换算成官方 wheelDelta（官方把 Ctrl+滚轮当捏合，灵敏度是普通滚轮的十倍）；
 * - 缩放读数挂在 zoom 事件上刷新（官方滚轮处理会 stopImmediatePropagation，
 *   容器上的 wheel 监听收不到事件）；
 * - 同一事件里把平移钳制在「内容 + 留白」边界内（canvas-pan）：到边即停，
 *   滚动条才有有限的可滚动长度。越界时用官方 zoom.transform 回写——
 *   d3 会按回写后的变换重算拖拽锚点，不会出现「越拽越偏」。
 */
function applyZoomBehavior(instance: Markmap): void {
  instance.zoom.scaleExtent([zoomLimits.min, zoomLimits.max])
  instance.zoom.wheelDelta((event: WheelEvent) => {
    const delta = wheelDeltaPx(event.deltaY, event.deltaMode, {
      lineHeightPx: C().ui.graphWheelLineHeightPx,
      viewportHeightPx: canvasRef.value?.clientHeight,
    })
    // 官方滚轮因子是 2^delta：换算成 log2，与全局指数式灵敏度同一口径。
    // 目标是「当前 × 因子」再夹到可读下限：缩到下限就停住（返回 0 = 恒等变换），
    // 不能只靠 scaleExtent——fit 取景可以把倍率直接落到下限以下。
    const current = currentScale()
    // 已在下限以下（历史取景/取景动画中途）时，下限就是当前值：缩小手势必须原地不动，
    // 不能把 k 拉回 0.6 反而「缩小变放大」。
    const floor = current <= zoomLimits.min ? current : zoomLimits.min
    const factor = wheelZoomFactor(delta, C().ui.graphZoomWheelSensitivity)
    const target = Math.min(zoomLimits.max, Math.max(floor, current * factor))
    if (Math.abs(target - current) < 0.0001) return 0
    return Math.log2(target / current)
  })
  instance.zoom.on('zoom', (event: { transform: MarkmapZoomTransform }) => {
    // 取景动画中途与回写过程中不再钳制（回写会同步再发一次 zoom 事件）
    const transform = applyingClamp || viewAnimating > 0
      ? event.transform
      : clampTransform(instance, event.transform)
    if (transform !== event.transform) {
      applyingClamp = true
      try {
        applyZoomTransform(instance, transform)
      } finally {
        applyingClamp = false
      }
      return
    }
    instance.handleZoom(event)
    updateZoomLabel()
    updateScrollbars(instance, event.transform)
  })
}

/** 平移边界留白：取景（fit）在内容四周留 (1 - fitRatio)/2 的空白，边界不得比这更宽，否则适应画布会被钳制挪位 */
function panMarginFor(instance: Markmap, viewportPx: number): number {
  const fitMargin = Math.max(0, viewportPx * (1 - instance.options.fitRatio) / 2)
  return Math.min(panMarginPx, fitMargin)
}

/** 当前视口下两条轴的平移边界（容器尚未测量时为 null） */
function axisLayouts(instance: Markmap, transform: MarkmapZoomTransform): { x: AxisLayout; y: AxisLayout } | null {
  const canvas = canvasRef.value
  if (!canvas) return null
  const width = canvas.clientWidth
  const height = canvas.clientHeight
  if (width <= 0 || height <= 0) return null
  const rect = instance.state.rect
  return {
    x: axisLayout(rect.x1, rect.x2, transform.k, width, panMarginFor(instance, width)),
    y: axisLayout(rect.y1, rect.y2, transform.k, height, panMarginFor(instance, height)),
  }
}

/** 把平移钳制在内容边界内；未越界时返回原对象（调用方以身份判断是否需要回写） */
function clampTransform(instance: Markmap, transform: MarkmapZoomTransform): MarkmapZoomTransform {
  if (!instance.state.data) return transform
  const layouts = axisLayouts(instance, transform)
  if (!layouts) return transform
  const nextX = clampToRange(transform.x, layouts.x.translateMin, layouts.x.translateMax)
  const nextY = clampToRange(transform.y, layouts.y.translateMin, layouts.y.translateMax)
  if (Math.abs(nextX - transform.x) < 0.5 && Math.abs(nextY - transform.y) < 0.5) return transform
  // d3 Transform.translate 接受世界坐标增量（内部乘 k），屏幕位移要除 k
  return transform.translate((nextX - transform.x) / transform.k, (nextY - transform.y) / transform.k)
}

/** 以官方通道回写变换（d3 同步派发 zoom 事件，applyingClamp 让这一轮只落图与刷新读数） */
function applyZoomTransform(instance: Markmap, transform: MarkmapZoomTransform): void {
  const behavior = instance.zoom as unknown as { transform(selection: unknown, target: MarkmapZoomTransform): void }
  behavior.transform(instance.svg, transform)
}

/** 当前 d3 视口变换（d3 把它挂在 svg 节点的 __zoom 上） */
function readZoomTransform(): MarkmapZoomTransform | null {
  const node = svgRef.value as unknown as { __zoom?: MarkmapZoomTransform } | null
  const value = node?.__zoom
  if (!value) return null
  const valid = Number.isFinite(value.k) && value.k > 0 && Number.isFinite(value.x) && Number.isFinite(value.y)
  return valid ? value : null
}

function updateScrollbars(instance: Markmap, transform: MarkmapZoomTransform): void {
  const layouts = axisLayouts(instance, transform)
  if (!layouts) return
  const trackX = scrollTrackXRef.value?.clientWidth ?? 0
  const trackY = scrollTrackYRef.value?.clientHeight ?? 0
  scrollX.value = scrollbarMetrics(layouts.x, transform.x, trackX, scrollbarMinThumbPx)
  scrollY.value = scrollbarMetrics(layouts.y, transform.y, trackY, scrollbarMinThumbPx)
}

/** 按当前变换刷新缩放读数与滚动条（不改变取景） */
function refreshViewNow(): void {
  const instance = map
  if (!instance) return
  const transform = readZoomTransform()
  if (!transform) return
  updateZoomLabel()
  updateScrollbars(instance, transform)
}

/** 把当前取景收进内容边界（数据增删、容器尺寸变化、动画收尾时调用） */
function clampViewNow(): void {
  const instance = map
  const transform = readZoomTransform()
  if (!instance || !transform || applyingClamp || viewAnimating > 0) {
    refreshViewNow()
    return
  }
  const clamped = clampTransform(instance, transform)
  if (clamped !== transform) {
    applyingClamp = true
    try {
      applyZoomTransform(instance, clamped)
    } finally {
      applyingClamp = false
    }
  }
  refreshViewNow()
}

/** 程序性取景动画（fit / rescale）的统一包装：动画期间不钳制，收尾补一次边界收敛 */
async function withViewAnimation(task: () => Promise<unknown>): Promise<void> {
  viewAnimating += 1
  try {
    await task()
  } finally {
    viewAnimating -= 1
    if (viewAnimating === 0) clampViewNow()
  }
}

function canvasReady(): boolean {
  const element = canvasRef.value
  return Boolean(element && element.clientWidth > 0 && element.clientHeight > 0)
}

function renderMap(doFit: boolean, preserveFolds = true): void {
  const svg = svgRef.value
  if (!svg) return
  // 容器元素被重建（模式切换/重挂载）时旧实例已失联：销毁重建，绝不向游离 DOM setData
  if (map && mapSvg !== svg) {
    map.destroy()
    map = null
    lastRoot = null
  }
  const root = buildPureNode(preserveFolds)
  if (doFit) pendingFit = true
  if (!map) {
    // 不向 create 传数据：官方会内建一次 fit，而那次过渡帧不在本组件的动画窗口里，
    // 会被平移边界当成越界打断；改为自己 setData 后按 pendingFit 统一取景
    map = Markmap.create(svg, mapOptions())
    mapSvg = svg
    applyZoomBehavior(map)
  }
  const instance = map
  const afterRender = (): void => {
    if (map !== instance) return
    if (pendingFit) {
      // 容器还没有尺寸时保留 pendingFit，交给 ResizeObserver 补取景
      if (canvasReady()) void fitView()
      else refreshViewNow()
      return
    }
    clampViewNow()
  }
  void instance.setData(root).then(afterRender)
  lastRoot = root
  void nextTick(() => { updateZoomLabel(); applySelectionClasses() })
}

/** 当前缩放：从世界组 transform 读取（markmap 的 handleZoom 将 transform 落在 g 上） */
function currentScale(): number {
  if (!map) return 1
  const raw = (map.g as unknown as { attr(name: string): string | null }).attr('transform') ?? ''
  const matched = /scale\(([\d.]+)\)/.exec(raw)
  return matched ? Number(matched[1]) : 1
}
function updateZoomLabel(): void {
  zoomScale.value = currentScale()
  zoomPercent.value = Math.round(zoomScale.value * 100)
}
/** 设定缩放（绝对值语义）：markmap 的 `rescale(factor)` 是**相对倍率**（内部 d3 Transform.scale 为乘法，
 *  与 markmap-toolbar 的 rescale(1.25) 同源），直接传绝对目标会自我复合——曾使「放大」从 200% 跳到 500%、
 *  「实际大小」因 factor=1 被 d3 早退而完全无效。此处换算为 factor = 目标 / 当前，落点恒等于目标档 */
function zoomTo(scale: number): void {
  if (!map) return
  userAdjustedView = true
  // 与滚轮同一口径：已在下限以下时允许停留（不回弹），只禁止继续缩小
  const current = currentScale()
  const floor = current <= zoomLimits.min ? current : zoomLimits.min
  const next = Math.min(zoomLimits.max, Math.max(floor, scale))
  const factor = next / current
  if (Math.abs(factor - 1) < 0.001) {
    updateZoomLabel()
    refreshViewNow()
    return
  }
  const instance = map
  void withViewAnimation(() => instance.rescale(factor)).then(refreshViewNow)
}
function zoomByStep(factor: number): void {
  zoomTo(currentScale() * factor)
}
/** 适应画布：取景不突破可读下限——内容装不下时停在下限，其余部分靠滚动条/拖拽查看 */
async function fitView(): Promise<void> {
  const instance = map
  if (!instance) return
  pendingFit = false
  await withViewAnimation(async () => {
    await instance.fit(maxInitialScale)
    const fitted = currentScale()
    if (fitted < zoomLimits.min) {
      await instance.rescale(zoomLimits.min / fitted)
    }
  })
  await nextTick(refreshViewNow)
}
function resetView(): void {
  zoomTo(1)
}
function applyExpandLevel(level: number): void {
  allFolded.value = level > 0
  if (!map) return
  map.setOptions({ initialExpandLevel: level })
  renderMap(false, false)
}

// ── 节点定位与选中态 ──
interface MarkmapNodeData {
  payload?: MarkmapNodePayload
}
function pathFromElement(element: Element | null): number[] | null {
  const nodeElement = element?.closest('g.markmap-node') ?? null
  if (!nodeElement) return null
  const data = (nodeElement as unknown as { __data__?: MarkmapNodeData }).__data__
  const path = data?.payload?.path
  return Array.isArray(path) ? (path as number[]) : null
}
function pathFromEvent(event: Event & { target: EventTarget | null }): number[] | null {
  const element = event.target instanceof Element ? event.target : null
  return pathFromElement(element)
}
function nodeElementFor(path: readonly number[]): Element | null {
  const key = mindPathKey(path)
  const nodes = canvasRef.value?.querySelectorAll('g.markmap-node') ?? []
  for (const element of Array.from(nodes)) {
    const data = (element as unknown as { __data__?: MarkmapNodeData }).__data__
    if (data?.payload?.path && mindPathKey(data.payload.path) === key) return element
  }
  return null
}

const selectedPath = ref<number[] | null>(null)
const selectedNode = computed(() => (selectedPath.value ? mindNodeAt(doc.value, selectedPath.value) : null))
const statusText = computed(() => {
  const total = countNodes(doc.value)
  const selection = selectedPath.value
  if (!selection || !selectedNode.value) return `节点 ${total} · 点击选中节点，Tab 加子节点`
  const chain = selection.length === 0
    ? '根'
    : `根 / ${selection.map((_segment, position) => mindNodeAt(doc.value, selection.slice(0, position + 1))?.title || '未命名').join(' / ')}`
  return `节点 ${total} · 当前：${chain}`
})
function countNodes(node: MindmapNode): number {
  let total = 1
  for (const child of node.children) total += countNodes(child)
  return total
}
/** 选中/拖放高亮直接改 DOM class（不为选中态重跑 markmap 布局） */
function applySelectionClasses(): void {
  const canvas = canvasRef.value
  if (!canvas) return
  const hasSelection = selectedPath.value !== null
  const selectedKey = selectedPath.value ? mindPathKey(selectedPath.value) : ''
  for (const element of Array.from(canvas.querySelectorAll('g.markmap-node'))) {
    const data = (element as unknown as { __data__?: MarkmapNodeData }).__data__
    const key = data?.payload?.path ? mindPathKey(data.payload.path) : ''
    // 根节点路径键为空串：判定必须看「是否有选中」而不是键非空，否则根永远不亮
    element.classList.toggle('is-selected', hasSelection && key === selectedKey)
  }
}
function selectPath(path: number[] | null): void {
  selectedPath.value = path
  applySelectionClasses()
}

/** 结构变更的统一收口：撤销快照 + 脏标记 + 防抖保存 + 画布重建 */
function commitMutation(preserveFolds = true): void {
  if (selectedPath.value && !mindNodeAt(doc.value, selectedPath.value)) selectedPath.value = null
  history.record(serializeMindmap(doc.value))
  saveState.value = 'dirty'
  scheduleSave()
  renderMap(false, preserveFolds)
}
function scheduleSave(): void {
  saveState.value = 'dirty'
  window.clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => { void persist(serializeMindmap(doc.value)) }, C().editor.saveDebounceMs)
}

// ── 就地编辑（覆盖层，锚在节点旁边）──
const editor = ref<{ path: number[]; title: string; body: string; anchor: { left: number; top: number } } | null>(null)
const editorStyle = computed<Record<string, string>>(() => {
  const style: Record<string, string> = {}
  const current = editor.value
  if (!current) return style
  style.left = `${current.anchor.left}px`
  style.top = `${current.anchor.top}px`
  return style
})
function openEditor(path: number[]): void {
  const node = mindNodeAt(doc.value, path)
  const canvas = canvasRef.value
  if (!node) return
  selectPath([...path])
  let anchor = { left: 16, top: 56 }
  if (canvas) {
    const element = nodeElementFor(path)
    if (element) {
      const rect = element.getBoundingClientRect()
      const canvasRect = canvas.getBoundingClientRect()
      const left = Math.min(Math.max(8, rect.right - canvasRect.left + 12), Math.max(8, canvasRect.width - 340))
      const top = Math.min(Math.max(8, rect.top - canvasRect.top - 8), Math.max(8, canvasRect.height - 220))
      anchor = { left, top }
    }
  }
  editor.value = { path: [...path], title: node.title, body: node.body, anchor }
  void nextTick(() => {
    editorInputRef.value?.focus()
    editorInputRef.value?.select()
  })
}
function confirmEditor(): void {
  const current = editor.value
  if (!current) return
  editor.value = null
  const node = mindNodeAt(doc.value, current.path)
  if (!node) return
  if (node.title === current.title && node.body === current.body) return
  if (updateMindNode(doc.value, current.path, { title: current.title, body: current.body })) commitMutation()
}
/** 就地编辑的 Enter/Esc 在 IME 合成期让位给输入法（Enter 上屏候选、Esc 取消候选） */
function onEditorTitleEnter(event: KeyboardEvent): void {
  if (isImeComposing(event)) return
  event.preventDefault()
  confirmEditor()
}
function onEditorEscape(event: KeyboardEvent): void {
  if (isImeComposing(event)) return
  event.preventDefault()
  editor.value = null
}

// ── 结构操作 ──
function addFirstNode(): void {
  if (doc.value.title === '') doc.value.title = '大纲根节点'
  addChild([])
}
function addChild(path: number[]): void {
  const next = addMindChild(doc.value, path, '新节点')
  if (!next) return
  commitMutation()
  openEditor(next)
}
function addSibling(path: number[]): void {
  const next = addMindSibling(doc.value, path, '新节点')
  if (!next) return
  commitMutation()
  openEditor(next)
}
/** 添加上级：新节点插在选中节点与原父之间，原节点成为其唯一子节点（根无上级） */
function addParent(path: number[]): void {
  const next = addMindParent(doc.value, path, '新上级节点')
  if (!next) return
  commitMutation()
  openEditor(next)
}
let removeConfirmPending = false
async function removeSubtree(path: number[]): Promise<void> {
  const node = mindNodeAt(doc.value, path)
  if (!node) return
  if (node.children.length > 0) {
    // 应用内确认框（useConfirmDialog → naive dialog）：window.confirm 走 Chromium 原生弹窗，
    // 与应用主题/排版完全脱节，全仓统一不用原生确认框
    removeConfirmPending = true
    let ok = false
    try {
      ok = await confirm({
        title: '删除子树',
        content: `确定删除「${node.title || '未命名'}」及其全部子节点吗？可在版本历史里回滚。`,
        positiveText: '删除',
        negativeText: '取消',
      })
    } finally {
      removeConfirmPending = false
    }
    if (!ok) return
  }
  const parent = path.length > 0 ? path.slice(0, -1) : null
  if (removeMindSubtree(doc.value, path)) {
    selectPath(parent)
    commitMutation()
  }
}
function moveSibling(path: number[], delta: number): void {
  const next = moveMindSibling(doc.value, path, delta)
  if (!next) return
  selectPath(next)
  commitMutation()
}
function reparent(fromPath: number[], targetPath: number[]): void {
  const next = moveMindSubtree(doc.value, fromPath, targetPath)
  if (!next) {
    discreteMessage.warning('不能移动到自身或自己的子节点里')
    return
  }
  selectPath(next)
  commitMutation()
}
function askAi(path: number[]): void {
  const node = mindNodeAt(doc.value, path)
  if (!node) return
  emit('ask-ai', `修改思维导图 ${props.path} 中的「${node.title || '（未命名）'}」节点：`)
}
function toggleFold(path: number[]): void {
  if (!map) return
  const node = mindNodeAt(doc.value, path)
  if (!node || node.children.length === 0) return
  const folded = isModelFolded(node)
  // 直接把折叠态写进当前渲染树并重渲染（不落盘）
  if (lastRoot) {
    const stack: Array<{ node: MarkmapPureNode; path: number[] }> = [{ node: lastRoot, path: [] }]
    while (stack.length > 0) {
      const current = stack.pop()!
      if (mindPathKey(current.path) === mindPathKey(path)) {
        current.node.payload = { ...(current.node.payload ?? {}), fold: folded ? undefined : 1 }
        break
      }
      current.node.children.forEach((child, index) => stack.push({ node: child, path: [...current.path, index] }))
    }
  }
  renderMap(false)
}

// ── 画布事件 ──
function onCanvasClick(event: MouseEvent): void {
  if ((event.target as Element | null)?.closest('.mindmap-node-editor, .mindmap-menu')) return
  const path = pathFromEvent(event)
  selectPath(path)
}
function onCanvasDblClick(event: MouseEvent): void {
  if ((event.target as Element | null)?.closest('.mindmap-node-editor, .mindmap-menu')) return
  const path = pathFromEvent(event)
  if (path) openEditor(path)
}

// 右键菜单
interface MenuEntry { id: string; label: string; danger?: boolean; disabled?: boolean; action: () => void }
const menu = ref<{ x: number; y: number; path: number[] | null } | null>(null)
function openCanvasMenu(event: MouseEvent): void {
  const rect = canvasRef.value?.getBoundingClientRect()
  const path = pathFromEvent(event)
  if (path) selectPath(path)
  menu.value = {
    x: event.clientX - (rect?.left ?? 0),
    y: event.clientY - (rect?.top ?? 0),
    path,
  }
  // 右键菜单打开即把焦点交给首个可用项：菜单必须可键盘操作（方向键/Tab 在原生按钮间移动），
  // 否则焦点留在画布/body，Escape 与菜单项都够不着
  void nextTick(() => {
    const first = canvasRef.value?.querySelector<HTMLElement>('.mindmap-menu button:not(:disabled)')
    first?.focus()
  })
}
const menuEntries = computed<MenuEntry[]>(() => {
  const current = menu.value
  if (!current) return []
  if (current.path === null) {
    return [
      { id: 'add-root', label: '添加根级节点', action: addFirstNode },
      { id: 'expand-all', label: '展开全部', disabled: !hasBranch.value, action: () => applyExpandLevel(-1) },
      { id: 'collapse-all', label: '折叠全部', disabled: !hasBranch.value, action: () => applyExpandLevel(COLLAPSE_LEVEL) },
      { id: 'fit', label: '适应画布', action: fitView },
    ]
  }
  const path = current.path
  const node = mindNodeAt(doc.value, path)
  const isRoot = path.length === 0
  const hasChildren = Boolean(node && node.children.length > 0)
  return [
    { id: 'edit', label: '编辑节点', action: () => openEditor(path) },
    { id: 'add-child', label: '添加子节点', action: () => addChild(path) },
    { id: 'add-sibling', label: '添加兄弟节点', disabled: isRoot, action: () => addSibling(path) },
    { id: 'add-parent', label: '添加上级节点', disabled: isRoot, action: () => addParent(path) },
    { id: 'up', label: '上移', disabled: isRoot, action: () => moveSibling(path, -1) },
    { id: 'down', label: '下移', disabled: isRoot, action: () => moveSibling(path, 1) },
    { id: 'fold', label: node && isModelFolded(node) ? '展开该节点' : '折叠该节点', disabled: !hasChildren, action: () => toggleFold(path) },
    { id: 'remove', label: '删除子树', danger: true, disabled: isRoot, action: () => { void removeSubtree(path) } },
    { id: 'ask-ai', label: '对 AI 下指令', disabled: !node, action: () => askAi(path) },
  ]
})
/** 菜单钳制在画布容器内（容器 overflow:hidden，靠边时不做钳制会让末项被裁掉） */
const menuStyle = computed(() => {
  const current = menu.value
  if (!current) return {}
  const canvas = canvasRef.value
  const position = clampMenuPosition(current.x, current.y, menuEntries.value.length, {
    width: canvas?.clientWidth ?? window.innerWidth,
    height: canvas?.clientHeight ?? window.innerHeight,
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
  if (target?.closest('.mindmap-menu')) return
  menu.value = null
}

// ── 滚动条（内容超出视口时出现；轨道点击跳转、滑块拖拽跟手）──
interface ScrollDragState {
  axis: 'x' | 'y'
  startPointer: number
  startProgress: number
  trackPx: number
  thumbPx: number
  layout: AxisLayout
}
let scrollDrag: ScrollDragState | null = null
function scrollLayoutFor(axis: 'x' | 'y', transform: MarkmapZoomTransform): { layout: AxisLayout; translation: number; track: HTMLElement } | null {
  const instance = map
  const canvas = canvasRef.value
  const track = axis === 'x' ? scrollTrackXRef.value : scrollTrackYRef.value
  if (!instance || !canvas || !track) return null
  const viewportPx = axis === 'x' ? canvas.clientWidth : canvas.clientHeight
  const rect = instance.state.rect
  const layout = axis === 'x'
    ? axisLayout(rect.x1, rect.x2, transform.k, viewportPx, panMarginFor(instance, viewportPx))
    : axisLayout(rect.y1, rect.y2, transform.k, viewportPx, panMarginFor(instance, viewportPx))
  return { layout, translation: axis === 'x' ? transform.x : transform.y, track }
}
/** 按滚动进度平移内容：复用官方平移（delta 取反 = 内容随滑块方向走），边界仍由 zoom 事件统一钳制 */
function applyScrollProgress(axis: 'x' | 'y', layout: AxisLayout, progress: number): void {
  const instance = map
  const transform = readZoomTransform()
  if (!instance || !transform) return
  const delta = progressToTranslation(layout, progress) - (axis === 'x' ? transform.x : transform.y)
  if (Math.abs(delta) < 0.1) return
  userAdjustedView = true
  instance.handlePan({
    deltaX: axis === 'x' ? -delta : 0,
    deltaY: axis === 'y' ? -delta : 0,
    preventDefault: () => {},
  } as unknown as WheelEvent)
}
function onScrollTrackDown(axis: 'x' | 'y', event: PointerEvent): void {
  if (event.button !== 0) return
  const transform = readZoomTransform()
  const resolved = transform ? scrollLayoutFor(axis, transform) : null
  if (!transform || !resolved || !resolved.layout.scrollable) return
  event.preventDefault()
  event.stopPropagation()
  const { layout, translation, track } = resolved
  const trackPx = axis === 'x' ? track.clientWidth : track.clientHeight
  const view = axis === 'x' ? scrollX.value : scrollY.value
  const pointer = axis === 'x' ? event.clientX : event.clientY
  const origin = axis === 'x' ? track.getBoundingClientRect().left : track.getBoundingClientRect().top
  const travel = Math.max(1, trackPx - view.thumbPx)
  const onThumb = Boolean((event.target as Element | null)?.closest('.mindmap-scrollbar-thumb'))
  // 点击轨道先把滑块中心移到指针处（之后继续拖动）；按在滑块上则从当前位置跟手
  const progress = onThumb
    ? translationToProgress(layout, translation)
    : clampToRange((pointer - origin - view.thumbPx / 2) / travel, 0, 1)
  if (!onThumb) applyScrollProgress(axis, layout, progress)
  scrollDrag = { axis, startPointer: pointer, startProgress: progress, trackPx, thumbPx: view.thumbPx, layout }
  scrollDragging.value = axis
}

// ── 拖拽换父（拖到目标节点上 = 成为其最后一个子节点）──
let dragCandidate: { path: number[]; startX: number; startY: number; dragging: boolean } | null = null
let dropTargetElement: Element | null = null
function onCanvasPointerDown(event: PointerEvent): void {
  if (event.button !== 0 || mode.value !== 'map') return
  const target = event.target as Element | null
  if (!target || target.closest('circle') || target.closest('.mindmap-node-editor') || target.closest('.mindmap-menu')) return
  const path = pathFromElement(target)
  if (!path) return
  // 键盘可达性：点选节点即把焦点收进编辑器（见 rootRef 注释），此后 Tab/Enter/方向键直接作用于节点
  rootRef.value?.focus({ preventScroll: true })
  dragCandidate = { path, startX: event.clientX, startY: event.clientY, dragging: false }
}
/** 阻断 d3-zoom 的 mousedown 平移与文本选择（仅节点上的按下；折叠圆圈除外） */
function onCanvasMouseDown(event: MouseEvent): void {
  const target = event.target as Element | null
  if (!target || !dragCandidate || target.closest('circle')) return
  event.preventDefault()
  event.stopPropagation()
}
function onWindowPointerMove(event: PointerEvent): void {
  if (scrollDrag) {
    const drag = scrollDrag
    const delta = (drag.axis === 'x' ? event.clientX : event.clientY) - drag.startPointer
    const travel = Math.max(1, drag.trackPx - drag.thumbPx)
    applyScrollProgress(drag.axis, drag.layout, clampToRange(drag.startProgress + delta / travel, 0, 1))
    return
  }
  if (!dragCandidate) return
  if (!dragCandidate.dragging) {
    if (Math.hypot(event.clientX - dragCandidate.startX, event.clientY - dragCandidate.startY) < 5) return
    dragCandidate.dragging = true
    canvasRef.value?.classList.add('is-node-dragging')
  }
  const element = document.elementFromPoint(event.clientX, event.clientY)
  const targetPath = pathFromElement(element)
  const from = dragCandidate.path
  const invalid = !targetPath
    || mindPathKey(targetPath) === mindPathKey(from)
    || (targetPath.length >= from.length && from.every((segment, index) => targetPath[index] === segment))
  const nextTarget = invalid ? null : (element?.closest('g.markmap-node') ?? null)
  if (nextTarget !== dropTargetElement) {
    dropTargetElement?.classList.remove('is-drop-target')
    dropTargetElement = nextTarget
    dropTargetElement?.classList.add('is-drop-target')
  }
}
function onWindowPointerUp(): void {
  if (scrollDrag) {
    scrollDrag = null
    scrollDragging.value = null
    return
  }
  if (!dragCandidate) return
  const wasDragging = dragCandidate.dragging
  const from = dragCandidate.path
  const targetPath = dropTargetElement ? pathFromElement(dropTargetElement) : null
  dragCandidate = null
  dropTargetElement?.classList.remove('is-drop-target')
  dropTargetElement = null
  canvasRef.value?.classList.remove('is-node-dragging')
  if (wasDragging && targetPath) reparent(from, targetPath)
}
/** Escape（仲裁栈层）：拖拽节点中取消本次拖拽（把节点放回原位） */
const unregisterEscapeDrag = registerEscapeLayer(() => {
  if (!dragCandidate?.dragging) return false
  dragCandidate = null
  dropTargetElement?.classList.remove('is-drop-target')
  dropTargetElement = null
  canvasRef.value?.classList.remove('is-node-dragging')
  return true
})
/** 右键菜单的 Escape 层：菜单可见时消费按键，避免落到宿主的更底层（关掉无关面板） */
const unregisterEscapeMenu = registerEscapeLayer(() => {
  if (!menu.value) return false
  menu.value = null
  return true
})

// ── 键盘（画布加速；源码面交给 CodeMirror）──
function onEditorKeydown(event: KeyboardEvent): void {
  if (event.defaultPrevented) return
  const inCodeMirror = Boolean((event.target as Element | null)?.closest?.('.cm-editor'))
  const inOverlayInput = Boolean((event.target as Element | null)?.closest?.('.mindmap-node-editor'))
  // 文本编辑目标：Enter/方向键等属输入框自身行为，宿主不得抢；Ctrl+S 仍由画布统一保存
  const targetElement = event.target as Element | null
  const inEditable = Boolean(targetElement?.closest?.('input, textarea, [contenteditable="true"]'))
  // 按钮/菜单项的可访问名称由键盘激活：焦点在交互控件上时不得把 Enter/Tab/Delete 劫持成画布操作
  const inInteractiveControl = Boolean(targetElement?.closest?.('button, a, [role="menuitem"], .mindmap-header, .mindmap-menu'))
  if (event.ctrlKey || event.metaKey) {
    const key = event.key.toLowerCase()
    if (key === 's') {
      event.preventDefault()
      event.stopPropagation()
      void saveActive()
      return
    }
    if (inCodeMirror || inEditable || inInteractiveControl) return
    if (key === 'enter') {
      // Ctrl/Cmd+Enter：给选中节点添加上级（根无上级，不消费按键）
      if (mode.value !== 'map' || inOverlayInput || !selectedPath.value || selectedPath.value.length === 0) return
      event.preventDefault()
      event.stopPropagation()
      addParent(selectedPath.value)
      return
    }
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
  if (mode.value !== 'map' || inCodeMirror || inOverlayInput || inEditable || inInteractiveControl) return
  if (event.altKey) {
    if (selectedPath.value && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault()
      const delta = event.key === 'ArrowUp' ? -1 : 1
      const next = moveMindSibling(doc.value, selectedPath.value, delta)
      if (next) {
        selectPath(next)
        commitMutation()
      }
    }
    return
  }
  switch (event.key) {
    case 'Tab':
      // Shift+Tab 不消费：把键盘焦点交还给宿主（否则画布成键盘陷阱，永远出不去）
      if (event.shiftKey) return
      event.preventDefault()
      addChild(selectedPath.value ?? [])
      break
    case 'Enter':
      event.preventDefault()
      if (selectedPath.value && selectedPath.value.length > 0) addSibling(selectedPath.value)
      break
    case 'F2':
      event.preventDefault()
      if (selectedPath.value) openEditor(selectedPath.value)
      break
    case 'Delete':
    case 'Backspace':
      if (selectedPath.value && selectedPath.value.length > 0) {
        event.preventDefault()
        void removeSubtree(selectedPath.value)
      }
      break
    case 'Escape':
      // 拖拽中不在元素级消费：交给仲裁栈的拖拽层取消本次拖拽。
      // 这里若先清选中并 preventDefault，分发器会因 defaultPrevented 让位，拖拽状态继续存活、松手照样换父。
      if (dragCandidate?.dragging) return
      // 消费（preventDefault）才让仲裁分发器让位：菜单/编辑覆盖层/选中都没有时放行到更下层
      if (menu.value) {
        menu.value = null
        event.preventDefault()
      } else if (editor.value) {
        editor.value = null
        event.preventDefault()
      } else if (selectedPath.value) {
        selectPath(null)
        event.preventDefault()
      }
      break
    case 'ArrowUp':
    case 'ArrowDown':
      event.preventDefault()
      navigateVertical(event.key === 'ArrowUp' ? -1 : 1)
      break
    case 'ArrowLeft':
      event.preventDefault()
      if (selectedPath.value && selectedPath.value.length > 0) selectPath(selectedPath.value.slice(0, -1))
      break
    case 'ArrowRight': {
      if (!selectedPath.value) break
      event.preventDefault()
      const node = selectedNode.value
      if (node && node.children.length > 0) {
        if (isModelFolded(node)) toggleFold(selectedPath.value)
        selectPath([...selectedPath.value, 0])
      }
      break
    }
    case '+':
    case '=':
      event.preventDefault()
      zoomByStep(zoomStep)
      break
    case '-':
    case '_':
      event.preventDefault()
      zoomByStep(1 / zoomStep)
      break
    case '0':
      event.preventDefault()
      resetView()
      break
    default:
      if (event.shiftKey && event.key.toLowerCase() === 'f') {
        event.preventDefault()
        fitView()
      }
  }
}
function navigateVertical(delta: number): void {
  const folded = foldedModelNodes()
  const paths = visibleMindPaths(doc.value, node => folded.has(node))
  const current = selectedPath.value
  if (!current) {
    selectPath(paths[0] ?? null)
    return
  }
  const next = neighborMindPath(paths, current, delta)
  if (next) selectPath(next)
}

// ── 撤销 / 重做（会话内本地栈，快照 = 序列化文档）──
function undo(): void {
  const snapshot = history.undo()
  if (snapshot === null) return
  const parsed = parseMindmap(snapshot)
  if (!parsed.ok) return
  doc.value = parsed.doc
  selectPath(null)
  scheduleSave()
  renderMap(false, false)
}
function redo(): void {
  const snapshot = history.redo()
  if (snapshot === null) return
  const parsed = parseMindmap(snapshot)
  if (!parsed.ok) return
  doc.value = parsed.doc
  selectPath(null)
  scheduleSave()
  renderMap(false, false)
}

// ── 源码面 ──
function switchToSource(): void {
  if (mode.value === 'source') return
  menu.value = null
  editor.value = null
  // 画布随 v-if 卸载：实例与折叠快照一并释放，返回导图时按新数据重建
  map?.destroy()
  map = null
  lastRoot = null
  sourceBaseline.value = serializeMindmap(doc.value)
  sourceDraft.value = sourceBaseline.value
  validateSource(sourceDraft.value)
  mode.value = 'source'
}
function validateSource(value: string): void {
  const parsed = parseMindmap(value)
  sourceErrors.value = parsed.ok ? [] : parsed.errors
}
function onSourceInput(value: string): void {
  validateSource(value)
  window.clearTimeout(saveTimer)
  saveTimer = undefined
  if (sourceErrors.value.length === 0 && value !== sourceBaseline.value) {
    // 合法即自动落盘（与画布面同款防抖）；非法停在草稿态并显式报错
    saveState.value = 'dirty'
    saveTimer = window.setTimeout(() => { saveTimer = undefined; void saveSource() }, C().editor.saveDebounceMs)
  }
}
async function saveSource(): Promise<boolean> {
  for (;;) {
    const submitted = sourceDraft.value
    const parsed = parseMindmap(submitted)
    if (!parsed.ok) {
      sourceErrors.value = parsed.errors
      discreteMessage.warning('源码不是合法格式，未保存')
      return false
    }
    const canonical = serializeMindmap(parsed.doc)
    const ok = await persist(canonical)
    if (!ok) return false
    doc.value = parsed.doc
    selectPath(null)
    sourceBaseline.value = canonical
    sourceErrors.value = []
    // 源码保存即新基线（跨编辑面的撤销不延续）
    history.reset(canonical)
    renderMap(false, false)
    if (sourceDraft.value === submitted) {
      sourceDraft.value = canonical
      return true
    }
    // 保存期间继续敲入的新草稿不得被旧保存回写覆盖：保留草稿并继续保存最新版本；
    // 新草稿非法则停在 dirty 等用户修正，由防抖/下一次保存接手
    validateSource(sourceDraft.value)
    if (sourceErrors.value.length > 0) {
      saveState.value = 'dirty'
      return false
    }
    const latest = parseMindmap(sourceDraft.value)
    if (latest.ok && serializeMindmap(latest.doc) === canonical) {
      sourceDraft.value = canonical
      return true
    }
  }
}
async function applySourceAndReturn(): Promise<void> {
  if (sourceErrors.value.length > 0) {
    discreteMessage.warning('源码不是合法格式，无法返回导图')
    return
  }
  if (sourceDirty.value && !(await saveSource())) return
  mode.value = 'map'
  pendingFit = true
  void nextTick(() => renderMap(true, false))
}
function discardSource(): void {
  window.clearTimeout(saveTimer)
  saveTimer = undefined
  sourceDraft.value = sourceBaseline.value
  validateSource(sourceDraft.value)
  sourceErrors.value = []
  saveState.value = 'clean'
}
function switchToMap(): void {
  if (mode.value === 'map') return
  void applySourceAndReturn()
}

// ── 读盘 / 写回（CAS）──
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
    const parsed = parseMindmap(result.content)
    if (!parsed.ok) {
      // 解析失败：留在源码面修复（原文不丢，保存被非法态阻断）
      doc.value = createMindmapDocument()
      selectPath(null)
      history.reset(serializeMindmap(doc.value))
      sourceBaseline.value = result.content
      sourceDraft.value = result.content
      sourceErrors.value = parsed.errors
      mode.value = 'source'
      saveState.value = 'clean'
      return
    }
    doc.value = parsed.doc
    if (selectedPath.value && !mindNodeAt(doc.value, selectedPath.value)) selectPath(null)
    history.reset(serializeMindmap(doc.value))
    const keepSourceDraft = preserveMode && mode.value === 'source' && sourceDirty.value
    sourceBaseline.value = serializeMindmap(doc.value)
    if (!keepSourceDraft) sourceDraft.value = sourceBaseline.value
    sourceErrors.value = keepSourceDraft ? sourceErrors.value : []
    saveState.value = keepSourceDraft ? 'dirty' : 'clean'
    // 首次打开入导图面并取景；热刷新保留当前编辑面（源码面草稿已净时同步刷新），
    // 沿用当前取景（pendingFit 只在非静默路径置位——置位会让 afterRender 强制 fitView，
    // 用户当前的缩放/平移被重置成「适应画布」；静默刷新与 TimelineEditor 同口径不动视口，
    // 数据更新后由 afterRender 的 clampViewNow 收敛边界）
    if (!(preserveMode && mode.value === 'source')) {
      mode.value = 'map'
      if (!preserveMode) pendingFit = true
      void nextTick(() => renderMap(!preserveMode))
    } else {
      validateSource(sourceDraft.value)
    }
  } catch (cause) {
    readError.value = describeThrown(cause)
  } finally {
    if (!silent) loading.value = false
  }
}

/** 落盘串行队列（与 TimelineEditor 共用 useOutlineCasPersist）：并发写入（防抖保存 + 手动保存 +
 *  卸载补落盘）排队执行；CAS 冲突走保留模式重载，画布取景不被整块卸载重建 */
const { persist, waitIdle } = useOutlineCasPersist({
  path: props.path,
  stamp,
  saving,
  saveState,
  cancelSaveTimer: () => window.clearTimeout(saveTimer),
  getCurrentContent: () => {
    if (mode.value === 'source') {
      const parsed = parseMindmap(sourceDraft.value)
      return parsed.ok ? serializeMindmap(parsed.doc) : sourceDraft.value
    }
    return serializeMindmap(doc.value)
  },
  error,
})
async function saveActive(): Promise<void> {
  if (mode.value === 'source') await saveSource()
  else await persist(serializeMindmap(doc.value))
}

const hasUnsavedOutline = (): boolean =>
  sourceDirty.value || saveState.value === 'dirty' || saveState.value === 'saving'

/** 立即落盘并等待在途队列收口（关窗/切书探针）；返回是否已无待保存内容 */
async function flushOutlineNow(): Promise<boolean> {
  if (mode.value === 'source') {
    if (sourceDirty.value && !(await saveSource())) return false
  } else if (saveState.value === 'dirty') {
    if (!(await persist(serializeMindmap(doc.value)))) return false
  }
  if (!(await waitIdle())) return false
  // 在途窗口内可能又有新改动：再收口一次
  if (hasUnsavedOutline()) {
    if (mode.value === 'source') {
      if (sourceDirty.value && !(await saveSource())) return false
    } else if (saveState.value === 'dirty') {
      if (!(await persist(serializeMindmap(doc.value)))) return false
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

// ── 生命周期 ──
let resizeObserver: ResizeObserver | null = null
let unsubscribeFileChange: (() => void) | null = null
/** 目录监听：外部编辑器/脚本直接改盘时同样热刷新（AGENT_FILE_CHANGE 只覆盖产品写入车道） */
let unsubscribeTreeChange: (() => void) | null = null
/** 画布视图拖拽起点：只有真正的拖动（>4px）才视为「用户手动调过取景」，
 *  单击节点不应关掉容器尺寸变化后的自动取景（否则展开底部抽屉后画布可能被裁在视口外）。 */
let viewDragStart: { x: number; y: number } | null = null
function rememberViewPointerDown(event: PointerEvent): void {
  viewDragStart = { x: event.clientX, y: event.clientY }
}
function refreshZoomLabelOn(event: Event): void {
  if (event.type === 'wheel') {
    userAdjustedView = true
  } else if (event.type === 'pointerup' && viewDragStart) {
    const pointer = event as PointerEvent
    const moved = Math.hypot(pointer.clientX - viewDragStart.x, pointer.clientY - viewDragStart.y)
    if (moved > 4) userAdjustedView = true
    viewDragStart = null
  }
  updateZoomLabel()
}

/**
 * 画布滚轮口径（与角色关系图、时间轴同源）：
 * - Ctrl（macOS 为 Cmd）+ 滚轮 = 缩放（官方 d3-zoom 接管，锚点在光标处）；
 * - 单独滚轮 = 上下平移，绝不缩放；Shift+滚轮 = 横向平移（导图常常宽于视口）。
 * 官方 markmap 的滚轮平移是斜向的（同时吃 deltaX/deltaY），此处按修饰键只保留一个方向，
 * 复用官方平移实现得到纯纵向/纯横向平移；平移边界由 zoom 事件统一钳制（到边即停）。
 */
function onCanvasWheel(event: WheelEvent): void {
  if (event.ctrlKey || event.metaKey) return
  if (!map) return
  event.preventDefault()
  userAdjustedView = true
  // 行/页增量先归一为像素（与另两张画布同一口径），否则 Firefox 的行模式滚动距离会明显偏小
  const rawDelta = event.deltaY !== 0 ? event.deltaY : event.deltaX
  const delta = wheelDeltaPx(rawDelta, event.deltaMode, {
    lineHeightPx: C().ui.graphWheelLineHeightPx,
    viewportHeightPx: canvasRef.value?.clientHeight,
  })
  const horizontal = event.shiftKey
  map.handlePan({
    deltaX: horizontal ? delta : 0,
    deltaY: horizontal ? 0 : delta,
    preventDefault: () => {},
  } as unknown as WheelEvent)
}

// 画布容器随模式 v-if 挂载/卸载：取景观察者、缩放读数监听与指针监听在单点挂卸
watch(canvasRef, (element, previous) => {
  previous?.removeEventListener('wheel', refreshZoomLabelOn)
  previous?.removeEventListener('wheel', onCanvasWheel)
  previous?.removeEventListener('pointerdown', rememberViewPointerDown)
  previous?.removeEventListener('pointerup', refreshZoomLabelOn)
  if (previous) {
    previous.removeEventListener('pointerdown', onCanvasPointerDown, true)
    previous.removeEventListener('mousedown', onCanvasMouseDown, true)
    previous.removeEventListener('dblclick', onCanvasDblClick, true)
  }
  resizeObserver?.disconnect()
  resizeObserver = null
  if (!element) {
    scrollDrag = null
    scrollDragging.value = null
    scrollX.value = { visible: false, thumbPx: 0, offsetPx: 0 }
    scrollY.value = { visible: false, thumbPx: 0, offsetPx: 0 }
    return
  }
  element.addEventListener('wheel', refreshZoomLabelOn, { passive: true })
  element.addEventListener('wheel', onCanvasWheel, { passive: false })
  element.addEventListener('pointerdown', rememberViewPointerDown)
  element.addEventListener('pointerup', refreshZoomLabelOn)
  element.addEventListener('pointerdown', onCanvasPointerDown, true)
  element.addEventListener('mousedown', onCanvasMouseDown, true)
  // 捕获阶段：markmap 在 foreignObject 上 stopPropagation 了 dblclick，冒泡收不到
  element.addEventListener('dblclick', onCanvasDblClick, true)
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      if (element.clientWidth <= 0 || element.clientHeight <= 0) return
      // 容器尺寸变化（底部版本抽屉开合等）后重新取景；用户手动调过取景则只收敛边界
      if (pendingFit || !userAdjustedView) {
        void fitView()
      } else {
        clampViewNow()
      }
    })
    resizeObserver.observe(element)
  }
  // 轨道刚挂载时量一次长度（滚动条常驻渲染、隐藏时只淡出，尺寸始终可测）
  void nextTick(refreshViewNow)
})

onMounted(() => {
  void load()
  window.addEventListener('pointerdown', onDocumentPointerDown)
  window.addEventListener('pointermove', onWindowPointerMove)
  window.addEventListener('pointerup', onWindowPointerUp)
  unsubscribeFileChange = window.inkmind.agent.onFileChange(payload => {
    if (payload.filePath !== props.path) return
    if (sourceDirty.value || saveState.value === 'dirty' || saveState.value === 'saving') return
    if (editor.value || removeConfirmPending) return
    void load(true)
  })
  unsubscribeTreeChange = window.inkmind.editor.onTreeChanged(payload => {
    if (!payload.changedPaths.includes(props.path)) return
    if (sourceDirty.value || saveState.value === 'dirty' || saveState.value === 'saving') return
    if (editor.value || removeConfirmPending) return
    void load(true)
  })
})
onBeforeUnmount(() => {
  unregisterPendingSave()
  // 卸载前补一次在途防抖落盘（best-effort）：切标签/切文件让组件卸载时，防抖窗口内的改动
  // 别无触发点——只清定时器等于把「编辑即保存」降级为「编辑或丢」（与 cgraph 面板同口径）
  if (mode.value === 'source') {
    if (sourceDirty.value) void saveSource()
  } else if (saveState.value === 'dirty') {
    void persist(serializeMindmap(doc.value))
  }
  window.clearTimeout(saveTimer)
  window.removeEventListener('pointerdown', onDocumentPointerDown)
  window.removeEventListener('pointermove', onWindowPointerMove)
  window.removeEventListener('pointerup', onWindowPointerUp)
  scrollDrag = null
  scrollDragging.value = null
  unregisterEscapeDrag()
  unregisterEscapeMenu()
  unsubscribeFileChange?.()
  unsubscribeFileChange = null
  unsubscribeTreeChange?.()
  unsubscribeTreeChange = null
  resizeObserver?.disconnect()
  resizeObserver = null
  map?.destroy()
  map = null
})

watch(theme, () => { if (map) renderMap(false) })

// 宿主 Ctrl+S / 命令面板「保存」的统一入口：按当前模式落盘（源码面非法 JSON 时拒绝并提示）
defineExpose({ saveActive })
</script>

<style scoped>
.mindmap-editor { display: flex; min-width: 0; min-height: 0; flex: 1; flex-direction: column; overflow: hidden; background: var(--ink-canvas-sub); outline: none; }
.mindmap-header { display: flex; flex-wrap: wrap; align-items: center; gap: var(--ink-sp-2); row-gap: var(--ink-sp-1); min-height: 40px; padding: var(--ink-sp-1) var(--ink-sp-3); border-bottom: 1px solid var(--ink-line); background: var(--ink-panel); }
.mindmap-title { font-family: var(--ink-font-mono); font-size: var(--ink-fs-sm); color: var(--ink-text-sub); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mindmap-header-spacer { flex: 1 1 auto; }
.mindmap-save-state { font-size: var(--ink-fs-xs); }
.mindmap-save-state.is-dirty { color: var(--ink-warning); }
.mindmap-save-state.is-saving { color: var(--ink-accent); }
.mindmap-save-state.is-saved { color: var(--ink-success); }
.mindmap-error { font-size: var(--ink-fs-xs); color: var(--ink-error); max-width: 40%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mindmap-chip { font: inherit; font-size: var(--ink-fs-sm); color: var(--ink-text); background: var(--ink-panel-raised); border: 1px solid var(--ink-border); border-radius: var(--ink-radius-sm); padding: 2px var(--ink-sp-2); cursor: pointer; white-space: nowrap; }
.mindmap-chip:hover:not(:disabled) { border-color: var(--ink-accent-line); }
.mindmap-chip.primary { color: var(--ink-primary); border-color: var(--ink-primary); }
.mindmap-chip:disabled { opacity: 0.5; cursor: not-allowed; }
.mindmap-zoom { display: inline-flex; align-items: center; gap: 2px; padding: 2px; border: 1px solid var(--ink-border); border-radius: var(--ink-radius-pill); background: var(--ink-panel-raised); }
.mindmap-zoom-btn { min-width: 22px; height: 22px; padding: 0 var(--ink-sp-1); border: 1px solid transparent; border-radius: var(--ink-radius-pill); background: none; color: var(--ink-text); font: inherit; font-size: var(--ink-fs-sm); line-height: 1; cursor: pointer; white-space: nowrap; }
.mindmap-zoom-btn:hover:not(:disabled) { background: var(--ink-surface-hover); color: var(--ink-accent); }
.mindmap-zoom-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.mindmap-zoom-level { min-width: 38px; text-align: center; color: var(--ink-text-sub); font-size: var(--ink-fs-xs); font-variant-numeric: tabular-nums; }
.mindmap-mode-switch { display: inline-flex; gap: 2px; padding: 2px; border: 1px solid var(--ink-border); border-radius: var(--ink-radius-pill); background: var(--ink-panel-sub); }
.mindmap-mode-switch button { font: inherit; font-size: var(--ink-fs-sm); color: var(--ink-text-sub); background: none; border: 1px solid transparent; border-radius: var(--ink-radius-pill); padding: 2px var(--ink-sp-3); cursor: pointer; }
.mindmap-mode-switch button.active { border-color: var(--ink-accent-line); background: var(--ink-panel-raised); color: var(--ink-text); }
.mindmap-state { display: grid; flex: 1; place-content: center; justify-items: center; gap: var(--ink-sp-2); color: var(--ink-text-sub); font-size: var(--ink-fs-sm); }
.mindmap-state-title { margin: 0; }
.mindmap-body { display: flex; min-height: 0; flex: 1; }
.mindmap-canvas { position: relative; flex: 1 1 auto; min-width: 0; overflow: hidden; background-image: radial-gradient(circle, var(--ink-border-light) 1px, transparent 1px); background-size: 24px 24px; }
/* markmap 官方暗色类（.markmap-dark .markmap 内置变量覆写）只管折叠圆圈的底色；
   节点文字/代码块底色等已由本组件 CSS 用 --ink-* token 接管，此处只借官方暗色变量补齐圆圈 */
.mindmap-canvas.is-node-dragging { cursor: grabbing; }
/* 滚动条：内容超出视口时出现（右侧纵向 / 底部横向），滑块可拖、轨道点击跳转；
   内容装得下时淡出且不接收指针事件（不给「还能滚」的错觉）。 */
.mindmap-scrollbar { position: absolute; z-index: 5; touch-action: none; transition: opacity 0.16s ease; }
.mindmap-scrollbar.is-vertical { top: 0; right: 0; bottom: 10px; width: 10px; }
.mindmap-scrollbar.is-horizontal { left: 0; right: 10px; bottom: 0; height: 10px; }
.mindmap-scrollbar.is-hidden { opacity: 0; pointer-events: none; }
.mindmap-scrollbar-thumb { position: absolute; background: var(--ink-scroll-thumb); border-radius: var(--ink-radius-pill); }
.mindmap-scrollbar.is-vertical .mindmap-scrollbar-thumb { top: 0; left: 2px; width: 6px; cursor: grab; }
.mindmap-scrollbar.is-horizontal .mindmap-scrollbar-thumb { left: 0; top: 2px; height: 6px; cursor: grab; }
.mindmap-scrollbar-thumb:hover, .mindmap-scrollbar-thumb.is-dragging { background: var(--ink-text-sub); }
.mindmap-scrollbar-thumb.is-dragging { cursor: grabbing; }
.mindmap-canvas.has-h-scroll .mindmap-status { bottom: 16px; }
.mindmap-svg { width: 100%; height: 100%; }
.mindmap-empty { position: absolute; inset: 0; display: grid; place-content: center; justify-items: center; gap: var(--ink-sp-2); color: var(--ink-text-sub); pointer-events: none; }
.mindmap-empty p { margin: 0; }
.mindmap-empty-sub { font-size: var(--ink-fs-xs); color: var(--ink-text-disabled); }
.mindmap-empty .mindmap-chip { pointer-events: auto; }
.mindmap-status { position: absolute; left: var(--ink-sp-3); bottom: var(--ink-sp-2); font-size: var(--ink-fs-xs); color: var(--ink-text-disabled); pointer-events: none; }
.mindmap-node-editor { position: absolute; z-index: 6; display: flex; flex-direction: column; gap: var(--ink-sp-2); width: 320px; padding: var(--ink-sp-3); border: 1px solid var(--ink-accent-line); border-radius: var(--ink-radius-md); background: var(--ink-panel-raised); box-shadow: var(--ink-shadow-md, var(--ink-shadow-sm)); }
.mindmap-node-field { display: flex; flex-direction: column; gap: var(--ink-sp-1); font-size: var(--ink-fs-sm); color: var(--ink-text-sub); }
.mindmap-node-actions { display: flex; justify-content: flex-end; gap: var(--ink-sp-2); }
.mindmap-menu { position: absolute; z-index: 8; display: flex; min-width: 132px; flex-direction: column; padding: var(--ink-sp-1); border: 1px solid var(--ink-border); border-radius: var(--ink-radius-sm); background: var(--ink-panel); box-shadow: var(--ink-shadow-sm); }
.mindmap-menu-item { font: inherit; font-size: var(--ink-fs-sm); text-align: start; color: var(--ink-text); background: none; border: 1px solid transparent; border-radius: var(--ink-radius-xs); padding: 3px var(--ink-sp-2); cursor: pointer; white-space: nowrap; }
.mindmap-menu-item:hover:not(:disabled) { background: var(--ink-surface-hover); color: var(--ink-accent); }
.mindmap-menu-item:disabled { color: var(--ink-text-disabled); cursor: default; }
.mindmap-menu-item.danger { color: var(--ink-error); }
.mindmap-input, .mindmap-textarea { font: inherit; font-size: var(--ink-fs-base); color: var(--ink-text); background: var(--ink-bg-sub); border: 1px solid var(--ink-border); border-radius: var(--ink-radius-sm); padding: var(--ink-sp-1) var(--ink-sp-2); }
.mindmap-textarea { resize: vertical; }
/* markmap 节点样式（库渲染在组件 DOM 内，scoped 需 :deep） */
.mindmap-canvas :deep(.markmap-node) { cursor: pointer; }
.mindmap-canvas :deep(.markmap-node.is-selected foreignObject) { outline: 2px solid var(--ink-accent); outline-offset: 2px; border-radius: var(--ink-radius-sm); }
.mindmap-canvas :deep(.markmap-node.is-drop-target foreignObject) { outline: 2px dashed var(--ink-accent-line); outline-offset: 2px; border-radius: var(--ink-radius-sm); }
.mindmap-canvas :deep(.ink-mm-title) { display: block; font-size: var(--ink-fs-base); color: var(--ink-text); }
.mindmap-canvas :deep(.ink-mm-body) { display: -webkit-box; -webkit-line-clamp: 4; -webkit-box-orient: vertical; overflow: hidden; margin-top: 2px; font-size: var(--ink-fs-xs); color: var(--ink-text-sub); }
/* 低缩放（is-compact）：只留标题。正文在 8px 上下只会变成灰色噪点，且节点盒仍按原宽度留白，
   隐藏后标题与分支结构反而更清楚（放大回细节层自动恢复）。 */
.mindmap-canvas.is-compact :deep(.ink-mm-body) { display: none; }
.mindmap-canvas :deep(.markmap-node > circle) { stroke-width: 2; }
.mindmap-canvas :deep(.markmap-link) { stroke-width: 2; }
</style>
