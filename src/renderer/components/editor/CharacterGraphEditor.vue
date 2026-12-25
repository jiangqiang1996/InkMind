<template>
  <section class="cgraph-editor" :aria-label="`角色关系图：${path}`">
    <header class="cgraph-header">
      <span class="cgraph-title">{{ path }}</span>
      <span v-if="saving" class="cgraph-save-state is-saving">保存中…</span>
      <span v-if="saveNotice !== ''" class="cgraph-save-state" :class="{ 'is-error': saveNotice === '保存失败' }">{{ saveNotice }}</span>
      <span v-if="error" class="cgraph-error" role="alert">{{ error }}</span>
      <div class="cgraph-header-spacer" />
      <template v-if="mode === 'map'">
        <div class="cgraph-zoom" role="group" aria-label="视图缩放">
          <button type="button" class="cgraph-chip" aria-label="缩小" title="缩小（到可读下限为止）" :disabled="!canZoomOut" @click="zoomByStep(1 / zoomStep)">－</button>
          <span class="cgraph-zoom-level" aria-label="当前缩放">{{ zoomPercent }}%</span>
          <button type="button" class="cgraph-chip" aria-label="放大" title="放大" :disabled="!canZoomIn" @click="zoomByStep(zoomStep)">＋</button>
          <button type="button" class="cgraph-chip" aria-label="适应画布" title="适应画布（完整总览，可再放大）" @click="fitCanvas()">适应</button>
          <button type="button" class="cgraph-chip" aria-label="实际大小" title="实际大小" @click="resetZoom">100%</button>
        </div>
        <div class="cgraph-cursor" role="group" aria-label="关系时间游标（按章号）">
          <span class="cgraph-cursor-label">游标</span>
          <button
            type="button"
            class="cgraph-chip cgraph-cursor-prev"
            aria-label="上一章"
            :disabled="!canCursorPrev"
            :title="cursorStepHint(-1)"
            @click="stepCursor(-1)"
          >◀</button>
          <input
            v-model.number="chapterCursor"
            class="cgraph-cursor-input cgraph-cursor-chapter-input"
            type="number"
            min="1"
            :max="maxChapter"
            aria-label="游标章号"
            :disabled="maxChapter <= 1"
            :title="cursorRangeHint === '' ? '查看该章号时刻的关系阶段' : cursorRangeHint"
          >
          <button
            type="button"
            class="cgraph-chip cgraph-cursor-next"
            aria-label="下一章"
            :disabled="!canCursorNext"
            :title="cursorStepHint(1)"
            @click="stepCursor(1)"
          >▶</button>
          <button
            type="button"
            class="cgraph-chip cgraph-cursor-latest"
            :disabled="!canCursorNext"
            :title="cursorStepHint(1)"
            @click="chapterCursor = maxChapter"
          >最新</button>
        </div>
        <input
          v-model="query"
          class="cgraph-search"
          type="search"
          placeholder="搜索角色…"
          aria-label="搜索角色"
          @keydown.enter="onSearchEnter"
          @keydown.esc="onSearchEscape"
        >
        <span v-if="query.trim() !== ''" class="cgraph-search-hint">{{ matchedPaths.size }} / {{ nodes.length }}</span>
        <button type="button" class="cgraph-chip cgraph-layout-trigger" :aria-expanded="layoutOpen" @click="layoutOpen = !layoutOpen">布局</button>
        <button
          v-if="unregisteredCount > 0"
          type="button"
          class="cgraph-chip"
          @click="registerAllCards"
        >登记未登记卡（{{ unregisteredCount }}）</button>
        <button
          v-if="unregisteredCount > 0"
          type="button"
          class="cgraph-chip"
          @click="askAiForUnregistered"
        >AI 完善角色文档</button>
        <button
          v-if="excluded.length > 0"
          type="button"
          class="cgraph-chip cgraph-exclude-trigger"
          :aria-expanded="excludeOpen"
          @click="excludeOpen = !excludeOpen"
        >已排除（{{ excluded.length }}）</button>
      </template>
      <div class="cgraph-mode-switch" role="group" aria-label="编辑模式">
        <button type="button" :class="{ active: mode === 'map' }" :aria-pressed="mode === 'map'" @click="switchToMap">画布</button>
        <button type="button" :class="{ active: mode === 'source' }" :aria-pressed="mode === 'source'" @click="switchToSource">源码</button>
      </div>
      <button type="button" class="cgraph-chip" :disabled="saving" @click="saveActive">保存</button>
      <div v-if="layoutOpen" class="cgraph-layout-panel" role="dialog" aria-label="自动布局">
        <p class="cgraph-layout-title">自动布局（写回角色卡坐标）</p>
        <button type="button" class="cgraph-chip" @click="runLayout('ring')">环形布局</button>
        <button type="button" class="cgraph-chip" @click="runLayout('grid')">网格布局</button>
        <button type="button" class="cgraph-chip" @click="runLayout('force')">力导向布局（按关系聚拢）</button>
        <p class="cgraph-layout-hint">未登记卡没有元数据块，布局只对本次会话生效</p>
      </div>
      <div v-if="excludeOpen" class="cgraph-layout-panel cgraph-exclude-panel" role="dialog" aria-label="已排除的文件">
        <p class="cgraph-layout-title">已排除的文件（{{ excluded.length }}）</p>
        <ul class="cgraph-exclude-list">
          <li v-for="item in excluded" :key="item" class="cgraph-exclude-item">
            <span class="cgraph-exclude-path" :title="item">{{ item }}</span>
            <button type="button" class="cgraph-chip" @click="restoreExcluded(item)">恢复</button>
          </li>
        </ul>
        <p v-if="excluded.length === 0" class="cgraph-layout-hint">在角色卡上右键选「从此图排除」，文件本身不会被修改。</p>
        <p v-else class="cgraph-layout-hint">排除只影响这张图：角色卡文件与其关系记录原样保留。</p>
      </div>
    </header>

    <details v-if="reportCount > 0" class="cgraph-report">
      <summary>读取报告：{{ reportSummary }}</summary>
      <ul>
        <li v-if="truncated">角色卡数量超过上限，仅显示前 {{ C().characterGraph.maxCards }} 张。</li>
        <li v-for="entry in broken" :key="`broken-${entry.path}`">损坏：{{ entry.path }}（{{ entry.errors.join('；') }}）</li>
        <li v-for="entry in unresolved" :key="`un-${entry.sourcePath}-${entry.relationId}`">悬空引用：{{ entry.sourcePath }} 指向未知 id「{{ entry.to }}」</li>
        <li v-for="entry in duplicateIds" :key="`dup-${entry.id}`">重复 id「{{ entry.id }}」：{{ entry.paths.join('、') }}</li>
        <li v-for="entry in edgeIdConflicts" :key="`edge-conflict-${entry.id}`">边 id 冲突「{{ entry.id }}」：{{ entry.pairs.join('、') }}</li>
      </ul>
    </details>

    <p v-if="loading" class="cgraph-state" role="status">正在读取角色关系图…</p>
    <div v-else-if="readError" class="cgraph-state">
      <p class="cgraph-state-title">{{ readError }}</p>
      <button type="button" class="cgraph-chip" @click="load()">重新加载</button>
    </div>
    <div v-else class="cgraph-body">
      <div v-if="mode === 'map'" ref="canvasWrapRef" class="cgraph-canvas-wrap" :class="{ 'is-compact': isCompact }" data-canvas-zoom-surface @wheel.capture="onCanvasWheel">
        <VueFlow
          :id="flowId"
          class="cgraph-flow"
          :nodes="flowNodes"
          :edges="renderedEdges"
          :node-types="nodeTypes"
          :edge-types="edgeTypes"
          :min-zoom="flowZoomMin"
          :max-zoom="zoomLimits.max"
          :default-viewport="defaultViewport"
          :connection-mode="ConnectionMode.Loose"
          :pan-on-drag="true"
          :select-nodes-on-drag="false"
          :zoom-on-scroll="false"
          :pan-on-scroll="false"
          :zoom-on-pinch="false"
          @connect="onConnect"
          @node-click="onNodeClick"
          @pane-click="onPaneClick"
          @edge-click="onEdgeClick"
          @node-context-menu="onNodeContextMenu"
          @edge-context-menu="onEdgeContextMenu"
          @pane-context-menu="onPaneContextMenu"
          @node-drag-start="onNodeDragStart"
          @node-drag-stop="onNodeDragStop"
          @viewport-change-end="onViewportChangeEnd"
        />
        <div v-if="nodes.length === 0" class="cgraph-empty">
          <p>此目录暂无角色卡</p>
          <p class="cgraph-empty-sub">在「设计/角色设计」右键新建「角色卡」，或让代理为你生成角色文档</p>
        </div>
        <aside v-if="selectedNode && panelCard" ref="panelRef" class="cgraph-panel" aria-label="角色卡详情">
          <header class="cgraph-panel-header">
            <span class="cgraph-panel-title">{{ selectedNode.card.name }}</span>
            <span v-if="!selectedNode.registered" class="cgraph-panel-badge">未登记</span>
            <span class="cgraph-panel-save" :class="{ 'is-error': panelSaveLabel === '写入失败' || panelSaveLabel === '校验未通过' }">{{ panelSaveLabel }}</span>
            <div class="cgraph-header-spacer" />
            <button v-if="focusedRelationId" type="button" class="cgraph-chip" @click="clearRelationFocus">显示全部关系</button>
            <button type="button" class="cgraph-chip" @click="closePanel">关闭</button>
          </header>
          <p v-if="selectedNode.warnings.length > 0" class="cgraph-panel-warn">{{ selectedNode.warnings.join('；') }}</p>
          <div class="cgraph-panel-body">
            <template v-if="!focusedRelationId">
              <button v-if="!selectedNode.registered" type="button" class="cgraph-chip primary" @click="registerCard(selectedNode)">登记此卡</button>
              <label class="cgraph-field">
                <span>名称</span>
                <input v-model="panelCard.name" class="cgraph-input" @input="onPanelInput">
              </label>
              <label class="cgraph-field">
                <span>性别</span>
                <select v-model="panelCard.gender" class="cgraph-input cgraph-gender-select" @change="onPanelInput">
                  <option value="">未设置</option>
                  <option v-for="option in genderOptions" :key="option" :value="option">{{ option }}</option>
                  <option
                    v-if="panelCard.gender !== '' && !genderOptions.includes(panelCard.gender)"
                    :value="panelCard.gender"
                  >{{ panelCard.gender }}（自定义）</option>
                </select>
              </label>
              <label class="cgraph-field">
                <span>定位</span>
                <input v-model="panelCard.role" class="cgraph-input" placeholder="主角 / 反派 / 配角…" @input="onPanelInput">
              </label>
              <label class="cgraph-field">
                <span>阵营</span>
                <input v-model="panelCard.faction" class="cgraph-input" @input="onPanelInput">
              </label>
              <label class="cgraph-field">
                <span>别名</span>
                <input v-model="panelCard.aliases" class="cgraph-input" placeholder="逗号分隔" @input="onPanelInput">
              </label>
              <label class="cgraph-field">
                <span>标签</span>
                <input v-model="panelCard.tags" class="cgraph-input" placeholder="逗号分隔" @input="onPanelInput">
              </label>
              <div class="cgraph-panel-text">
                <p class="cgraph-relations-title">正文预览</p>
                <div
                  v-if="selectedNode.body.trim() !== ''"
                  class="cgraph-panel-text-body"
                  v-html="selectedBodyHtml"
                />
                <p v-else class="cgraph-empty-sub">正文为空——「打开源文件」开始写</p>
              </div>
            </template>
            <div class="cgraph-relations">
              <p class="cgraph-relations-title">{{ focusedRelationId ? '关系（当前连线）' : '关系' }}</p>
              <div
                v-for="relation in visibleRelations"
                :key="relation.id"
                class="cgraph-relation"
                :class="{ 'is-focused': relation.id === focusedRelationId }"
                :data-relation-id="relation.id"
              >
                <p class="cgraph-relation-head">
                  <span class="cgraph-relation-target">→ {{ cardNameById(relation.to) }}</span>
                  <span v-if="activeStageIndexOf(relation.id) >= 0" class="cgraph-relation-active">游标生效：{{ relation.stages[activeStageIndexOf(relation.id)]?.type }}</span>
                  <button type="button" class="cgraph-chip danger" @click="deleteRelation(relation.id, selectedNode?.path ?? '')">删除关系</button>
                </p>
                <div
                  v-for="(stage, stageIndex) in relation.stages"
                  :key="`${relation.id}-${stageIndex}`"
                  class="cgraph-stage"
                  :class="{ 'is-active': stageIndex === activeStageIndexOf(relation.id) }"
                >
                  <label class="cgraph-stage-field">
                    <span>类型</span>
                    <input v-model="stage.type" class="cgraph-input cgraph-stage-type" list="cgraph-relation-types" placeholder="关系类型" @input="onPanelInput">
                  </label>
                  <label class="cgraph-stage-field">
                    <span>起始章</span>
                    <input v-model="stage.since" class="cgraph-input cgraph-stage-since" inputmode="numeric" placeholder="可空" @input="onPanelInput">
                  </label>
                  <label class="cgraph-stage-field">
                    <span>结束章</span>
                    <input v-model="stage.until" class="cgraph-input cgraph-stage-until" inputmode="numeric" placeholder="可空" @input="onPanelInput">
                  </label>
                  <label class="cgraph-stage-field cgraph-stage-field-wide">
                    <span>备注</span>
                    <input v-model="stage.note" class="cgraph-input cgraph-stage-note" placeholder="可空" @input="onPanelInput">
                  </label>
                  <button type="button" class="cgraph-chip" @click="removeStage(relation, stageIndex)">删段</button>
                </div>
                <button type="button" class="cgraph-chip" @click="addStage(relation)">添加阶段</button>
              </div>
              <p v-if="panelCard.relations.length === 0" class="cgraph-empty-sub">在画布上从本卡右侧圆点拖到另一张卡即可建立关系</p>
            </div>
            <p v-if="panelError" class="cgraph-panel-error" role="alert">{{ panelError }}</p>
          </div>
          <footer class="cgraph-panel-footer">
            <button type="button" class="cgraph-chip" @click="openSource(selectedNode)">打开源文件</button>
            <button type="button" class="cgraph-chip" @click="askAiForNode(selectedNode)">对 AI 下指令</button>
          </footer>
        </aside>
        <datalist id="cgraph-relation-types">
          <option v-for="name in relationTypeNames()" :key="name" :value="name" />
        </datalist>
        <div v-if="menu" class="cgraph-menu" :style="menuStyle" role="menu" aria-label="操作菜单" @pointerdown.stop @contextmenu.prevent>
          <button
            v-for="entry in menuEntries"
            :key="entry.id"
            type="button"
            class="cgraph-menu-item"
            :class="{ danger: entry.danger }"
            :disabled="entry.disabled"
            role="menuitem"
            @click="runMenu(entry)"
          >{{ entry.label }}</button>
        </div>
        <div v-if="connectDraft" class="cgraph-modal" role="dialog" aria-label="建立关系">
          <div class="cgraph-modal-card">
            <p class="cgraph-modal-title">
              {{ cardNameById(sourceCardId) }} → {{ cardNameById(targetCardId) }}
            </p>
            <label class="cgraph-field">
              <span>关系类型</span>
              <input v-model="connectType" class="cgraph-input cgraph-connect-type" list="cgraph-relation-types">
            </label>
            <label class="cgraph-field">
              <span>起始章</span>
              <input v-model="connectSince" class="cgraph-input cgraph-connect-since" inputmode="numeric" placeholder="可空（从此章开始生效）">
            </label>
            <label class="cgraph-field">
              <span>备注</span>
              <input v-model="connectNote" class="cgraph-input cgraph-connect-note" placeholder="可空">
            </label>
            <div class="cgraph-modal-actions">
              <button type="button" class="cgraph-chip" @click="connectDraft = null">取消</button>
              <button type="button" class="cgraph-chip primary" @click="confirmConnect">创建关系</button>
            </div>
          </div>
        </div>
      </div>
      <JsonSourcePane
        v-else
        v-model="sourceDraft"
        :errors="sourceErrors"
        label="角色关系图源码编辑器（JSON）"
        :hint="sourceHint"
        @update:model-value="onSourceInput"
      >
        <template #actions>
          <button type="button" class="cgraph-chip" :disabled="sourceErrors.length > 0" @click="saveSourceManually">保存</button>
          <button type="button" class="cgraph-chip" :disabled="sourceErrors.length > 0" @click="applySourceAndReturn">应用并返回画布</button>
          <button type="button" class="cgraph-chip" @click="discardSource">放弃草稿</button>
        </template>
      </JsonSourcePane>
    </div>
  </section>
</template>

<script setup lang="ts">
/**
 * 角色关系图（.rel）：引用文件只存取景，节点与关系来自同目录（含子目录）的角色卡
 * （.md + front matter，shared/character-card-format.ts 解析单源）。
 * 画布面（Vue Flow）：拖拽写 layout、连线写 relations（对称类型双写两端、有向单写 from 侧）、
 * 编辑即保存（防抖 CAS 写回，无手动保存按钮）、自动布局、搜索过滤、实例级右键菜单；
 * 章号游标按分期 since/until 切换边的阶段样式（分期锚点只有章号一种）。
 * 源码面：JSON 引用文件直编。读：CHARACTER_GRAPH_READ 批量投影；写：逐文件 OUTLINE_APPLY。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { registerPendingSave } from '../../utils/pending-saves'
import {
  ConnectionMode,
  MarkerType,
  VueFlow,
  useNodesInitialized,
  useVueFlow,
  type Edge,
  type EdgeMouseEvent,
  type EdgeTypesObject,
  type Node,
  type NodeMouseEvent,
  type NodeTypesObject,
} from '@vue-flow/core'
import '@vue-flow/core/dist/style.css'
import '@vue-flow/core/dist/theme-default.css'
import { C } from '@shared/app-config'
import {
  composeCharacterCardFile,
  createRelationId,
  defaultCharacterCard,
  isSymmetricRelationType,
  normalizeAnchor,
  relationTypeNames,
  stageAt,
  upsertCharacterRelation,
  updateCharacterCardProfile,
  renameCharacterCard,
  setCharacterCardLayout,
  type CharacterRelation,
  type RelationStage,
} from '@shared/character-card-format'
import {
  createCharacterGraphDocument,
  parseCharacterGraph,
  serializeCharacterGraph,
  setCharacterGraphExcludes,
  setCharacterGraphView,
  type CharacterGraphDocument,
} from '@shared/character-graph-format'
import type { CharacterGraphCardNode, CharacterGraphEdgeRecord } from '@shared/types/character-graph'
import { discreteMessage } from '../../composables/discrete'
import { useConfirmDialog } from '../../composables/useConfirmDialog'
import { clampZoom, wheelDeltaPx, wheelZoomFactor } from '../../utils/canvas-wheel'
import { describeThrown } from '../../utils/errors'
import { forceLayout, gridLayout, orderByAdjacency, ringLayout, type GraphLayoutNode } from '../../utils/graph-layout'
import { layoutGraphLabels } from '../../utils/graph-label-layout'
import { registerEscapeLayer } from '../../utils/escape-layers'
import { isImeComposing } from '../../utils/ime'
import { clampMenuPosition } from '../../utils/context-menu-position'
import type { ChapterIndexEntry } from '../../utils/outline-chapters'
import { renderMarkdown } from '../../utils/markdown'
import CardNode from './CharacterGraphCardNode.vue'
import CharacterGraphEdge from './CharacterGraphEdge.vue'
import JsonSourcePane from './JsonSourcePane.vue'

const props = defineProps<{
  /** 关系图引用文件的工作空间相对路径（.rel） */
  path: string
  /** 章号索引（章纲/正文的 `NNNN-标题` 契约），游标章号上限与卡片跳转共用 */
  chapters: Record<string, ChapterIndexEntry>
}>()

const emit = defineEmits<{
  'ask-ai': [prompt: string]
  'open-file': [path: string]
}>()

/** 面板草稿（输入态字符串；保存时经 normalizeAnchor 归一为章号锚点） */
interface StageDraft {
  since: string
  until: string
  type: string
  note: string
}
interface RelationDraft {
  id: string
  to: string
  stages: StageDraft[]
}
interface PanelDraft {
  name: string
  gender: string
  role: string
  faction: string
  aliases: string
  tags: string
  relations: RelationDraft[]
}

type LayoutKind = 'ring' | 'grid' | 'force'
type MenuState =
  | { kind: 'node'; x: number; y: number; path: string }
  | { kind: 'edge'; x: number; y: number; relationId: string; sourcePath: string }
  | { kind: 'pane'; x: number; y: number }

const zoomStep = C().ui.graphZoomStep
/** 手动缩放的可读下限（按钮/滚轮/加号不允许继续缩小） */
const zoomLimits = { min: C().ui.graphZoomMin, max: C().ui.graphZoomMax }
/** 画布允许的最低缩放（仅「适应画布」可到达）：大图（环形布局等）在可读下限内放不下时先看全图 */
const flowZoomMin = C().ui.graphFitMinZoom
/** 细节缩放阈值：低于它只保留角色名（定位/阵营/摘要/未登记徽标整体让位） */
const detailZoom = C().ui.graphDetailZoom
/** 适应画布的留白比例（0..1）：Vue Flow 的 `fitView({ padding })` 数字即**比例**而非像素——
 *  曾误配 28（≈每侧 48% 视口）使适应画布恒被压到最小缩放，初始视图整片卡片缩成小字 */
const fitPadding = C().ui.graphFitPadding
const saveDebounceMs = C().editor.saveDebounceMs
/** 性别下拉选项（出厂 男/女/其他；卡片里已有的自定义取值会额外补一项） */
const genderOptions = C().characterGraph.genderOptions
/** 应用内确认框（删除关系等破坏性动作）：与全仓其它确认入口同源，不用原生 window.confirm */
const { confirm } = useConfirmDialog()

const flowId = `cgraph-${Math.random().toString(36).slice(2, 10)}`
const flow = useVueFlow(flowId)
/** 画布容器（滚轮口径的锚点基准：光标相对视口变换原点的位置） */
const canvasWrapRef = ref<HTMLElement | null>(null)
/** 详情面板根：关系聚焦时只在本实例内滚动（document 全局查询在多窗口/多实例下会命中别人的画布） */
const panelRef = ref<HTMLElement | null>(null)
const nodeTypes = { character: CardNode } as unknown as NodeTypesObject
const edgeTypes = { character: CharacterGraphEdge } as unknown as EdgeTypesObject
const nodesInitialized = useNodesInitialized()
/** 首开取景：等节点完成测量后再 fitView（测量前 fit 会以零尺寸计算，节点落在视口外） */
let pendingInitialFit = false
watch(nodesInitialized, ready => {
  if (!ready) return
  // 首次测量完成：节点尺寸可用于标签避让
  scheduleNodeRectCapture()
  if (pendingInitialFit) {
    pendingInitialFit = false
    fitCanvas(false)
  }
})

const loading = ref(true)
const readError = ref('')
const error = ref('')
const saving = ref(false)
const dragging = ref(false)
const mode = ref<'map' | 'source'>('map')
const nodes = ref<CharacterGraphCardNode[]>([])
const edgesRaw = ref<CharacterGraphEdgeRecord[]>([])
const broken = ref<Array<{ path: string; errors: string[] }>>([])
const unresolved = ref<Array<{ sourcePath: string; relationId: string; to: string }>>([])
const duplicateIds = ref<Array<{ id: string; paths: string[] }>>([])
const edgeIdConflicts = ref<Array<{ id: string; pairs: string[] }>>([])
const truncated = ref(false)
const selectedPath = ref<string | null>(null)
/** 图文件声明的排除清单（相对图文件所在目录；来自 CHARACTER_GRAPH_READ，写回走 .rel 的 exclude） */
const excluded = ref<string[]>([])
const excludeOpen = ref(false)
const panelCard = ref<PanelDraft | null>(null)
const panelError = ref('')
/** 待写回的角色卡路径集合：所有权与面板选中解耦，切换节点/关闭面板后失败仍可重试 */
const panelPendingPaths = ref<Set<string>>(new Set())
const panelOwnerPath = ref<string | null>(null)
const panelSaveLabel = ref('')
function isPanelPending(path: string | null | undefined): boolean {
  return path !== null && path !== undefined && panelPendingPaths.value.has(path)
}
function setPanelPending(path: string, pending: boolean): void {
  const next = new Set(panelPendingPaths.value)
  if (pending) next.add(path)
  else next.delete(path)
  panelPendingPaths.value = next
}
const focusedRelationId = ref<string | null>(null)
/** 点边聚焦时只渲染这一条关系；普通点节点时渲染该卡全部关系 */
const visibleRelations = computed(() => {
  const relations = panelCard.value?.relations ?? []
  if (!focusedRelationId.value) return relations
  return relations.filter(relation => relation.id === focusedRelationId.value)
})
const connectDraft = ref<{ sourcePath: string; targetPath: string } | null>(null)
const connectType = ref('')
const connectSince = ref('')
const connectNote = ref('')
const chapterCursor = ref(1)
const cursorReady = ref(false)
const query = ref('')
const layoutOpen = ref(false)
const menu = ref<MenuState | null>(null)
const graphDoc = ref<CharacterGraphDocument>(createCharacterGraphDocument())
const graphStamp = ref<{ mtimeMs: number; hash: string } | null>(null)
const defaultViewport = ref<{ x: number; y: number; zoom: number } | undefined>(undefined)
const sourceDraft = ref('')
const sourceBaseline = ref('')
const sourceErrors = ref<string[]>([])
const sourceDirty = computed(() => mode.value === 'source' && sourceDraft.value !== sourceBaseline.value)
const sourceHint = computed(() => `${sourceDirty.value ? '有未保存的源码草稿' : '与磁盘一致'} · 此文件只记录取景与 exclude，人物关系写在角色卡 front matter`)

let panelTimer: number | undefined
let panelFlushInFlight: Promise<boolean> | null = null
let viewTimer: number | undefined
let pendingView: { x: number; y: number; zoom: number } | null = null
let viewSavesInFlight = 0
/** 源码自动落盘独立防抖：与取景保存分属两条车道，共用一个定时器会让「刚敲完就平移画布」取消源码保存 */
let sourceTimer: number | undefined
let reloadTimer: number | undefined
/** 组件是否已卸载：卸载后完成的异步写盘不得再排重读定时器（会对已销毁实例发 IPC 并改游离状态） */
let disposed = false
let unsubscribeFileChange: (() => void) | null = null
let unsubscribeTreeChange: (() => void) | null = null

const graphDir = computed(() => {
  const posix = props.path.replace(/\\/g, '/')
  const slash = posix.lastIndexOf('/')
  return slash === -1 ? '.' : posix.slice(0, slash)
})
const maxChapter = computed(() => {
  let max = 0
  for (const key of Object.keys(props.chapters)) {
    const value = Number(key)
    if (Number.isFinite(value) && value > max) max = value
  }
  for (const node of nodes.value) {
    for (const relation of node.card.relations) {
      for (const stage of relation.stages) {
        if (typeof stage.since === 'number') max = Math.max(max, stage.since)
        if (typeof stage.until === 'number') max = Math.max(max, stage.until)
      }
    }
  }
  return Math.max(max, 1)
})
const cardPathById = computed(() => {
  const map = new Map<string, string>()
  for (const node of nodes.value) if (!map.has(node.card.id)) map.set(node.card.id, node.path)
  return map
})
const unregisteredCount = computed(() => nodes.value.filter(node => !node.registered).length)
const selectedNode = computed(() => nodes.value.find(node => node.path === selectedPath.value) ?? null)
/** 详情面板正文预览：只读渲染（renderMarkdown 与编辑区预览/聊天同源，正文不在画布内编辑） */
const selectedBodyHtml = computed(() => (selectedNode.value ? renderMarkdown(selectedNode.value.body) : ''))
const zoomPercent = computed(() => Math.round((flow.viewport?.value?.zoom ?? 1) * 100))
const isCompact = computed(() => (flow.viewport?.value?.zoom ?? 1) < detailZoom)
const canZoomOut = computed(() => (flow.viewport?.value?.zoom ?? 1) > zoomLimits.min + 0.001)
const canZoomIn = computed(() => (flow.viewport?.value?.zoom ?? 1) < zoomLimits.max - 0.001)
// 紧凑模式会隐藏节点副信息、改变卡片高度：重新抓矩形，标签避让跟着卡片实际尺寸走
watch(isCompact, () => scheduleNodeRectCapture())
/** 游标可动范围：全部关系都从第 1 章生效且本书没有章节时，三枚游标按钮没有任何可切换目标 */
const canCursorPrev = computed(() => chapterCursor.value > 1)
const canCursorNext = computed(() => chapterCursor.value < maxChapter.value)
const cursorRangeHint = computed(() => (maxChapter.value <= 1
  ? '暂无可切换的章号：本书还没有章节，关系也都在第 1 章生效'
  : ''))
function cursorStepHint(delta: number): string {
  if (maxChapter.value <= 1) return cursorRangeHint.value
  if (delta < 0) return canCursorPrev.value ? '上一章' : '已经是第一章'
  return canCursorNext.value ? '下一章' : '已经是最后一章'
}
/** 手动保存的瞬时反馈（与自动取景保存区分：自动保存静默，手点「保存」必须有回执） */
const saveNotice = ref('')
let saveNoticeTimer: number | undefined
function flashSaveNotice(text: string): void {
  saveNotice.value = text
  window.clearTimeout(saveNoticeTimer)
  saveNoticeTimer = window.setTimeout(() => { saveNotice.value = '' }, 1800)
}
const reportCount = computed(() =>
  broken.value.length + unresolved.value.length + duplicateIds.value.length + edgeIdConflicts.value.length + (truncated.value ? 1 : 0))
const reportSummary = computed(() => {
  const parts: string[] = []
  if (broken.value.length > 0) parts.push(`损坏 ${broken.value.length}`)
  if (unresolved.value.length > 0) parts.push(`悬空 ${unresolved.value.length}`)
  if (duplicateIds.value.length > 0) parts.push(`重复 id ${duplicateIds.value.length}`)
  if (edgeIdConflicts.value.length > 0) parts.push(`边冲突 ${edgeIdConflicts.value.length}`)
  if (truncated.value) parts.push('已截断')
  return parts.join(' · ')
})
const sourceCardId = computed(() => {
  const draft = connectDraft.value
  if (!draft) return ''
  return nodes.value.find(node => node.path === draft.sourcePath)?.card.id ?? ''
})
const targetCardId = computed(() => {
  const draft = connectDraft.value
  if (!draft) return ''
  return nodes.value.find(node => node.path === draft.targetPath)?.card.id ?? ''
})
/** 搜索匹配（名称/别名/定位/阵营/标签；空串即全部） */
const matchedPaths = computed(() => {
  const needle = query.value.trim().toLowerCase()
  const matched = new Set<string>()
  for (const node of nodes.value) {
    if (needle === '') {
      matched.add(node.path)
      continue
    }
    const haystack = [node.card.name, node.card.role, node.card.faction, ...node.card.aliases, ...node.card.tags].join(' ').toLowerCase()
    if (haystack.includes(needle)) matched.add(node.path)
  }
  return matched
})
const searching = computed(() => query.value.trim() !== '')

/** 画布节点：id = 文件路径（唯一）；无坐标时确定性环形初始布局（拖拽后以卡内 layout 为真源） */
const flowNodes = computed<Node[]>(() => {
  // 初始环形也走邻接排序：不然有关系的两张卡会被目录序甩到半圈之外、连线从圆心横穿（交叉）
  const pathOf = cardPathById.value
  const relationEdges = edgesRaw.value
    .map(edge => ({ from: pathOf.get(edge.from) ?? '', to: pathOf.get(edge.to) ?? '' }))
    .filter(edge => edge.from !== '' && edge.to !== '')
  const ring = ringLayout(orderByAdjacency(nodes.value.map(node => ({ id: node.path })), relationEdges))
  return nodes.value.map(node => {
    const matched = matchedPaths.value.has(node.path)
    return {
      id: node.path,
      type: 'character',
      position: node.card.layout ?? ring.get(node.path) ?? { x: 0, y: 0 },
      data: { node },
      draggable: true,
      class: searching.value && !matched ? 'is-dimmed' : (searching.value && matched ? 'is-match' : undefined),
    }
  })
})

/**
 * 节点世界矩形快照：标签避让的解算输入。刻意只在「节点测量完成 / 拖拽落点 / 重新布局 /
 * 紧凑模式切换」时抓取——拖拽途中逐帧跑 40×N 的避让计算会明显掉帧，松手后一次收敛即可。
 */
interface NodeRect { id: string; x: number; y: number; width: number; height: number }
const nodeRects = ref<NodeRect[]>([])
function captureNodeRects(): void {
  nodeRects.value = flow.nodes.value.map(node => {
    const position = node.computedPosition ?? node.position
    return {
      id: node.id,
      x: position.x,
      y: position.y,
      width: node.dimensions?.width || 180,
      height: node.dimensions?.height || 70,
    }
  })
}
function scheduleNodeRectCapture(): void {
  void nextTick(captureNodeRects)
}

/** 画布边：阶段按章号游标求值；同 id 异对加后缀保证 Vue Flow 边 id 唯一；对称类型无箭头 */
const flowEdges = computed<Edge[]>(() => {
  const pathOf = cardPathById.value
  const used = new Set<string>()
  const list: Edge[] = []
  for (const edge of edgesRaw.value) {
    const source = pathOf.get(edge.from)
    const target = pathOf.get(edge.to)
    if (!source || !target || source === target) continue
    const dimmed = searching.value && (!matchedPaths.value.has(source) || !matchedPaths.value.has(target))
    const activeIndex = stageAt({ id: edge.id, to: edge.to, stages: edge.stages }, chapterCursor.value)
    const stage = activeIndex >= 0 ? edge.stages[activeIndex] : null
    const activeType = stage?.type ?? edge.stages[0]?.type ?? ''
    const typeIndex = Math.max(relationTypeNames().indexOf(activeType), 0)
    const symmetric = activeType !== '' && isSymmetricRelationType(activeType)
    let uniqueId = edge.id
    let suffix = 1
    while (used.has(uniqueId)) {
      suffix += 1
      uniqueId = `${edge.id}#${suffix}`
    }
    used.add(uniqueId)
    const baseClass = stage ? `cgraph-edge cgraph-type-${typeIndex % 5}` : 'cgraph-edge is-unpositioned'
    list.push({
      id: uniqueId,
      source,
      target,
      // 走线用正交折线（smoothstep）而非默认贝塞尔：长边沿「横—竖—横」分层走，
      // 与其它边交叉时仍有清晰的层次与直角，读作「两条线各自走线」而不是一团曲线；
      // 圆角 12 保持现代观感（直角会显得生硬）。交叉的根因是节点位置，不是边类型——
      // 减少交叉要靠布局（环形/网格/力导向）与邻接排序，此处只解决「交叉时的可读性」。
      // type = character：自定义边只改标签位置（避让布局），走线与官方 smoothstep 逐像素一致。
      type: 'character',
      label: stage ? stage.type : '未定位',
      class: dimmed ? `${baseClass} is-dimmed` : baseClass,
      markerEnd: stage && !symmetric ? { type: MarkerType.ArrowClosed, width: 14, height: 14 } : undefined,
      ariaLabel: `关系 ${edge.from} → ${edge.to}：${stage ? stage.type : '未定位'}`,
      data: { relationId: edge.id, sourcePath: edge.sourcePath },
    })
  }
  return list
})

/**
 * 边标签避让（全部标签常显）：以节点矩形为障碍、短边优先做确定性贪心摆放。
 * 解出的位置是世界坐标，缩放/平移随画布一起变换；节点拖拽落点或重新布局后重算。
 */
const labelPlacements = computed(() => {
  const edges = flowEdges.value
    .map(edge => ({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      label: typeof edge.label === 'string' ? edge.label : '',
    }))
    .filter(edge => edge.label !== '')
  return layoutGraphLabels(nodeRects.value, edges, { fontSize: 11 })
})
const renderedEdges = computed<Edge[]>(() => flowEdges.value.map(edge => {
  const placement = labelPlacements.value.get(edge.id)
  if (!placement) return edge
  return {
    ...edge,
    data: {
      ...((edge.data as Record<string, unknown> | undefined) ?? {}),
      labelPosition: { x: placement.x, y: placement.y, leader: placement.leader },
    },
  }
}))

function isStaleError(cause: unknown): boolean {
  // IPC 拒绝经 Electron 序列化后只剩 message/stack，自定义 code 不会保留；只认主进程文案
  // （outline-store 的 STALE_OUTLINE 文案单源 uiMessages.outlineStaleConflict，与 .mind/.tl 画布同口径）。
  return describeThrown(cause).includes(C().uiMessages.outlineStaleConflict)
}
function cardNameById(id: string): string {
  const path = cardPathById.value.get(id)
  if (!path) return `${id}（未知）`
  return path.slice(path.lastIndexOf('/') + 1).replace(/\.[^.]+$/, '')
}
function stemOfCardPath(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1).replace(/\.[^.]+$/, '')
}
function splitList(value: string): string[] {
  return value.split(/[,，]/).map(item => item.trim()).filter(item => item !== '')
}
/** 阶段锚点文本 → 章号（空串 = 无锚点；非法返回 undefined） */
function parseAnchorText(raw: string): number | null | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  if (!/^\d+$/.test(trimmed)) return undefined
  const value = Number(trimmed)
  return value >= 1 ? value : undefined
}
/** 某条关系在游标章号的生效段下标（面板徽标与边标签共用同一求值） */
function activeStageIndexOf(relationId: string): number {
  const node = selectedNode.value
  const relation = node?.card.relations.find(item => item.id === relationId)
  return relation ? stageAt(relation, chapterCursor.value) : -1
}

// ── 读盘 / 投影 ──
let projectionRevision = 0
async function load(preserve = false): Promise<void> {
  // 源码面存在未保存草稿或面板在编时推迟整次重读：广播触发的重读会在编辑中途覆盖用户改动
  if (preserve && mode.value === 'source' && sourceDirty.value) return
  if (preserve && panelPendingPaths.value.size > 0) return
  // 在途卡片写入期间同样推迟（有界重试）：此刻磁盘可能尚未落盘，读到的旧内容会把
  // 节点对象与版本戳整体换回旧值——在编改动与后续写入的 CAS 基线一起被推翻
  if (preserve && writesInFlight > 0) {
    scheduleReload()
    return
  }
  // 卡片写入、下一次读盘都使旧结果过期。读取途中开始编辑时也不能替换节点对象，
  // 否则防抖保存会从刚被覆盖的节点中取到旧内容。
  const revision = ++projectionRevision
  const stale = () => revision !== projectionRevision || (preserve && (
    panelPendingPaths.value.size > 0 || sourceDirty.value || dragging.value
  ))
  if (!preserve) loading.value = true
  readError.value = ''
  try {
    const graphRead = await window.inkmind.editor.readOutline({ filePath: props.path })
    if (stale()) return
    graphStamp.value = { mtimeMs: graphRead.mtimeMs, hash: graphRead.hash }
    const parsed = parseCharacterGraph(graphRead.content)
    // 竞态复核：重读含多次 await，进入时未脏不代表写回时未脏（用户可能在读盘窗口内刚敲入源码）——
    // 草稿赋值前再判一次，保证「本地脏时不覆盖」
    const keepSourceDraft = (): boolean => preserve && mode.value === 'source' && sourceDirty.value
    if (parsed.ok) {
      graphDoc.value = parsed.doc
      if (!keepSourceDraft()) {
        sourceBaseline.value = serializeCharacterGraph(parsed.doc)
        sourceDraft.value = sourceBaseline.value
        sourceErrors.value = []
      }
      if (!preserve && parsed.doc.view) {
        // 存量 .rel 的取景可能落在画布下限以下：载入即钳到当前缩放范围（下限含「适应画布」档，
        // 否则「适应」存下的全图视图在下次打开时会被抬回 60%，又变成只看见画布中间一小块）
        defaultViewport.value = {
          x: parsed.doc.view.x,
          y: parsed.doc.view.y,
          zoom: clampZoom(parsed.doc.view.zoom, flowZoomMin, zoomLimits.max),
        }
      }
    } else {
      graphDoc.value = createCharacterGraphDocument()
      if (!keepSourceDraft()) {
        sourceBaseline.value = graphRead.content
        sourceDraft.value = graphRead.content
        sourceErrors.value = parsed.errors
      }
      if (!preserve) mode.value = 'source'
    }
    const result = await window.inkmind.editor.readCharacterGraph({ graphPath: props.path })
    if (stale()) return
    nodes.value = result.nodes
    edgesRaw.value = result.edges
    broken.value = result.broken
    unresolved.value = result.unresolved
    duplicateIds.value = result.duplicateIds
    edgeIdConflicts.value = result.edgeIdConflicts
    excluded.value = result.excluded
    truncated.value = result.truncated
    if (selectedPath.value && !nodes.value.some(node => node.path === selectedPath.value)) {
      selectedPath.value = null
      panelCard.value = null
      panelOwnerPath.value = null
      focusedRelationId.value = null
    } else if (selectedPath.value && !isPanelPending(selectedPath.value)) {
      syncPanelDraft()
    }
    if (!cursorReady.value) {
      chapterCursor.value = maxChapter.value
      cursorReady.value = true
    }
    if (!preserve && defaultViewport.value === undefined) {
      pendingInitialFit = true
      if (nodesInitialized.value) {
        pendingInitialFit = false
        fitCanvas(false)
      }
    }
    // 节点对象已换：等 Vue Flow 完成下一帧测量后抓矩形，标签避让按新布局重算
    scheduleNodeRectCapture()
  } catch (cause) {
    if (!stale()) readError.value = describeThrown(cause)
  } finally {
    if (!preserve) loading.value = false
  }
}

// ── 写盘（单文件 CAS；返回是否成功）──
/** 逐卡落盘串行队列：同一张卡的并发写入（面板防抖 flush + 卸载补落盘 + 布局/登记/连线批量写）
 *  排队执行。两条硬理由：①后写若在「前写已落盘、版本戳尚未重读刷新」的窗口内发起，CAS 必判
 *  STALE 并丢弃改动（实测：面板连续两次编辑的第二笔被静默丢弃）；②并发写同一文件落盘顺序无保障。
 *  串行后每笔写入都基于上一笔刷新后的版本戳。 */
const cardWriteQueues = new Map<string, Promise<boolean>>()
/** 在途卡片写入计数：投影重读须避开写入窗口（读到的半截磁盘会把节点对象与版本戳整体换回旧值，
 *  在编面板改动与后续写入的 CAS 基线一起被推翻——实测表现为「编辑即保存」偶发丢改动） */
let writesInFlight = 0
async function writeCard(node: CharacterGraphCardNode): Promise<boolean> {
  // 计数在排队前同步自增（覆盖微任务窗口）：重读守卫据此推迟投影重读
  projectionRevision += 1
  writesInFlight += 1
  try {
    const previous = cardWriteQueues.get(node.path) ?? Promise.resolve(true)
    const run = previous.then(() => doWriteCard(node), () => doWriteCard(node))
    const tracked = run.catch(() => false)
    cardWriteQueues.set(node.path, tracked)
    const ok = await run
    if (cardWriteQueues.get(node.path) === tracked) cardWriteQueues.delete(node.path)
    return ok
  } finally {
    writesInFlight -= 1
  }
}
async function doWriteCard(node: CharacterGraphCardNode): Promise<boolean> {
  saving.value = true
  error.value = ''
  try {
    const content = composeCharacterCardFile(node.card, node.body)
    await window.inkmind.editor.applyOutline({ filePath: node.path, content, mtimeMs: node.mtimeMs, hash: node.hash })
    const refreshed = await window.inkmind.editor.readOutline({ filePath: node.path })
    node.mtimeMs = refreshed.mtimeMs
    node.hash = refreshed.hash
    // 本地写入后主动收敛投影：写盘期间到达的广播可能被「未保存草稿」守卫跳过，
    // 只更新单卡不足以刷新边池（关系/坐标需重读聚合）
    scheduleReload()
    return true
  } catch (cause) {
    if (isStaleError(cause)) {
      discreteMessage.warning(C().uiMessages.outlineStaleConflict)
      error.value = C().uiMessages.outlineStaleConflict
    } else {
      error.value = `写入失败：${describeThrown(cause)}`
    }
    return false
  } finally {
    saving.value = false
  }
}

async function registerCard(node: CharacterGraphCardNode): Promise<boolean> {
  const card = defaultCharacterCard(stemOfCardPath(node.path))
  const originalCard = node.card
  const originalRegistered = node.registered
  node.card = card
  node.registered = true
  const ok = await writeCard(node)
  if (ok) {
    node.registered = true
  } else {
    node.card = originalCard
    node.registered = originalRegistered
  }
  return ok
}

async function registerAllCards(): Promise<void> {
  const targets = nodes.value.filter(node => !node.registered)
  let done = 0
  const failed: string[] = []
  for (const node of targets) {
    if (await registerCard(node)) done += 1
    else failed.push(node.path)
  }
  if (failed.length === 0) discreteMessage.info(`已登记 ${done} 张角色卡`)
  else discreteMessage.warning(`已登记 ${done} 张；失败：${failed.join('、')}`)
}

/** .rel 写入串行队列（源码面保存 / 取景保存共用）：与逐卡队列同理由——
 *  取景防抖保存与源码面保存并发时，后写会撞上「前写已落盘、版本戳未刷新」的 CAS 窗口 */
let graphWriteQueue: Promise<unknown> = Promise.resolve()
function enqueueGraphWrite<T>(task: () => Promise<T>): Promise<T> {
  const run = graphWriteQueue.then(task, task)
  graphWriteQueue = run.catch(() => undefined)
  return run
}

async function persistGraphContent(content: string): Promise<boolean> {
  if (!graphStamp.value) return false
  return enqueueGraphWrite(() => doPersistGraphContent(content))
}
async function doPersistGraphContent(content: string): Promise<boolean> {
  if (!graphStamp.value) return false
  saving.value = true
  error.value = ''
  try {
    await window.inkmind.editor.applyOutline({ filePath: props.path, content, mtimeMs: graphStamp.value.mtimeMs, hash: graphStamp.value.hash })
    const refreshed = await window.inkmind.editor.readOutline({ filePath: props.path })
    graphStamp.value = { mtimeMs: refreshed.mtimeMs, hash: refreshed.hash }
    return true
  } catch (cause) {
    if (isStaleError(cause)) {
      discreteMessage.warning(C().uiMessages.outlineStaleConflict)
      error.value = C().uiMessages.outlineStaleConflict
    } else {
      error.value = `写入失败：${describeThrown(cause)}`
    }
    return false
  } finally {
    saving.value = false
  }
}

// ── 画布交互 ──
function onNodeClick(payload: { node: { id: string } }): void {
  // 当前面板草稿校验未通过且要切到别的节点：保留当前输入等待修正，不静默丢弃
  if (panelOwnerPath.value && selectedPath.value !== payload.node.id && panelError.value) return
  void flushPanel()
  selectedPath.value = payload.node.id
  panelError.value = ''
  focusedRelationId.value = null
  menu.value = null
  syncPanelDraft()
}
function onPaneClick(): void {
  void flushPanel()
  selectedPath.value = null
  panelCard.value = null
  panelOwnerPath.value = null
  panelSaveLabel.value = ''
  panelError.value = ''
  focusedRelationId.value = null
  menu.value = null
  layoutOpen.value = false
}
/** 从「查看单条连线」回到完整角色卡 */
function clearRelationFocus(): void {
  focusedRelationId.value = null
  void nextTick(() => panelRef.value?.querySelector('.cgraph-relations')?.scrollIntoView({ block: 'nearest' }))
}
function onEdgeClick(payload: { edge: Edge }): void {
  const data = payload.edge.data as { relationId?: string; sourcePath?: string } | undefined
  if (!data?.relationId || !data.sourcePath) return
  if (panelOwnerPath.value && selectedPath.value !== data.sourcePath && panelError.value) return
  void flushPanel()
  selectedPath.value = data.sourcePath
  panelError.value = ''
  focusedRelationId.value = data.relationId
  menu.value = null
  syncPanelDraft()
  void nextTick(() => {
    const element = panelRef.value?.querySelector(`.cgraph-relation[data-relation-id="${data.relationId}"]`)
    element?.scrollIntoView({ block: 'nearest' })
  })
}
function onNodeDragStart(): void {
  dragging.value = true
}
function onNodeDragStop(payload: { node: { id: string; position: { x: number; y: number } } }): void {
  dragging.value = false
  const node = nodes.value.find(item => item.path === payload.node.id)
  if (!node) return
  setCharacterCardLayout(node.card, { x: payload.node.position.x, y: payload.node.position.y })
  // 落点已变更：重抓节点矩形，标签按新位置避让（拖拽途中不逐帧重算）
  scheduleNodeRectCapture()
  // 未登记卡没有元数据块：拖动只改本次会话的位置，绝不因排版动作给文件补 front matter
  // （登记是显式动作，与自动布局 runLayout 的跳过口径一致）
  if (!node.registered) return
  void writeCard(node)
}
function onConnect(connection: { source: string; target: string }): void {
  const source = nodes.value.find(node => node.path === connection.source)
  const target = nodes.value.find(node => node.path === connection.target)
  if (!source || !target || source.card.id === target.card.id) {
    discreteMessage.warning('不支持自指关系或未知端点')
    return
  }
  connectDraft.value = { sourcePath: source.path, targetPath: target.path }
  connectType.value = relationTypeNames()[0] ?? ''
  connectSince.value = ''
  connectNote.value = ''
}
async function confirmConnect(): Promise<void> {
  const draft = connectDraft.value
  if (!draft) return
  const source = nodes.value.find(node => node.path === draft.sourcePath)
  const target = nodes.value.find(node => node.path === draft.targetPath)
  if (!source || !target) {
    connectDraft.value = null
    return
  }
  const type = connectType.value.trim()
  if (type === '') {
    discreteMessage.warning('关系类型不能为空')
    return
  }
  if (source.card.relations.some(relation => relation.to === target.card.id && relation.stages.some(stage => stage.type === type))) {
    discreteMessage.warning('该关系已存在')
    return
  }
  const sinceAnchor = normalizeAnchor(connectSince.value.trim() === '' ? null : connectSince.value.trim())
  if (sinceAnchor === undefined) {
    discreteMessage.warning('起始章号无效：需要 1 起的整数或留空')
    return
  }
  const edgeId = createRelationId()
  const stage: RelationStage = { since: sinceAnchor, until: null, type, note: connectNote.value.trim() }
  const sourceRelations = snapshotRelations(source.card.relations)
  const targetRelations = snapshotRelations(target.card.relations)
  upsertCharacterRelation(source.card, { id: edgeId, to: target.card.id, stages: [stage] })
  const symmetric = isSymmetricRelationType(type)
  if (symmetric) {
    upsertCharacterRelation(target.card, { id: edgeId, to: source.card.id, stages: [{ ...stage }] })
  }
  connectDraft.value = null
  const sourceOk = await writeCard(source)
  const targetOk = symmetric ? await writeCard(target) : true
  if (!sourceOk || !targetOk) {
    // 落盘失败回滚内存关系，避免界面显示已连接而磁盘未写入、后续其它写入把失败变更顺带落盘
    source.card.relations = sourceRelations
    if (symmetric) target.card.relations = targetRelations
    discreteMessage.warning('关系写入失败，已撤销本次连接，请核对两张卡后重试')
  } else if (panelCard.value && selectedNode.value) syncPanelDraft()
}

/**
 * 删除一条关系：同 id 的记录可能对称双写在多张卡上，逐卡删除并写回。
 * 两端各写一条、但 id 不同的对称副本（AI 生成的角色卡常见）也一并移除——按「另一张卡 +
 * 分期签名」匹配；表内明确有向的类型不参与这种连带删除（师徒两端是两条独立单向关系）。
 */
async function deleteRelation(relationId: string, sourcePath = ''): Promise<void> {
  const record = edgesRaw.value.find(edge => edge.id === relationId && (sourcePath === '' || edge.sourcePath === sourcePath)) ??
    edgesRaw.value.find(edge => edge.id === relationId)
  const pair = record ? new Set([record.from, record.to]) : null
  const carriers = nodes.value.filter(node =>
    node.card.relations.some(relation => relation.id === relationId) || (pair?.has(node.card.id) ?? false))
  if (carriers.length === 0) return
  const names = carriers.map(node => node.card.name).join('、')
  const signatureOf = (stages: readonly RelationStage[]): string =>
    stages.map(stage => `${stage.since ?? ''}~${stage.until ?? ''}~${stage.type}`).sort().join('|')
  const targetSignature = record ? signatureOf(record.stages) : ''
  const registeredTypes = new Set(relationTypeNames())
  const symmetricLike = (stages: readonly RelationStage[]): boolean =>
    stages.some(stage => isSymmetricRelationType(stage.type) || !registeredTypes.has(stage.type))
  // 类型取自记录本身（去重）：用户视角看关系类型比看内部 id 有意义
  const types = [...new Set((record?.stages ?? []).map(stage => stage.type).filter(type => type !== ''))].join('、')
  // 应用内确认框（useConfirmDialog → naive dialog）：window.confirm 走 Chromium 原生弹窗，
  // 与应用主题/排版完全脱节（Electron 下为系统样式白框），全仓统一不用原生确认框
  const ok = await confirm({
    title: '删除关系',
    content: `确定删除「${names}」之间的这条关系吗${types === '' ? '' : `（类型：${types}）`}？相关角色卡会同步移除，可在版本历史里回滚。`,
    positiveText: '删除',
    negativeText: '取消',
  })
  if (!ok) return
  let failed = 0
  for (const node of carriers) {
    const next = node.card.relations.filter(relation => {
      if (relation.id === relationId) return false
      if (!record || !pair) return true
      const counterpart = node.card.id === record.from ? record.to : record.from
      if (relation.to !== counterpart) return true
      if (!symmetricLike(relation.stages)) return true
      return signatureOf(relation.stages) !== targetSignature
    })
    if (next.length === node.card.relations.length) continue
    const before = snapshotRelations(node.card.relations)
    node.card.relations = next
    if (!(await writeCard(node))) {
      // 写盘失败恢复该卡内存关系，避免磁盘与界面分叉并被后续写入顺带覆盖
      node.card.relations = before
      failed += 1
    }
  }
  if (failed > 0) discreteMessage.warning(`有 ${failed} 张卡写入失败，已撤销这些卡的删除，请核对后重试`)
  if (selectedNode.value) syncPanelDraft()
  focusedRelationId.value = null
}

function onViewportChangeEnd(viewport: { x: number; y: number; zoom: number }): void {
  if (mode.value !== 'map') return
  pendingView = viewport
  window.clearTimeout(viewTimer)
  viewTimer = window.setTimeout(() => {
    viewTimer = undefined
    const next = pendingView
    pendingView = null
    void saveViewNow(next)
  }, saveDebounceMs)
}
async function saveViewNow(viewport: { x: number; y: number; zoom: number } | null): Promise<boolean> {
  if (viewTimer !== undefined) {
    window.clearTimeout(viewTimer)
    viewTimer = undefined
  }
  const target = viewport ?? pendingView
  pendingView = null
  if (!graphStamp.value) return false
  viewSavesInFlight += 1
  try {
    return await enqueueGraphWrite(() => doSaveViewNow(target))
  } finally {
    viewSavesInFlight -= 1
  }
}
async function doSaveViewNow(viewport: { x: number; y: number; zoom: number } | null): Promise<boolean> {
  const current = viewport ?? { x: flow.viewport?.value?.x ?? 0, y: flow.viewport?.value?.y ?? 0, zoom: flow.viewport?.value?.zoom ?? 1 }
  // 陈旧即重载刷新版本戳后重试一次：取景是幂等写入，宁重写不可丢。
  // 丢一次 = 用户下次打开画布回到旧取景（在途卡片写入/热刷新刚落盘时首笔 CAS 会判陈旧）。
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (!graphStamp.value) return false
    const doc: CharacterGraphDocument = { ...graphDoc.value }
    setCharacterGraphView(doc, current)
    try {
      await window.inkmind.editor.applyOutline({ filePath: props.path, content: serializeCharacterGraph(doc), mtimeMs: graphStamp.value.mtimeMs, hash: graphStamp.value.hash })
      // 落盘成功才收编到内存文档（失败时内存不留未落盘的取景）
      graphDoc.value = doc
      const refreshed = await window.inkmind.editor.readOutline({ filePath: props.path })
      graphStamp.value = { mtimeMs: refreshed.mtimeMs, hash: refreshed.hash }
      return true
    } catch (cause) {
      if (!isStaleError(cause)) {
        console.warn('[cgraph] 取景保存失败:', describeThrown(cause))
        return false
      }
      // 重载刷新版本戳；仅第一笔失败时重试（第二笔再陈旧说明外部持续写入，留给下一次取景变更）
      await load(true)
    }
  }
  return false
}

function zoomByStep(factor: number): void {
  const current = flow.viewport?.value?.zoom ?? 1
  // 已在下限以下（历史取景）时允许停留，只禁止继续缩小
  const floor = current <= zoomLimits.min ? current : zoomLimits.min
  const next = Math.min(Math.max(current * factor, floor), zoomLimits.max)
  void flow.zoomTo(next, { duration: 120 })
}
function resetZoom(): void {
  void flow.zoomTo(1, { duration: 120 })
}
function fitCanvas(animate = true): void {
  // minZoom 取画布下限（低于手动可读下限）：先保证「全部节点真的在视口里」，用户再滚轮放大看细节。
  // 只传 flow 的 min-zoom 不够——大图在 60% 内放不下时会被钳在 60% 并居中到空处（环形布局的圆心）。
  void flow.fitView({ padding: fitPadding, duration: animate ? 200 : 0, minZoom: flowZoomMin })
}

/**
 * 画布滚轮口径（与思维导图、时间轴同源）：
 * - Ctrl（macOS 为 Cmd）+ 滚轮 = 缩放，锚点在光标处（光标下的卡片不跑）；
 * - 单独滚轮 = 上下平移，绝不缩放。
 * Vue Flow 自带的滚轮缩放/平移整体关掉（zoom-on-scroll / pan-on-scroll / zoom-on-pinch）：
 * 它把 Ctrl+滚轮当捏合手势（灵敏度是普通滚轮的十倍），且单独滚轮直接缩放，与本口径相冲。
 */
function onCanvasWheel(event: WheelEvent): void {
  // 详情面板是画布容器的子节点（浮在画布上）：捕获阶段的 stopPropagation 会截断事件向
  // 面板内滚动容器的传播，导致「面板一滚，画布就动、面板滚不动」。面板区域交还原生滚动。
  const target = event.target
  if (target instanceof Element && target.closest('.cgraph-panel')) return
  const viewport = flow.viewport?.value
  if (!viewport) return
  const delta = wheelDeltaPx(event.deltaY, event.deltaMode, {
    lineHeightPx: C().ui.graphWheelLineHeightPx,
    viewportHeightPx: canvasWrapRef.value?.clientHeight,
  })
  event.preventDefault()
  event.stopPropagation()
  if (event.ctrlKey || event.metaKey) {
    const factor = wheelZoomFactor(delta, C().ui.graphZoomWheelSensitivity)
    // 已在下限以下时下限取当前值：缩小手势原地不动，不能被 k 拉回下限变成「缩小变放大」
    const floor = viewport.zoom <= zoomLimits.min ? viewport.zoom : zoomLimits.min
    const nextZoom = clampZoom(viewport.zoom * factor, floor, zoomLimits.max)
    if (nextZoom === viewport.zoom) return
    // 锚点必须取「画布容器」坐标系：.vue-flow__viewport 本身带 translate/scale 变换，
    // 用它的 rect 会在缩放中途漂移（光标下的卡片跑掉）。viewport.x/y 正是相对容器的平移量
    const rect = canvasWrapRef.value?.getBoundingClientRect()
    const px = rect ? event.clientX - rect.left : 0
    const py = rect ? event.clientY - rect.top : 0
    // 屏幕坐标固定光标下的卡片：视口平移量按缩放比回推
    const ratio = nextZoom / viewport.zoom
    void flow.setViewport({
      x: px - (px - viewport.x) * ratio,
      y: py - (py - viewport.y) * ratio,
      zoom: nextZoom,
    })
    return
  }
  void flow.setViewport({ x: viewport.x, y: viewport.y - delta, zoom: viewport.zoom })
}

/**
 * 画布键盘操作（与 .mind/.tl 画布同口径的编辑器内快捷键）：
 * Shift+F 适应画布；0 复位到 100%。Esc（清搜索词 → 关详情）走仲裁栈层，
 * 输入类目标与已处理的按键（菜单自己的 Esc）由栈层与分发器统一让位。
 * Ctrl+S 不在此接管：宿主 EditorLayout 的 document 级分发已统一把保存路由到
 * 本画布的 saveActive（visualEditor 引用），此处再拦会同一次按键落盘两遍。
 */
function handleGraphKeydown(event: KeyboardEvent): void {
  if (event.defaultPrevented) return
  const target = event.target as HTMLElement | null
  if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
  if (event.key === 'F' && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
    fitCanvas()
    event.preventDefault()
    return
  }
  if (event.key === '0' && !event.ctrlKey && !event.metaKey && !event.altKey) {
    resetZoom()
    event.preventDefault()
  }
}
function stepCursor(delta: number): void {
  chapterCursor.value = Math.min(maxChapter.value, Math.max(1, chapterCursor.value + delta))
}
// 游标钳制：输入框允许自由键入，非整数/越界（0、负数、超过最大已用章号）一律收敛到有效区间——
// 越界游标不会命中任何分期段，边会整片落入「未定位」的误导态（min/max 属性只是提示，不拦键入）
watch(chapterCursor, value => {
  const numeric = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : 1
  const clamped = Math.min(maxChapter.value, Math.max(1, numeric))
  if (clamped !== value) chapterCursor.value = clamped
})
// 切换图文件时 maxChapter 可能变小（例如从 61 章的关系图切到只从第 1 章生效的空图）：
// 只监听游标本身会让旧游标 5 留在 1..1 的范围外，按钮看起来可用、点一下才被钳回。
watch(maxChapter, value => {
  if (chapterCursor.value > value) chapterCursor.value = value
})
function focusFirstMatch(): void {
  const needle = query.value.trim().toLowerCase()
  if (needle === '') return
  const first = nodes.value.find(node => matchedPaths.value.has(node.path))
  if (!first) {
    discreteMessage.info('没有匹配的角色')
    return
  }
  void flow.fitView({ nodes: [first.path], maxZoom: 1.4, padding: 0.4, duration: 200 })
}
/** 搜索框 Enter/Esc 在 IME 合成期让位（Enter 上屏候选、Esc 取消候选） */
function onSearchEnter(event: KeyboardEvent): void {
  if (isImeComposing(event)) return
  event.preventDefault()
  focusFirstMatch()
}
function onSearchEscape(event: KeyboardEvent): void {
  if (isImeComposing(event)) return
  event.preventDefault()
  query.value = ''
}

// ── 自动布局 ──
async function runLayout(kind: LayoutKind): Promise<void> {
  layoutOpen.value = false
  menu.value = null
  if (nodes.value.length === 0) return
  const pathOf = cardPathById.value
  const input: GraphLayoutNode[] = nodes.value.map(node => ({ id: node.path, x: node.card.layout?.x, y: node.card.layout?.y }))
  const edges = edgesRaw.value
    .map(edge => ({ from: pathOf.get(edge.from) ?? '', to: pathOf.get(edge.to) ?? '' }))
    .filter(edge => edge.from !== '' && edge.to !== '')
  // 先按邻接排序（有关系的节点相邻），再做几何铺排：交叉数显著低于「按目录序铺排」
  const ordered = orderByAdjacency(input, edges)
  const positions = kind === 'ring' ? ringLayout(ordered) : kind === 'grid' ? gridLayout(ordered) : forceLayout(ordered, edges)
  let saved = 0
  let skipped = 0
  const failed: string[] = []
  for (const node of nodes.value) {
    const point = positions.get(node.path)
    if (!point) continue
    setCharacterCardLayout(node.card, point)
    if (!node.registered) {
      skipped += 1
      continue
    }
    if (await writeCard(node)) saved += 1
    else failed.push(node.path)
  }
  const parts = [`已布局 ${nodes.value.length} 张：保存 ${saved} 张`]
  if (skipped > 0) parts.push(`未登记 ${skipped} 张仅本次生效`)
  if (failed.length > 0) parts.push(`失败 ${failed.length} 张`)
  if (failed.length > 0) discreteMessage.warning(parts.join('；'))
  else discreteMessage.info(parts.join('；'))
  scheduleNodeRectCapture()
  void nextTick(() => fitCanvas())
}

// ── 实例级右键菜单 ──
function toCanvasPoint(event: MouseEvent | TouchEvent): { x: number; y: number } {
  // 用本实例的容器引用：document 全局查询在多标签/多实例并存时会命中别人的画布
  const rect = canvasWrapRef.value?.getBoundingClientRect()
  let clientX = 0
  let clientY = 0
  if ('clientX' in event) {
    clientX = event.clientX
    clientY = event.clientY
  } else {
    const touch = event.changedTouches[0]
    clientX = touch?.clientX ?? 0
    clientY = touch?.clientY ?? 0
  }
  return { x: clientX - (rect?.left ?? 0), y: clientY - (rect?.top ?? 0) }
}
function onNodeContextMenu(payload: NodeMouseEvent): void {
  payload.event.preventDefault()
  if (payload.node.id !== selectedPath.value) onNodeClick({ node: payload.node })
  menu.value = { kind: 'node', path: payload.node.id, ...toCanvasPoint(payload.event) }
}
function onEdgeContextMenu(payload: EdgeMouseEvent): void {
  payload.event.preventDefault()
  const data = payload.edge.data as { relationId?: string; sourcePath?: string } | undefined
  if (!data?.relationId || !data.sourcePath) return
  onEdgeClick({ edge: payload.edge })
  menu.value = { kind: 'edge', relationId: data.relationId, sourcePath: data.sourcePath, ...toCanvasPoint(payload.event) }
}
function onPaneContextMenu(event: MouseEvent): void {
  event.preventDefault()
  menu.value = { kind: 'pane', ...toCanvasPoint(event) }
}
interface MenuEntry { id: string; label: string; danger?: boolean; disabled?: boolean; action: () => void }
const menuEntries = computed<MenuEntry[]>(() => {
  const current = menu.value
  if (!current) return []
  if (current.kind === 'node') {
    const node = nodes.value.find(item => item.path === current.path)
    if (!node) return []
    return [
      { id: 'open', label: '打开源文件', action: () => openSource(node) },
      { id: 'center', label: '居中显示', action: () => { void flow.fitView({ nodes: [node.path], maxZoom: 1.4, padding: 0.4, duration: 200 }) } },
      { id: 'register', label: '登记此卡', disabled: node.registered, action: () => { void registerCard(node) } },
      { id: 'exclude', label: '从此图排除', action: () => { void excludeCard(node) } },
      { id: 'ask-ai', label: '对 AI 下指令', action: () => askAiForNode(node) },
    ]
  }
  if (current.kind === 'edge') {
    return [
      { id: 'delete-edge', label: '删除这条关系', danger: true, action: () => { void deleteRelation(current.relationId, current.sourcePath) } },
    ]
  }
  return [
    { id: 'fit', label: '适应画布', action: () => fitCanvas() },
    { id: 'layout-ring', label: '环形布局', action: () => { void runLayout('ring') } },
    { id: 'layout-grid', label: '网格布局', action: () => { void runLayout('grid') } },
    { id: 'layout-force', label: '力导向布局', action: () => { void runLayout('force') } },
  ]
})
/** 菜单钳制在画布容器内（容器 overflow:hidden，靠边时不做钳制会让末项被裁掉） */
const menuStyle = computed(() => {
  const current = menu.value
  if (!current) return {}
  const wrap = canvasWrapRef.value
  const position = clampMenuPosition(current.x, current.y, menuEntries.value.length, {
    width: wrap?.clientWidth ?? window.innerWidth,
    height: wrap?.clientHeight ?? window.innerHeight,
  })
  return { left: `${position.x}px`, top: `${position.y}px` }
})
function runMenu(entry: MenuEntry): void {
  menu.value = null
  entry.action()
}
function onDocumentPointerDown(event: PointerEvent): void {
  if (!menu.value && !layoutOpen.value && !excludeOpen.value) return
  const target = event.target as Element | null
  if (target?.closest('.cgraph-menu') || target?.closest('.cgraph-layout-panel') || target?.closest('.cgraph-layout-trigger')
    || target?.closest('.cgraph-exclude-panel') || target?.closest('.cgraph-exclude-trigger')) return
  menu.value = null
  layoutOpen.value = false
  excludeOpen.value = false
}

// ── 面板草稿（编辑即保存：先校验落模型，再防抖 CAS 写回）──
function toStageDraft(stage: RelationStage): StageDraft {
  return {
    since: stage.since === null ? '' : String(stage.since),
    until: stage.until === null ? '' : String(stage.until),
    type: stage.type,
    note: stage.note,
  }
}
function syncPanelDraft(): void {
  const node = selectedNode.value
  if (!node) {
    panelCard.value = null
    panelOwnerPath.value = null
    return
  }
  panelCard.value = {
    name: node.card.name,
    gender: node.card.gender,
    role: node.card.role,
    faction: node.card.faction,
    aliases: node.card.aliases.join('，'),
    tags: node.card.tags.join('，'),
    relations: node.card.relations.map(relation => ({
      id: relation.id,
      to: relation.to,
      stages: relation.stages.map(toStageDraft),
    })),
  }
  panelOwnerPath.value = node.path
  panelError.value = ''
  panelSaveLabel.value = isPanelPending(node.path) ? '未保存' : ''
}
/** 校验并应用草稿到模型；失败只报第一个错误且不改模型 */
function applyPanelDraft(): boolean {
  const node = selectedNode.value
  const draft = panelCard.value
  if (!node || !draft) return true
  const errors: string[] = []
  const relations: CharacterRelation[] = []
  for (const relation of draft.relations) {
    const stages: RelationStage[] = []
    for (const stage of relation.stages) {
      const type = stage.type.trim()
      if (type === '') {
        errors.push('关系类型不能为空')
        continue
      }
      const since = parseAnchorText(stage.since)
      if (since === undefined) {
        errors.push(`「${type}」起始章号无效：需要 1 起的整数或留空`)
        continue
      }
      const until = parseAnchorText(stage.until)
      if (until === undefined) {
        errors.push(`「${type}」结束章号无效：需要 1 起的整数或留空`)
        continue
      }
      if (since !== null && until !== null && until < since) {
        errors.push(`「${type}」结束章号不能小于起始章号`)
        continue
      }
      stages.push({ since, until, type, note: stage.note.trim() })
    }
    relations.push({ id: relation.id, to: relation.to, stages })
  }
  if (draft.name.trim() === '') errors.push('名称不能为空')
  if (errors.length > 0) {
    panelError.value = errors[0]
    return false
  }
  panelError.value = ''
  renameCharacterCard(node.card, draft.name)
  updateCharacterCardProfile(node.card, {
    aliases: splitList(draft.aliases),
    gender: draft.gender,
    role: draft.role.trim(),
    faction: draft.faction.trim(),
    tags: splitList(draft.tags),
  })
  node.card.relations = relations
  return true
}
function snapshotRelations(relations: readonly CharacterRelation[]): CharacterRelation[] {
  return relations.map(relation => ({
    ...relation,
    stages: relation.stages.map(stage => ({ ...stage })),
  }))
}
function onPanelInput(): void {
  if (!applyPanelDraft()) return
  const owner = panelOwnerPath.value
  if (!owner) return
  setPanelPending(owner, true)
  panelSaveLabel.value = '未保存'
  window.clearTimeout(panelTimer)
  panelTimer = window.setTimeout(() => { void flushPanel() }, saveDebounceMs)
}
/** 立即写回所有待保存面板（切换选中/关闭画布前调用；卡片模型此前已由 applyPanelDraft 更新） */
async function flushPanel(): Promise<boolean> {
  window.clearTimeout(panelTimer)
  if (panelFlushInFlight) await panelFlushInFlight.catch(() => false)
  if (panelPendingPaths.value.size === 0) return true
  panelFlushInFlight = (async () => {
    let allOk = true
    while (panelPendingPaths.value.size > 0) {
      const ownerPath = [...panelPendingPaths.value][0]!
      const owner = nodes.value.find(node => node.path === ownerPath)
      if (!owner) {
        setPanelPending(ownerPath, false)
        continue
      }
      // 取走脏标记后再写盘：await 期间的新输入会重新置脏，本轮成功后 while 继续写最新草稿；
      // 若写完才无条件清脏，会把在途编辑的标记一并抹掉，快速连改后立即切走会丢最后一笔。
      setPanelPending(ownerPath, false)
      if (panelOwnerPath.value === ownerPath) panelSaveLabel.value = '保存中…'
      const ok = await writeCard(owner)
      if (ok) {
        if (panelOwnerPath.value === ownerPath) {
          panelSaveLabel.value = panelPendingPaths.value.has(ownerPath) ? '未保存' : '已保存'
        }
      } else {
        setPanelPending(ownerPath, true)
        allOk = false
        if (panelOwnerPath.value === ownerPath) panelSaveLabel.value = '写入失败'
        break
      }
    }
    return allOk
  })()
  try {
    return await panelFlushInFlight
  } finally {
    panelFlushInFlight = null
  }
}
function closePanel(): void {
  void flushPanel()
  selectedPath.value = null
  panelCard.value = null
  panelOwnerPath.value = null
  panelSaveLabel.value = ''
  panelError.value = ''
  focusedRelationId.value = null
}
function addStage(relation: RelationDraft): void {
  relation.stages.push({
    since: String(chapterCursor.value),
    until: '',
    type: relation.stages[relation.stages.length - 1]?.type ?? relationTypeNames()[0] ?? '',
    note: '',
  })
  onPanelInput()
}
function removeStage(relation: RelationDraft, index: number): void {
  relation.stages.splice(index, 1)
  onPanelInput()
}

// ── AI / 打开源文件 ──
async function openSource(node: CharacterGraphCardNode): Promise<void> {
  // 切走活动标签会导致本组件卸载：先等待在编面板落盘，失败时取消打开保留本地修改
  if (!(await flushPanel())) {
    discreteMessage.warning('角色卡写入失败，已取消打开源文件')
    return
  }
  emit('open-file', node.path)
}
function askAiForNode(node: CharacterGraphCardNode): void {
  emit('ask-ai', `修改角色「${node.card.name}」的设定与关系（文件 ${node.path}）：`)
}
function askAiForUnregistered(): void {
  const targets = nodes.value.filter(node => !node.registered).map(node => node.path)
  emit('ask-ai', `为以下角色文档补齐文件头部的元数据块（front matter：id/name/gender/aliases/role/faction/tags/relations，gender 取 男/女/其他），正文原样保留；关系分期用 since 章号整数：\n${targets.join('\n')}`)
}

// ── 源码面 ──
function validateSource(value: string): void {
  const parsed = parseCharacterGraph(value)
  sourceErrors.value = parsed.ok ? [] : parsed.errors
}
async function switchToSource(): Promise<void> {
  if (mode.value === 'source') return
  if (!(await flushPanel())) {
    discreteMessage.warning('角色卡写入失败，请重试后再切换到源码')
    return
  }
  menu.value = null
  layoutOpen.value = false
  excludeOpen.value = false
  sourceBaseline.value = serializeCharacterGraph(graphDoc.value)
  sourceDraft.value = sourceBaseline.value
  validateSource(sourceDraft.value)
  mode.value = 'source'
}
function onSourceInput(value: string): void {
  validateSource(value)
  window.clearTimeout(sourceTimer)
  sourceTimer = undefined
  if (sourceErrors.value.length === 0 && value !== sourceBaseline.value) {
    sourceTimer = window.setTimeout(() => { sourceTimer = undefined; void saveSource() }, saveDebounceMs)
  }
}
async function saveSource(): Promise<boolean> {
  const parsed = parseCharacterGraph(sourceDraft.value)
  if (!parsed.ok) {
    sourceErrors.value = parsed.errors
    discreteMessage.warning('源码不是合法 JSON，未保存')
    return false
  }
  const previousBaseline = sourceBaseline.value
  const canonical = serializeCharacterGraph(parsed.doc)
  graphDoc.value = parsed.doc
  sourceBaseline.value = canonical
  sourceDraft.value = canonical
  sourceErrors.value = []
  const ok = await persistGraphContent(canonical)
  if (!ok) {
    // 非 STALE 写盘失败（未触发重载，草稿仍是本次 canonical）：恢复旧基线使 sourceDirty 重新为真，
    // 让关闭探针/重试保存不把未落盘源码当成已保存；STALE 已被重载替换为磁盘内容时保持净态。
    if (sourceDraft.value === canonical) sourceBaseline.value = previousBaseline
    return false
  }
  return true
}
/** 手动保存（源码面「保存」与顶部「保存」共用）：落盘结论必须回执，自动防抖保存不打扰 */
async function saveSourceManually(): Promise<void> {
  flashSaveNotice(await saveSource() ? '已保存' : '保存失败')
}
async function applySourceAndReturn(): Promise<void> {
  if (sourceErrors.value.length > 0) {
    discreteMessage.warning('源码不是合法 JSON，无法返回画布')
    return
  }
  if (sourceDirty.value) {
    if (!(await saveSource())) return
  }
  mode.value = 'map'
  // 源码可能改了 exclude：回画布前重读一次投影，排除/恢复立刻生效
  await load(true)
}
function discardSource(): void {
  window.clearTimeout(sourceTimer)
  sourceTimer = undefined
  sourceDraft.value = sourceBaseline.value
  validateSource(sourceDraft.value)
}
function switchToMap(): void {
  if (mode.value === 'map') return
  void applySourceAndReturn()
}
async function saveActive(): Promise<void> {
  if (mode.value === 'source') {
    await saveSourceManually()
    return
  }
  await flushPanel()
  flashSaveNotice(await saveViewNow(null) ? '已保存' : '保存失败')
}

// ── 排除清单（.rel 只记录「哪些文件不参与本图」，角色卡本身原样保留）──
/** 工作空间相对路径 → 图文件目录内的相对路径（排除清单的写入口径） */
function graphRelativePath(path: string): string | null {
  if (graphDir.value === '.') return path
  const prefix = `${graphDir.value}/`
  return path.startsWith(prefix) ? path.slice(prefix.length) : null
}
/** 全量替换排除清单并落盘 .rel：写成功才收编内存文档与源码基线，随后重读投影。
 *  变更函数在写队列临界区内基于最新 graphDoc 求值：连续点「恢复/排除」时后一次不得
 *  用入队前的旧快照覆盖前一次已落盘的清单。 */
async function persistExcludes(mutate: (current: readonly string[]) => readonly string[], notice: string): Promise<void> {
  const applied = await enqueueGraphWrite(async () => {
    const doc: CharacterGraphDocument = { ...graphDoc.value }
    setCharacterGraphExcludes(doc, mutate(doc.exclude))
    const content = serializeCharacterGraph(doc)
    if (!(await doPersistGraphContent(content))) return false
    graphDoc.value = doc
    sourceBaseline.value = content
    if (!sourceDirty.value) sourceDraft.value = content
    return true
  })
  if (!applied) return
  await load(true)
  if (excluded.value.length === 0) excludeOpen.value = false
  discreteMessage.info(notice)
}
/** 节点右键「从此图排除」：只改 .rel 的 exclude，不碰角色卡文件 */
async function excludeCard(node: CharacterGraphCardNode): Promise<void> {
  await flushPanel()
  const relative = graphRelativePath(node.path)
  if (relative === null) {
    discreteMessage.warning('该文件不在关系图所在目录内，无法排除')
    return
  }
  await persistExcludes(current => [...current, relative], `已从图中排除「${node.card.name}」`)
}
async function restoreExcluded(path: string): Promise<void> {
  await persistExcludes(current => current.filter(item => item !== path), `已恢复「${path}」`)
}

// 关窗/切书前的统一落盘探针（宿主 EditorLayout 在 beforeunload / 路由离开时调用）
const unregisterPendingSave = registerPendingSave({
  hasPending: () => sourceDirty.value || panelPendingPaths.value.size > 0 || viewTimer !== undefined || pendingView !== null || viewSavesInFlight > 0,
  flush: async () => {
    let ok = true
    if (mode.value === 'source' && sourceDirty.value) ok = await saveSource()
    if (ok) ok = await flushPanel()
    if (ok && (viewTimer !== undefined || pendingView !== null)) ok = await saveViewNow(null)
    return ok && !sourceDirty.value && panelPendingPaths.value.size === 0 && viewTimer === undefined && pendingView === null && viewSavesInFlight === 0
  },
  path: () => props.path,
})

// ── 生命周期 ──
function scheduleReload(): void {
  window.clearTimeout(reloadTimer)
  if (disposed) return
  reloadTimer = window.setTimeout(() => { void load(true) }, 300)
}
/** Escape（仲裁栈层）：清搜索词，其次关闭角色卡详情；输入类焦点交给输入控件自身（与旧口径一致） */
const unregisterEscapeGraph = registerEscapeLayer(event => {
  const target = (event.target ?? document.activeElement) as HTMLElement | null
  if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return false
  // 一次按键只退一层：连接弹窗 → 实例菜单 → 布局面板 → 搜索词 → 角色详情
  if (connectDraft.value) {
    connectDraft.value = null
    return true
  }
  if (menu.value) {
    menu.value = null
    return true
  }
  if (layoutOpen.value) {
    layoutOpen.value = false
    return true
  }
  if (excludeOpen.value) {
    excludeOpen.value = false
    return true
  }
  if (query.value !== '') {
    query.value = ''
    return true
  }
  if (selectedPath.value !== null) {
    void closePanel()
    return true
  }
  return false
})
onMounted(() => {
  void load()
  window.addEventListener('pointerdown', onDocumentPointerDown)
  window.addEventListener('keydown', handleGraphKeydown)
  unsubscribeFileChange = window.inkmind.agent.onFileChange(payload => {
    const filePath = payload.filePath.replace(/\\/g, '/')
    const inDir = graphDir.value === '.' || filePath === props.path || filePath.startsWith(`${graphDir.value}/`)
    if (!inDir) return
    if (!filePath.endsWith('.md') && filePath !== props.path) return
    // 未保存草稿/拖拽在途时跳过（防覆盖本地编辑）；写盘在途不跳过——
    // 自身写入的广播重读为无害（磁盘即新状态），跳过反而会吞掉真正的外部修改
    if (sourceDirty.value || panelPendingPaths.value.size > 0 || dragging.value) return
    scheduleReload()
  })
  // 目录树变更（改名/移动/删除/新建，来自主进程 fs watcher）：图文件与卡片都在监视范围内时同步重读
  unsubscribeTreeChange = window.inkmind.editor.onTreeChanged(payload => {
    const changed = payload.changedPaths
    if (!Array.isArray(changed) || changed.length === 0) return
    const inScope = changed.some(path => {
      const normalized = path.replace(/\\/g, '/')
      return graphDir.value === '.' || normalized === props.path || normalized.startsWith(`${graphDir.value}/`)
    })
    if (!inScope) return
    if (sourceDirty.value || panelPendingPaths.value.size > 0 || dragging.value) return
    scheduleReload()
  })
})
onBeforeUnmount(() => {
  unregisterPendingSave()
  disposed = true
  // 卸载前补一次在编面板落盘（best-effort 直写）：切标签/切文件导致组件卸载时，防抖窗口内
  // 的改动别无触发点——只清定时器等于把「编辑即保存」降级为「编辑或丢」，与 closePanel/
  // 切源码面/保存按钮的显式 flush 口径不一致。写盘是 IPC 调用，不依赖已卸载的 DOM
  // 源码面同口径：合法 JSON 的在途草稿立即落盘；非法草稿无法写回（保留在原内存中随组件销毁），
  // 与另两种画布一致（Mindmap/Timeline 的 onBeforeUnmount 同样先 flush 再清定时器）。
  if (mode.value === 'source' && sourceDirty.value) void saveSource()
  void flushPanel()
  // 取景防抖窗口内切标签/切文件：卸载前补一次落盘（与面板/源码面同口径，
  // 「取景宁重写不可丢」不能只覆盖定时器已触发的路径）。
  if (viewTimer !== undefined || pendingView !== null) void saveViewNow(null)
  window.clearTimeout(panelTimer)
  window.clearTimeout(viewTimer)
  window.clearTimeout(sourceTimer)
  window.clearTimeout(reloadTimer)
  window.clearTimeout(saveNoticeTimer)
  window.removeEventListener('pointerdown', onDocumentPointerDown)
  window.removeEventListener('keydown', handleGraphKeydown)
  unregisterEscapeGraph()
  unsubscribeFileChange?.()
  unsubscribeFileChange = null
  unsubscribeTreeChange?.()
  unsubscribeTreeChange = null
})

// 宿主 Ctrl+S / 命令面板「保存」的统一入口：按当前模式落盘（源码面非法 JSON 时拒绝并提示）
defineExpose({ saveActive })
</script>

<style scoped>
.cgraph-editor { position: relative; display: flex; min-width: 0; min-height: 0; flex: 1; flex-direction: column; overflow: hidden; background: var(--ink-canvas-sub); }
/* position: relative 供布局面板以「头部底边」为锚点：头部会随窗口宽度换行（1600px 下两行），
   写死 top 会在窄窗口把面板压到第二行控件上 */
.cgraph-header { position: relative; display: flex; flex-wrap: wrap; align-items: center; gap: var(--ink-sp-2); row-gap: var(--ink-sp-1); min-height: 40px; padding: var(--ink-sp-1) var(--ink-sp-3); border-bottom: 1px solid var(--ink-line); background: var(--ink-panel); }
.cgraph-title { font-family: var(--ink-font-mono); font-size: var(--ink-fs-sm); color: var(--ink-text-sub); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cgraph-save-state { font-size: var(--ink-fs-xs); color: var(--ink-success); }
.cgraph-save-state.is-saving { color: var(--ink-accent); }
.cgraph-save-state.is-error { color: var(--ink-error); }
.cgraph-error { font-size: var(--ink-fs-xs); color: var(--ink-error); }
.cgraph-header-spacer { flex: 1 1 auto; }
.cgraph-zoom { display: flex; align-items: center; gap: var(--ink-sp-1); }
.cgraph-zoom-level { min-width: 44px; text-align: center; font-size: var(--ink-fs-xs); color: var(--ink-text-sub); }
.cgraph-cursor { display: flex; align-items: center; gap: var(--ink-sp-1); }
.cgraph-cursor-label { font-size: var(--ink-fs-xs); color: var(--ink-text-sub); }
.cgraph-cursor-input { width: 72px; padding: 2px var(--ink-sp-1); border: 1px solid var(--ink-border); border-radius: var(--ink-radius-sm); background: var(--ink-bg); color: var(--ink-text); font-size: var(--ink-fs-xs); }
.cgraph-search { width: 150px; padding: 2px var(--ink-sp-2); border: 1px solid var(--ink-border); border-radius: var(--ink-radius-sm); background: var(--ink-bg); color: var(--ink-text); font-size: var(--ink-fs-sm); }
.cgraph-search-hint { font-size: var(--ink-fs-xs); color: var(--ink-text-disabled); }
.cgraph-mode-switch { display: flex; border: 1px solid var(--ink-border); border-radius: var(--ink-radius-sm); overflow: hidden; }
.cgraph-mode-switch button { padding: 2px var(--ink-sp-2); border: none; background: var(--ink-bg-sub); color: var(--ink-text-sub); font-size: var(--ink-fs-sm); cursor: pointer; }
.cgraph-mode-switch button.active { background: var(--ink-surface-tint); color: var(--ink-primary); }
.cgraph-chip { padding: 2px var(--ink-sp-2); border: 1px solid var(--ink-border); border-radius: var(--ink-radius-sm); background: var(--ink-bg-sub); color: var(--ink-text-sub); font-size: var(--ink-fs-sm); cursor: pointer; }
.cgraph-chip:hover:not(:disabled) { border-color: var(--ink-primary); color: var(--ink-text); }
.cgraph-chip:disabled { opacity: 0.5; cursor: default; }
.cgraph-chip.primary { border-color: var(--ink-primary); color: var(--ink-primary); }
.cgraph-chip.danger { color: var(--ink-error); }
.cgraph-layout-panel { position: absolute; z-index: 10; top: calc(100% + 4px); right: 12px; display: flex; flex-direction: column; gap: var(--ink-sp-1); width: 220px; padding: var(--ink-sp-3); border: 1px solid var(--ink-border); border-radius: var(--ink-radius-md); background: var(--ink-panel); box-shadow: var(--ink-shadow-md, var(--ink-shadow-sm)); }
.cgraph-layout-title { margin: 0 0 var(--ink-sp-1); font-size: var(--ink-fs-sm); color: var(--ink-text); }
.cgraph-layout-hint { margin: var(--ink-sp-1) 0 0; font-size: var(--ink-fs-xs); color: var(--ink-text-disabled); }
.cgraph-exclude-panel { width: 280px; }
.cgraph-exclude-list { display: flex; max-height: 200px; margin: 0; padding: 0; flex-direction: column; gap: var(--ink-sp-1); overflow-y: auto; list-style: none; }
.cgraph-exclude-item { display: flex; align-items: center; gap: var(--ink-sp-2); }
.cgraph-exclude-path { min-width: 0; flex: 1 1 auto; overflow: hidden; color: var(--ink-text-sub); font-family: var(--ink-font-mono); font-size: var(--ink-fs-xs); text-overflow: ellipsis; white-space: nowrap; }
.cgraph-exclude-item .cgraph-chip { flex: 0 0 auto; }
.cgraph-gender-select { min-width: 96px; }
.cgraph-report { flex-shrink: 0; padding: var(--ink-sp-1) var(--ink-sp-3); border-bottom: 1px solid var(--ink-line); background: var(--ink-surface-warning, var(--ink-bg-sub)); color: var(--ink-warning); font-size: var(--ink-fs-xs); max-height: 30%; overflow-y: auto; }
.cgraph-report ul { margin: var(--ink-sp-1) 0 0; padding-inline-start: var(--ink-sp-4); }
.cgraph-state { padding: var(--ink-sp-6); color: var(--ink-text-sub); font-size: var(--ink-fs-base); }
.cgraph-state-title { margin: 0 0 var(--ink-sp-2); color: var(--ink-error); }
.cgraph-body { display: flex; flex: 1 1 auto; min-height: 0; min-width: 0; }
.cgraph-canvas-wrap { position: relative; flex: 1 1 auto; min-width: 0; min-height: 0; }
/* 低缩放（is-compact）：卡片只留角色名与必要状态徽标。定位/阵营与正文摘要在 8px 上下只会糊成噪点，
   隐藏后节点名与关系结构反而更清楚（放大回细节层自动恢复）；关系类型标签是图的数据，任何缩放都保留。 */
.cgraph-canvas-wrap.is-compact :deep(.cgraph-card-meta),
.cgraph-canvas-wrap.is-compact :deep(.cgraph-card-digest) { display: none; }
.cgraph-flow { width: 100%; height: 100%; }
.cgraph-empty { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: var(--ink-sp-1); color: var(--ink-text-disabled); pointer-events: none; }
.cgraph-empty-sub { font-size: var(--ink-fs-sm); }
.cgraph-panel { position: absolute; top: 0; right: 0; bottom: 0; display: flex; flex-direction: column; width: 360px; max-width: 48%; border-left: 1px solid var(--ink-line); background: var(--ink-panel); }
.cgraph-panel-header { display: flex; align-items: center; gap: var(--ink-sp-2); padding: var(--ink-sp-2) var(--ink-sp-3); border-bottom: 1px solid var(--ink-line); }
.cgraph-panel-title { font-weight: 600; color: var(--ink-text); }
.cgraph-panel-badge { font-size: var(--ink-fs-micro); color: var(--ink-warning); }
.cgraph-panel-save { font-size: var(--ink-fs-micro); color: var(--ink-text-disabled); }
.cgraph-panel-save.is-error { color: var(--ink-error); }
.cgraph-panel-warn { margin: 0; padding: var(--ink-sp-1) var(--ink-sp-3); color: var(--ink-warning); font-size: var(--ink-fs-xs); background: var(--ink-bg-sub); }
.cgraph-panel-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: var(--ink-sp-2) var(--ink-sp-3); display: flex; flex-direction: column; gap: var(--ink-sp-2); }
.cgraph-panel-footer { display: flex; flex-wrap: wrap; gap: var(--ink-sp-1); padding: var(--ink-sp-2) var(--ink-sp-3); border-top: 1px solid var(--ink-line); }
.cgraph-field { display: flex; align-items: center; gap: var(--ink-sp-2); font-size: var(--ink-fs-sm); color: var(--ink-text-sub); }
.cgraph-field > span { flex: 0 0 44px; }
.cgraph-input { flex: 1 1 auto; min-width: 0; padding: 2px var(--ink-sp-1); border: 1px solid var(--ink-border); border-radius: var(--ink-radius-sm); background: var(--ink-bg); color: var(--ink-text); font-size: var(--ink-fs-sm); }
.cgraph-relations { display: flex; flex-direction: column; gap: var(--ink-sp-2); border-top: 1px solid var(--ink-line); padding-top: var(--ink-sp-2); }
.cgraph-panel-text { display: flex; flex-direction: column; gap: var(--ink-sp-1); border-top: 1px solid var(--ink-line); padding-top: var(--ink-sp-2); }
.cgraph-panel-text-body { max-height: 220px; overflow-y: auto; padding: var(--ink-sp-1) var(--ink-sp-2); border: 1px solid var(--ink-border-light); border-radius: var(--ink-radius-sm); background: var(--ink-bg-sub); font-size: var(--ink-fs-sm); color: var(--ink-text-sub); line-height: 1.6; overflow-wrap: anywhere; }
.cgraph-panel-text-body :deep(p) { margin: 0 0 var(--ink-sp-1); }
.cgraph-panel-text-body :deep(h1),
.cgraph-panel-text-body :deep(h2),
.cgraph-panel-text-body :deep(h3),
.cgraph-panel-text-body :deep(h4) { margin: var(--ink-sp-1) 0; font-size: var(--ink-fs-base); color: var(--ink-text); }
.cgraph-panel-text-body :deep(ul),
.cgraph-panel-text-body :deep(ol) { margin: 0 0 var(--ink-sp-1); padding-inline-start: var(--ink-sp-4); }
.cgraph-relations-title { margin: 0; font-weight: 600; color: var(--ink-text); font-size: var(--ink-fs-sm); }
.cgraph-relation { display: flex; flex-direction: column; gap: var(--ink-sp-1); padding: var(--ink-sp-1); border: 1px solid var(--ink-border-light); border-radius: var(--ink-radius-sm); }
.cgraph-relation.is-focused { border-color: var(--ink-accent); box-shadow: 0 0 0 2px var(--ink-accent-soft); }
.cgraph-relation-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--ink-sp-2); margin: 0; }
.cgraph-relation-target { color: var(--ink-text); font-size: var(--ink-fs-sm); }
.cgraph-relation-active { font-size: var(--ink-fs-micro); color: var(--ink-accent); }
.cgraph-stage { display: grid; grid-template-columns: 1fr 1fr; gap: var(--ink-sp-1); padding: var(--ink-sp-1); border: 1px solid var(--ink-border-light); border-radius: var(--ink-radius-xs); }
.cgraph-stage.is-active { border-color: var(--ink-accent-line); background: var(--ink-surface-tint); }
.cgraph-stage-field { display: flex; flex-direction: column; gap: 1px; font-size: var(--ink-fs-micro); color: var(--ink-text-disabled); }
.cgraph-stage-field-wide { grid-column: 1 / -1; }
.cgraph-stage .cgraph-input { width: 100%; }
.cgraph-panel-error { margin: 0; color: var(--ink-error); font-size: var(--ink-fs-xs); }
.cgraph-menu { position: absolute; z-index: 12; display: flex; min-width: 132px; flex-direction: column; padding: var(--ink-sp-1); border: 1px solid var(--ink-border); border-radius: var(--ink-radius-sm); background: var(--ink-panel); box-shadow: var(--ink-shadow-sm); }
.cgraph-menu-item { padding: 3px var(--ink-sp-2); border: none; background: none; color: var(--ink-text); font-size: var(--ink-fs-sm); text-align: start; cursor: pointer; border-radius: var(--ink-radius-xs); }
.cgraph-menu-item:hover:not(:disabled) { background: var(--ink-surface-hover); color: var(--ink-accent); }
.cgraph-menu-item:disabled { color: var(--ink-text-disabled); cursor: default; }
.cgraph-menu-item.danger { color: var(--ink-error); }
.cgraph-modal { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; background: var(--ink-overlay); }
.cgraph-modal-card { display: flex; flex-direction: column; gap: var(--ink-sp-2); width: 320px; padding: var(--ink-sp-3); border: 1px solid var(--ink-border); border-radius: var(--ink-radius-md); background: var(--ink-panel); box-shadow: var(--ink-shadow-md, var(--ink-shadow-sm)); }
.cgraph-modal-title { margin: 0; font-weight: 600; color: var(--ink-text); }
.cgraph-modal-actions { display: flex; justify-content: flex-end; gap: var(--ink-sp-2); }
.cgraph-flow :deep(.vue-flow__edge-text) { font-size: 11px; fill: var(--ink-text-sub); }
/* 避让后的标签牵引线：偏移较大时把标签拉回边中点，细虚线避免与关系线抢注意力 */
.cgraph-flow :deep(.cgraph-label-leader) { stroke: var(--ink-text-disabled); stroke-width: 1; stroke-dasharray: 2 3; opacity: 0.45; pointer-events: none; }
/* Vue Flow 主题包把边标签底色写死为白（theme-default.css / style.css 的 fill:#fff）：
   暗色下呈白块与文字对比失衡，按当前主题面板色覆盖（浅色主题同值，无副作用） */
.cgraph-flow :deep(.vue-flow__edge-textbg) { fill: var(--ink-panel); }
.cgraph-flow :deep(.vue-flow__edge.selected .vue-flow__edge-path) { stroke: var(--ink-accent); stroke-width: 2; }
.cgraph-edge :deep(.vue-flow__edge-path) { stroke: var(--ink-text-sub); stroke-width: 1.4; }
.cgraph-edge.cgraph-type-0 :deep(.vue-flow__edge-path) { stroke: var(--ink-primary); }
.cgraph-edge.cgraph-type-1 :deep(.vue-flow__edge-path) { stroke: var(--ink-success); }
.cgraph-edge.cgraph-type-2 :deep(.vue-flow__edge-path) { stroke: var(--ink-warning); }
.cgraph-edge.cgraph-type-3 :deep(.vue-flow__edge-path) { stroke: var(--ink-error); }
.cgraph-edge.cgraph-type-4 :deep(.vue-flow__edge-path) { stroke: var(--ink-accent); }
.cgraph-edge.is-unpositioned :deep(.vue-flow__edge-path) { stroke-dasharray: 6 4; opacity: 0.7; }
.cgraph-flow :deep(.vue-flow__edge.is-dimmed), .cgraph-flow :deep(.vue-flow__node.is-dimmed) { opacity: 0.2; }
.cgraph-flow :deep(.vue-flow__edge.is-dimmed) { pointer-events: none; }
</style>
