<template>
  <section class="editor-canvas" role="tabpanel" :aria-label="activeTab?.name || '沉浸式编辑器'" :style="canvasFontVars">
    <div v-if="!activeTab" class="canvas-empty-state">
      <span class="empty-mark">写</span>
      <h1>从一个片段开始</h1>
      <p>打开正文、大纲或设定文件，把创作留在画布中央；也可以直接让 AI 助手帮你规划、续写或整理。</p>
      <div class="empty-actions">
        <button type="button" class="empty-primary" @click="emit('askAssistant')">问 AI 助手开始创作</button>
        <button type="button" @click="emit('openExplorer')">打开项目导航</button>
      </div>
    </div>

    <template v-else>
      <FileTabs
        :tabs="tabs"
        :active-id="activeTabId || ''"
        @select="emit('selectTab', $event)"
        @close="emit('closeTab', $event)"
        @close-others="emit('closeOthers', $event)"
        @close-left="emit('closeLeft', $event)"
        @close-right="emit('closeRight', $event)"
        @close-all="emit('closeAll')"
        @reorder="(fromId, toId) => emit('reorder', fromId, toId)"
        @pin="(id) => emit('pin', id)"
        @copy-path="(id) => emit('copyPath', id)"
        @reveal-in-tree="(id) => emit('revealInTree', id)"
      />
      <EditorToolbar
        v-if="!isDiffTab && !structureMode"
        :file-type="activeTab.fileType"
        :path="activeTab.path"
        :disabled="effectiveMode === 'preview' || isLocked"
        :save-disabled="isLocked"
        :disabled-reason="effectiveMode === 'preview' ? '预览模式下只读，切回「编辑」或「分屏」视图后可用' : isLocked ? '文件已锁定，解除锁定后可编辑' : undefined"
        :view-mode="viewMode"
        :effective-view-mode="effectiveMode"
        :active-formats="activeFormats"
        :active-heading="activeHeading"
        :save-state="saveState"
        :script-mode="scriptMode"
        @heading="applyHeading"
        @bold="applyInlineFormat('bold')"
        @italic="applyInlineFormat('italic')"
        @underline="applyInlineFormat('underline')"
        @strikethrough="applyInlineFormat('strikethrough')"
        @inline-code="applyInlineFormat('inlineCode')"
        @block-format="applyBlockFormat"
        @insert-format="applyInsertFormat"
        @insert-table="applyTable"
        @save="emit('save')"
        @update:view-mode="(mode) => { activeSide = mode === 'preview' ? 'preview' : 'edit'; emit('update:viewMode', mode) }"
        @update:script-mode="emit('update:scriptMode', $event)"
      />

      <!-- 剧本源码模式实时结构栏：输入即解析（parseScript 真源），展示统计/结构错误/场景预览，
           一键规范化格式（重排场号、清空块、统一空行）并标出问题行 -->
      <div v-if="isScriptTab && !structureMode && scriptDoc" class="script-source-bar" data-testid="script-source-bar">
        <div class="ssb-row">
          <span class="ssb-title">源码实时解析</span>
          <span class="ssb-chip">{{ scriptDoc.stats.scenes }} 场</span>
          <span class="ssb-chip">{{ scriptDoc.stats.words }} 字</span>
          <span class="ssb-chip">约 {{ formatScriptDuration(scriptDoc.stats.estimatedSeconds) }}</span>
          <span class="ssb-status" :class="scriptIssueStatus.cls" data-testid="script-issue-status">{{ scriptIssueStatus.text }}</span>
          <span class="ssb-spacer" />
          <button type="button" class="ssb-btn" :aria-pressed="showScriptStructure" title="查看实时编译出的场次与块结构" @click="showScriptStructure = !showScriptStructure">
            {{ showScriptStructure ? '收起结构' : '结构预览' }}
          </button>
          <button
            type="button"
            class="ssb-btn"
            :disabled="isLocked || !normalizedScript || normalizedScript === content"
            title="按标准格式重排场号、清理空块、统一空行（不改变场次与台词内容）"
            data-testid="script-normalize-btn"
            @click="applyScriptNormalize"
          >规范化格式</button>
        </div>
        <ul v-if="scriptDoc.issues.length > 0" class="ssb-issues" data-testid="script-issue-list">
          <li v-for="(issue, index) in scriptDoc.issues.slice(0, 6)" :key="`${issue.code}-${issue.line}-${index}`">
            <button type="button" class="ssb-issue" :class="`is-${issue.severity}`" :title="issue.message" @click="scrollToLine(issue.line)">
              <span class="ssb-issue-line">L{{ issue.line }}</span>{{ issue.message }}
            </button>
          </li>
          <li v-if="scriptDoc.issues.length > 6" class="ssb-issue-more">还有 {{ scriptDoc.issues.length - 6 }} 条</li>
        </ul>
        <div v-if="showScriptStructure" class="ssb-structure" data-testid="script-structure-preview">
          <div v-if="scriptDoc.scenes.length === 0" class="ssb-empty">尚未解析出场次：至少写一场「场1 内景 地点 时间」</div>
          <section v-for="scene in scriptDoc.scenes" :key="`${scene.number}-${scene.startLine}`" class="ssb-scene">
            <button type="button" class="ssb-scene-head" :title="scene.heading.raw" @click="scrollToLine(scene.startLine)">
              <span class="ssb-scene-no">场{{ scene.number }}</span>
              <span class="ssb-scene-heading">{{ [scene.heading.modifier, scene.heading.interior, scene.heading.location, scene.heading.time].filter(part => part !== '').join(' · ') || '未命名场次' }}</span>
              <span class="ssb-scene-meta">{{ scene.cast.length }} 人 · {{ scene.blocks.length }} 块 · {{ scene.words }} 字</span>
            </button>
            <div v-for="(block, blockIndex) in scene.blocks" :key="blockIndex" class="ssb-block" :class="`is-${block.type}`">
              <span class="ssb-block-type">{{ scriptBlockTypeLabel(block.type) }}</span>
              <span class="ssb-block-text">{{ scriptBlockPreview(block) }}</span>
            </div>
          </section>
        </div>
      </div>

      <div v-if="isDiffTab" class="canvas-surface surface-diff">
        <!-- IDEA 式 diff editor：差异对比以标签页形态落在编辑区，内容由宿主经插槽提供 -->
        <slot name="diff-surface" />
      </div>
      <!-- contextmenu 不用 .prevent 修饰符：CM6 搜索面板输入框需要原生右键菜单（粘贴等），preventDefault 移入 handleContextMenu 按目标条件触发 -->
      <div v-else class="canvas-surface" :class="[`surface-${activeTab.fileType}`, { 'is-split': effectiveMode === 'split' }]" @contextmenu="handleContextMenu" @click="dismissContextMenu">
        <!-- 剧本结构模式：宿主经插槽传入场景卡片/块编辑器；文件标签、状态栏与保存车道保持同一套 -->
        <slot v-if="structureMode" name="structure-surface" />
        <!-- 三模式容器：编辑侧与预览侧常驻（display 切换而非卸载），分屏两侧共存。CM 常驻化顺带获得
             切换不丢编辑器状态（选区/滚动/IME/search 面板/gutter） -->
        <div
          v-show="!structureMode"
          ref="panesRef"
          class="canvas-panes"
          :style="{
            '--ink-split-editor-min': splitConfig.minEditorWidth + 'px',
            '--ink-split-preview-min': splitConfig.minPreviewWidth + 'px',
            '--ink-split-divider': splitConfig.dividerWidth + 'px',
          }"
        >
          <div
            class="writing-stage"
            :class="{ 'pane-hidden': effectiveMode === 'preview' }"
            :style="effectiveMode === 'split' ? { flexBasis: `${splitRatio * 100}%` } : undefined"
            @wheel.passive="activeSide = 'edit'"
            @touchmove.passive="activeSide = 'edit'"
            @keydown="activeSide = 'edit'"
            @pointerdown="activeSide = 'edit'"
          >
            <div class="writing-ruler" aria-hidden="true" />
            <!-- 编辑器宿主：EditorView 直挂（不再经 vue-codemirror + :key 整实例重建）。
                 切换标签经会话态缓存 setState 装载——撤销历史/选区/滚动随 EditorState 归档与带回，
                 不再随实例销毁清零（utils/editor-view-session.ts） -->
            <div
              ref="cmHostRef"
              class="canvas-codemirror"
              :aria-label="MODE_ARIA[activeTab.fileType]"
            />
          </div>
          <div
            v-if="effectiveMode === 'split'"
            class="canvas-divider"
            :class="{ dragging: dividerDragging }"
            role="separator"
            aria-orientation="vertical"
            :aria-label="dividerAriaLabel"
            :aria-valuemin="dividerBounds.min"
            :aria-valuemax="dividerBounds.max"
            :aria-valuenow="Math.round(splitRatio * 100)"
            tabindex="0"
            @mousedown.prevent="startDividerDrag"
            @keydown="handleDividerKeydown"
          />
          <!-- renderMarkdown 输出已消毒：utils/markdown.ts 对全部文本先 escapeHtml 再拼装标签（仅白名单放行无属性 <u>），不含原始 HTML/脚本，可安全 v-html -->
          <article
            v-show="effectiveMode !== 'edit'"
            ref="markdownPreview"
            class="markdown-preview"
            role="region"
            aria-label="Markdown 预览"
            tabindex="0"
            v-html="renderedMarkdown"
            @wheel.passive="activeSide = 'preview'"
            @touchmove.passive="activeSide = 'preview'"
            @keydown="activeSide = 'preview'"
            @pointerdown="activeSide = 'preview'"
          />

          <!-- 预览面查找：只读高亮与导航，无替换行（预览是渲染后的 DOM，禁止原地替换） -->
          <div
            v-if="previewSearchOpen"
            class="ink-search-panel preview-search-panel"
            role="search"
            aria-label="预览查找（不支持替换）"
            title="预览模式仅支持查找"
            @keydown.esc.stop="onPreviewSearchEsc"
          >
            <div class="isp-row">
              <div class="isp-field">
                <input
                  ref="previewSearchInput"
                  :value="previewSearchQuery"
                  type="text"
                  class="isp-input"
                  :class="{ 'is-invalid': Boolean(previewSearchError) }"
                  placeholder="查找"
                  aria-label="查找内容"
                  @input="onPreviewSearchInput"
                  @keydown.enter="onPreviewSearchEnter"
                >
              </div>
              <button
                v-for="def in MATCH_OPTION_DEFS"
                :key="def.key"
                type="button"
                class="isp-toggle"
                :class="{ 'is-active': previewSearchOptions[def.key] }"
                :aria-pressed="previewSearchOptions[def.key]"
                :title="def.title"
                @click="togglePreviewSearchOption(def.key)"
              >{{ def.label }}</button>
              <span class="isp-count" aria-live="polite">{{ previewSearchCountLabel }}</span>
              <button type="button" class="isp-btn" title="上一处（Shift+Enter）" @click="movePreviewSearch(-1)">↑</button>
              <button type="button" class="isp-btn" title="下一处（Enter）" @click="movePreviewSearch(1)">↓</button>
              <button type="button" class="isp-btn" title="关闭（Esc）" @click="closePreviewSearch">✕</button>
            </div>
            <div v-if="previewSearchError" class="isp-error">{{ previewSearchError }}</div>
          </div>

          <slot name="surface-overlay" />
        </div>
      </div>
    </template>
    <!-- diff 标签让位双栏对比插槽；空态保留状态栏（番茄钟/今日码字入口在无文档时仍有意义，e2e 与视觉基线同口径） -->
    <EditorStatusBar
      v-if="!isDiffTab"
      :word-count="wordCount"
      :line-count="lineCount"
      :save-state="saveState"
      :is-locked="isLocked"
    />


    <!-- 选区栏为推式入口，仅在正文目录出现（与「文章重写…」同一 isBodyFile 口径）；
         设定/大纲等非正文文件保留右键 AI 子菜单与浮窗选区卡片两个拉式入口，
         selectionChange 事件流不受此门控影响（浮窗卡片/全局查找预填照常） -->
    <SelectionAIBar
      :visible="isBodyFile && selection !== null && selectionPosition !== null && effectiveMode !== 'preview' && !isLocked && !suppressSelectionBar && !isDiffTab"
      :position="selectionPosition"
      @custom-action="handleCustomAction"
      @polish="handlePolishAction"
      @dismiss="dismissSelectionActions"
    />

    <!-- Editor Context Menu -->
    <Teleport to="body">
      <div v-if="contextMenu.visible" class="editor-context-menu ink-context-menu" role="menu" :class="{ 'menu-flip': contextMenu.flip }" :style="contextMenuStyle" @click.stop>
        <!-- 锁定语义为「防修改」：剪切/粘贴属写操作，锁定时置灰（原生 disabled 不派发 click）；复制/全选为只读操作，锁定态保持可用。 -->
        <button type="button" role="menuitem" :disabled="isLocked" @click="handleClipboard('cut')">剪切</button>
        <button type="button" role="menuitem" @click="handleClipboard('copy')">复制</button>
        <button type="button" role="menuitem" :disabled="isLocked" @click="handleClipboard('paste')">粘贴</button>
        <button type="button" role="menuitem" @click="handleClipboard('selectAll')">全选</button>
        <div v-if="!isLocked" class="menu-divider" />
        <div
          v-if="!isLocked"
          ref="aiSubmenuRef"
          class="submenu-trigger"
          @mouseenter="aiSubmenuVisible = true"
          @mouseleave="handleSubmenuMouseLeave"
        >
          <button type="button" role="menuitem" aria-haspopup="true" :disabled="selection === null" :title="selection === null ? '请先选中正文后再使用 AI 操作' : undefined" @click="aiSubmenuVisible = !aiSubmenuVisible" @keydown="handleSubmenuKeydown">AI 操作 ▸</button>
          <div v-if="aiSubmenuVisible && selection !== null" class="ai-submenu">
            <button
              v-for="action in selectionActionList"
              :key="action.id"
              type="button"
              role="menuitem"
              :title="truncateHead(action.prompt, selectionActionTooltipMaxLength)"
              @click="handleCustomAction(action)"
            >
              {{ action.label }}
            </button>
            <button type="button" role="menuitem" @click="handlePolishAction()">润色重写</button>
          </div>
        </div>
        <button v-if="isBodyFile && !isLocked" type="button" role="menuitem" @click="emit('articleRewrite')">文章重写…</button>
        <div class="menu-divider" />
        <button type="button" role="menuitem" @click="handleFind">{{ isPreviewSurface ? '查找' : '查找替换' }}</button>
        <div class="menu-divider" />
        <button type="button" role="menuitem" @click="handleRevealInTree">在文件树中定位</button>
      </div>
    </Teleport>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { beginPointerSession } from '../../utils/pointer-session'
import { resizeKeyboardStepPx } from '../../utils/panel-geometry'
import { markdown } from '@codemirror/lang-markdown'
import { json } from '@codemirror/lang-json'
import { HighlightStyle, indentUnit, syntaxHighlighting, syntaxTree } from '@codemirror/language'
import { indentWithTab } from '@codemirror/commands'
import type { ViewUpdate } from '@codemirror/view'
import { EditorView, keymap, placeholder as cmPlaceholder, GutterMarker, gutter } from '@codemirror/view'
import { search } from '@codemirror/search'
import { basicSetup } from 'codemirror'
import { createInkSearchPanel, openInkSearchPanel } from './search-panel'
import { EditorState, RangeSet, Transaction, type Extension, type Text } from '@codemirror/state'
import type { EditorFileMode, EditorSelection } from '@shared/types'
import { builtinPolishRewriteAction, type SelectionActionConfig } from '@shared/selection-actions'
import { C } from '@shared/app-config'
import { computeWordMilestones, type WordMilestone } from '@shared/word-milestones'
import {
  applyMarkdownHeading,
  applyMarkdownInlineFormat,
  applyMarkdownBlockFormat,
  applyMarkdownInsert,
  applyMarkdownTable,
  continueMarkdownList,
  indentMarkdownListLines,
  type MarkdownFormat,
  type MarkdownBlockFormat,
  type MarkdownInsertFormat,
  type FormatResult,
} from '../../utils/markdown-formatting'
import { truncateHead } from '../../utils/text-truncate'
import type { TabItem, SaveState } from '../../stores/editor'
import { useSelectionActionsStore } from '../../stores/selectionActions'
import { renderMarkdown, collectHeadingLines } from '../../utils/markdown'
import { markdownFoldExtension } from '../../utils/markdown-fold'
import { previewTopForLine, sourceLineForScrollTop, type PreviewAnchor } from '../../utils/preview-anchor'
import { resolveEffectiveViewMode, resolveSplitActive, type EditorViewMode, type EditorActiveSide } from '../../utils/editor-view-mode'
import { areaFontVars } from '@shared/font-sizes'
import { formatScriptDuration, isScriptFileName, isScriptPath, normalizeScriptContent, parseScript, type ScriptBlock } from '@shared/script-format'
import { scriptDiagnostics, scriptHighlight } from '../../utils/script-highlight'
import { useTheme } from '../../composables/useTheme'
import { useContextMenuCoordinator } from '../../composables/useContextMenuCoordinator'
import { usePreviewSearch } from '../../composables/usePreviewSearch'
import { MATCH_OPTION_DEFS } from '../../utils/search-options'
import { discreteMessage } from '../../composables/discrete'
import EditorToolbar from '../editor/EditorToolbar.vue'
import FileTabs from '../editor/FileTabs.vue'
import SelectionAIBar from './SelectionAIBar.vue'
import EditorStatusBar from '../editor/EditorStatusBar.vue'
import { isImeComposing } from '../../utils/ime'
import { registerEscapeLayer } from '../../utils/escape-layers'
import {
  bindEditorCanvasRuntime,
  unbindEditorCanvasRuntime,
  editorPlaceholderCompartment,
  editorReadonlyCompartment,
  editorSharedExtensions,
  editorMainCompartment,
  pruneEditorSessions,
  remapEditorSessionState,
  stashEditorSessionState,
  takeEditorSession,
  type EditorCanvasRuntime,
} from '../../utils/editor-view-session'

// 选区动作提示词悬浮截断长度（模板 title 绑定）：真源 defaults/constants.json selectionActions 段
const selectionActionTooltipMaxLength = C().selectionActions.tooltipMaxLength


// 编辑模式占位符/aria 文案：真源 defaults/constants.json editor.mode*（键 = EditorFileMode）
const MODE_PLACEHOLDERS = C().editor.modePlaceholders as Record<EditorFileMode, string>
const MODE_ARIA = C().editor.modeAria as Record<EditorFileMode, string>
const props = withDefaults(defineProps<{
  activeTab: TabItem | null
  tabs: TabItem[]
  activeTabId: string | null
  content: string
  saveState: SaveState
  /** 请求的视图模式（edit/preview/split）：实际渲染模式由容器实测宽度按迟滞判定（见 effectiveMode） */
  viewMode: EditorViewMode
  wordCount: number
  lineCount: number
  isLocked: boolean
  /** 编辑区字号（px）：--ink-fs-prose 供正文排版直用，--ink-editor-zoom 供源码面/预览面等比缩放，Ctrl+=/- 可调 */
  editorFontSize: number
  /** 浮窗写作助手打开时选区操作由其承接，隐藏悬浮选区栏避免重复入口 */
  suppressSelectionBar?: boolean
  /** 剧本结构模式：用 structure-surface 插槽替换 CodeMirror 编辑面（文件标签/状态栏/保存车道不变） */
  structureMode?: boolean
  /** 剧本编辑模式（source=源码面 / structure=场景卡片面；工具栏模式切换用） */
  scriptMode?: 'source' | 'structure'
}>(), {
  activeTab: null,
  activeTabId: null,
  content: '',
  saveState: 'clean',
  viewMode: 'edit',
  wordCount: 0,
  lineCount: 0,
  isLocked: false,
  editorFontSize: 18,
  suppressSelectionBar: false,
  structureMode: false,
  scriptMode: 'source',
})

/** 画布字号变量（单一来源 = shared/font-sizes）：--ink-fs-prose 供正文排版（txt）直用；
 *  --ink-editor-zoom 为相对出厂默认的比例，供 markdown/json 源码面与预览面按各自基准字号等比缩放 */
const canvasFontVars = computed(() => areaFontVars('editor', props.editorFontSize))

const emit = defineEmits<{
  change: [content: string]
  selectionChange: [selection: EditorSelection | null]
  selectTab: [tabId: string]
  closeTab: [tabId: string]
  closeOthers: [tabId: string]
  closeLeft: [tabId: string]
  closeRight: [tabId: string]
  closeAll: []
  save: []
  'update:viewMode': [value: EditorViewMode]
  'update:scriptMode': [value: 'source' | 'structure']
  'assist-custom': [action: SelectionActionConfig, selection: EditorSelection]
  openExplorer: []
  askAssistant: []
  reorder: [fromId: string, toId: string]
  pin: [id: string]
  copyPath: [id: string]
  find: []
  articleRewrite: []
  revealInTree: [tabId: string]
}>()

const editorView = shallowRef<EditorView>()
const currentVisibleLine = ref(0)
let scrollObserver: (() => void) | null = null
/** 编辑器宿主元素：EditorView 直挂的生命周期锚点（表面 v-if 卸载/重挂时销毁/重建视图） */
const cmHostRef = ref<HTMLElement | null>(null)
/** 当前视图装载的标签 id（null = 无标签）：会话态归档/装载都以它为键 */
let mountedTabId: string | null = null
/** 当前装载的标签对象引用：重命名/移动原地改 id 时据此识别同一标签，不重置 EditorState */
let mountedTabRef: TabItem | null = null
const markdownPreview = ref<HTMLElement | null>(null)
const panesRef = ref<HTMLElement | null>(null)
const { theme: inkTheme } = useTheme()
const isDarkTheme = computed(() => inkTheme.value === 'dark')

// ── 三模式视图（edit/preview/split）：请求模式由宿主 props.viewMode 传入，实际渲染模式按容器实测宽度
//    经迟滞判定（见 effectiveMode）；split 退化后停留活跃侧，不突然弹回另一侧 ──
const splitConfig = C().editor.split
const splitThresholdPx = splitConfig.minEditorWidth + splitConfig.minPreviewWidth + splitConfig.dividerWidth
const surfaceWidth = ref(0)
const splitActive = ref(false)
let resizeObserver: ResizeObserver | null = null
/** 活跃侧：最近一次用户手势（wheel/pointerdown/keydown）所在侧，split 退化后据此停留 */
const activeSide = ref<EditorActiveSide>('edit')
/** 分屏比例（编辑侧占比 0..1）：进入 split 默认对半，可拖中缝调整 */
const splitRatio = ref(0.5)
const dividerDragging = ref(false)
const effectiveMode = computed(() => {
  // 非 markdown 文件不走视图模式（json/正文恒为编辑态）：view-switch 也只对 markdown 出现
  if (props.activeTab?.fileType !== 'markdown') return 'edit'
  return resolveEffectiveViewMode(
    props.viewMode,
    surfaceWidth.value,
    splitThresholdPx,
    splitConfig.hysteresis,
    splitActive.value,
    activeSide.value,
  )
})

watch([() => props.viewMode, surfaceWidth], () => {
  splitActive.value = resolveSplitActive(
    surfaceWidth.value,
    splitThresholdPx,
    splitConfig.hysteresis,
    splitActive.value,
  )
}, { immediate: true })

/** 预览态判定经函数封装：跨 await 的运行时复查不被 TS 的控制流窄化误判为恒真/恒假 */
function isPreviewMode(): boolean {
  return effectiveMode.value === 'preview'
}

/** 当前查找目标是否落在预览面：纯预览，或分屏中活跃侧为预览（此时只支持查找、不支持替换） */
const isPreviewSurface = computed(() =>
  effectiveMode.value === 'preview'
  || (effectiveMode.value === 'split' && activeSide.value === 'preview'),
)

// 容器宽度实测：中栏可被拖宽/拖窄，split 阈值判定必须按容器实宽而非视口
watch(panesRef, el => {
  resizeObserver?.disconnect()
  resizeObserver = null
  if (!el || typeof ResizeObserver === 'undefined') return
  resizeObserver = new ResizeObserver(entries => {
    const entry = entries[0]
    if (entry) surfaceWidth.value = entry.contentRect.width
  })
  resizeObserver.observe(el)
  surfaceWidth.value = el.clientWidth
})
onUnmounted(() => {
  // 解绑共享扩展的实例回调面（身份校验：避免抹掉后挂载新实例的绑定）
  unbindEditorCanvasRuntime(editorRuntime)
  resizeObserver?.disconnect()
  resizeObserver = null
  // 代码滚动同步监听持有 EditorView 与 scroller：卸载时必须解绑（切到 .mind/.tl/.rel/对比标签会卸载本组件）
  scrollObserver?.()
  scrollObserver = null
  // 组件卸载先归档会话（撤销栈随 EditorState 进模块级缓存，回到文本标签时带回）：
  // 切 .mind/.tl/.rel 标签的路径已在 syncEditorToTab 归档，此处幂等；再销毁视图
  stashCurrentSession()
  editorView.value?.destroy()
  editorView.value = undefined
  dividerCleanup?.()
  dividerCleanup = null
  dividerDragging.value = false
})

// ── 预览渲染防抖：流式写入/快速键入期间不逐帧全量渲染；模式切入 preview/split 立即渲染一次（首屏即时）──
const renderedMarkdown = ref('')
const previewSearchInput = ref<HTMLInputElement | null>(null)
const {
  open: previewSearchOpen,
  query: previewSearchQuery,
  options: previewSearchOptions,
  error: previewSearchError,
  countLabel: previewSearchCountLabel,
  openSearch: openPreviewSearch,
  close: closePreviewSearch,
  scheduleRefresh: schedulePreviewSearch,
  move: movePreviewSearch,
  toggleOption: togglePreviewSearchOption,
} = usePreviewSearch(markdownPreview, renderedMarkdown, previewSearchInput, {
  // 只在预览面仍挂载时还焦点（切回纯编辑态时元素已卸载，focus 自然 no-op）
  onClosed: () => { void nextTick(() => markdownPreview.value?.focus()) },
})
/** 预览查找面板的键盘契约：输入法组合期让 IME 先处理（Esc 取消候选词 / Enter 上屏），
 *  否则取消候选会直接关面板、上屏会跳下一处。非组合期才 preventDefault 并执行面板动作。 */
function onPreviewSearchEsc(event: KeyboardEvent): void {
  if (isImeComposing(event)) return
  event.preventDefault()
  closePreviewSearch()
}
function onPreviewSearchEnter(event: KeyboardEvent): void {
  if (isImeComposing(event)) return
  event.preventDefault()
  movePreviewSearch(event.shiftKey ? -1 : 1)
}
// 离开预览面即收口预览查找：分屏切回编辑侧/纯编辑态时面板不得悬在编辑区上
watch([effectiveMode, activeSide], ([mode, side]) => {
  if (mode === 'edit' || (mode === 'split' && side === 'edit')) closePreviewSearch()
})
let previewRenderTimer: number | undefined
function renderPreviewNow(): void {
  renderedMarkdown.value = props.activeTab?.fileType === 'markdown' ? renderMarkdown(props.content) : ''
}
watch([() => props.content, () => props.activeTab?.fileType], () => {
  if (props.activeTab?.fileType !== 'markdown') {
    window.clearTimeout(previewRenderTimer)
    renderedMarkdown.value = ''
    return
  }
  // 防抖期间显示上一帧内容（不清空、不闪白）
  window.clearTimeout(previewRenderTimer)
  previewRenderTimer = window.setTimeout(renderPreviewNow, C().editor.previewRenderDebounceMs)
}, { immediate: true })
watch(effectiveMode, mode => {
  if (mode === 'edit') return
  window.clearTimeout(previewRenderTimer)
  renderPreviewNow()
}, { immediate: true })
onUnmounted(() => window.clearTimeout(previewRenderTimer))

// ── 分屏行锚同步滚动 ──
/** 锚点表：来自渲染产物的 data-source-line（同一趟扫描的产物，不二次扫描源文，无双扫描漂移） */
const previewAnchors = ref<PreviewAnchor[]>([])
function refreshPreviewAnchors(): void {
  const el = markdownPreview.value
  if (!el) {
    previewAnchors.value = []
    return
  }
  const base = el.getBoundingClientRect().top - el.scrollTop
  previewAnchors.value = Array.from(el.querySelectorAll<HTMLElement>('[data-source-line]'))
    .map(node => ({ line: Number(node.dataset.sourceLine), top: node.getBoundingClientRect().top - base }))
    .filter(anchor => Number.isFinite(anchor.line))
    .sort((a, b) => a.top - b.top)
}
watch([renderedMarkdown, effectiveMode], async () => {
  await nextTick()
  refreshPreviewAnchors()
}, { immediate: true })

/** 程序化滚动守卫：赋值 scrollTop 触发的 scroll 事件在窗口内不进入用户链（防回环） */
let syncGuard = false
let syncGuardTimer: number | undefined
function programmaticScroll(fn: () => void): void {
  syncGuard = true
  window.clearTimeout(syncGuardTimer)
  syncGuardTimer = window.setTimeout(() => { syncGuard = false }, C().editor.splitScrollSyncMs)
  fn()
}
onUnmounted(() => window.clearTimeout(syncGuardTimer))

/** 编辑 → 预览：按源行号把预览滚到对应块锚（无匹配滚到文档尾） */
function syncPreviewToEditor(line: number): void {
  const el = markdownPreview.value
  if (!el || effectiveMode.value !== 'split') return
  const top = previewTopForLine(previewAnchors.value, line, el.scrollHeight)
  programmaticScroll(() => { el.scrollTop = top })
}

/** 预览 → 编辑：按预览滚动位置反查源行号并把编辑区滚到该行 */
function syncEditorToPreview(scrollTop: number): void {
  const view = editorView.value
  if (!view || effectiveMode.value !== 'split') return
  const line = sourceLineForScrollTop(previewAnchors.value, scrollTop, C().editor.outlineSyncTopTolerancePx)
  const clamped = Math.min(Math.max(0, line), view.state.doc.lines - 1)
  const at = view.state.doc.line(clamped + 1).from
  const block = view.lineBlockAt(at)
  programmaticScroll(() => { view.scrollDOM.scrollTop = block.top })
}

/** 中缝拖拽：比例钳制在两侧最小宽度之间（不越下限）。
 *  统一走 beginPointerSession（监听装配/拆除、失焦兜底与文本选中抑制共用单一实现）：
 *  旧实现直接挂 window 监听且无重入守卫，重复按下会叠加多组监听、拖拽中切标签卸载后继续写状态。
 *  入口必须是 mousedown 而非 pointerdown：pointerdown 上 preventDefault 会按 Pointer Events
 *  的兼容映射压掉同一次手势的 mousemove/mouseup，beginPointerSession 收不到 mouseup，
 *  拖拽会话在松开后滞留（中缝跟着无按键的鼠标走，再点一次才停）。 */
let dividerCleanup: (() => void) | null = null
function startDividerDrag(event: MouseEvent): void {
  // 仅响应主键：右键会在画布上开上下文菜单，中键另有用途，拖拽会话不应被它们开启
  if (event.button !== 0) return
  const panes = panesRef.value
  if (!panes || dividerDragging.value) return
  dividerDragging.value = true
  const rect = panes.getBoundingClientRect()
  const minRatio = splitConfig.minEditorWidth / rect.width
  const maxRatio = 1 - splitConfig.minPreviewWidth / rect.width
  dividerCleanup = beginPointerSession(
    (e: MouseEvent) => {
      splitRatio.value = Math.min(maxRatio, Math.max(minRatio, (e.clientX - rect.left) / rect.width))
    },
    () => {
      dividerDragging.value = false
      const dispose = dividerCleanup
      dividerCleanup = null
      dispose?.()
    },
  )
}

/** 中缝的可操作区间（百分比）：无障碍读屏与键盘步进共用同一份边界 */
const dividerBounds = computed(() => {
  const width = surfaceWidth.value
  if (width <= 0) return { min: 0, max: 100 }
  const min = Math.round((splitConfig.minEditorWidth / width) * 100)
  const max = Math.round((1 - splitConfig.minPreviewWidth / width) * 100)
  return { min: Math.min(min, 100), max: Math.max(0, Math.min(100, max)) }
})
const dividerAriaLabel = computed(() => `调整分屏宽度（当前 ${Math.round(splitRatio.value * 100)}%，方向键微调，Home 复位）`)

/** 中缝键盘等价路径：←/→ 按同一像素步进，Home 回对半；与两侧面板手柄同口径 */
function handleDividerKeydown(event: KeyboardEvent): void {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home') return
  const panes = panesRef.value
  if (!panes) return
  const rect = panes.getBoundingClientRect()
  if (rect.width <= 0) return
  event.preventDefault()
  const minRatio = splitConfig.minEditorWidth / rect.width
  const maxRatio = 1 - splitConfig.minPreviewWidth / rect.width
  if (event.key === 'Home') {
    splitRatio.value = Math.min(maxRatio, Math.max(minRatio, 0.5))
    return
  }
  const step = resizeKeyboardStepPx() / rect.width
  const delta = event.key === 'ArrowLeft' ? -step : step
  splitRatio.value = Math.min(maxRatio, Math.max(minRatio, splitRatio.value + delta))
}

const selectionActionsStore = useSelectionActionsStore()
const selectionActionList = computed(() => selectionActionsStore.selectionActions)
// loadedOnce 守卫：画布重挂（切换布局/热重载）不重复发 IPC；加载失败不置位，重挂保留重试机会
if (!selectionActionsStore.loadedOnce) void selectionActionsStore.load()
const selection = ref<EditorSelection | null>(null)
const selectionPosition = ref<{ x: number; y: number } | null>(null)

// ── 编辑器右键菜单 ──
const contextMenu = ref<{ visible: boolean; x: number; y: number; flip: boolean }>({ visible: false, x: 0, y: 0, flip: false })
const aiSubmenuVisible = ref(false)
/** 子菜单容器引用：mouseleave/键盘收起前判定焦点是否仍在子树内（键盘展开后鼠标划过不得误收） */
const aiSubmenuRef = ref<HTMLElement | null>(null)

/** 鼠标离开仅在焦点不在子树内时收起：键盘展开（Enter/→）后鼠标偶然划过不得吞掉可聚焦的子菜单 */
function handleSubmenuMouseLeave() {
  if (aiSubmenuRef.value?.contains(document.activeElement)) return
  aiSubmenuVisible.value = false
}

/** 子菜单触发器的键盘契约（role=menuitem）：Enter/Space/→ 展开并聚焦首个子项，Esc/← 收起。
 *  展开后的子项为原生 button，Tab/Enter 原生可达 */
function handleSubmenuKeydown(event: KeyboardEvent) {
  if (isImeComposing(event)) return
  if (event.key === 'Enter' || event.key === ' ' || event.key === 'ArrowRight') {
    if (selection.value === null) return
    event.preventDefault()
    aiSubmenuVisible.value = true
    void nextTick(() => aiSubmenuRef.value?.querySelector<HTMLButtonElement>('.ai-submenu button')?.focus())
  } else if (event.key === 'Escape' || event.key === 'ArrowLeft') {
    if (!aiSubmenuVisible.value) return
    event.preventDefault()
    aiSubmenuVisible.value = false
  }
}
// 菜单互斥：其他区域右键菜单打开时关闭本菜单
const menuCoordinator = useContextMenuCoordinator(dismissContextMenu)
const contextMenuStyle = computed(() => ({ left: `${contextMenu.value.x}px`, top: `${contextMenu.value.y}px` }))
/** 入口仅对正文文件可见；逻辑层对任意已打开文件放行，代理按目录映射解析 */
const isBodyFile = computed(() => props.activeTab?.path.startsWith(`${C().dirNames.mainText}/`) ?? false)
// 编辑器右键菜单视口钳制的预估尺寸：真源在 defaults/constants.json editor 段（与 .editor-context-menu 样式同步；
// AI 子菜单仅悬停出现，无法并入钳制宽度，改以「主菜单+子菜单」总宽判定右缘溢出并翻转子菜单
// 展开方向，见 .menu-flip）
function handleContextMenu(event: MouseEvent) {
  // 结构模式（剧本卡片）由可见 DOM 输入承载：放行原生右键菜单，避免操作隐藏的 CodeMirror 选区
  if (props.structureMode) return
  // CM6 搜索面板（.ink-search-panel）早退放行原生菜单：面板输入框的右键粘贴/拷贝不被画布菜单吞掉
  if ((event.target as HTMLElement | null)?.closest('.ink-search-panel')) return
  // 预览态是只读文档面：没有编辑类操作，原生菜单（复制/全选/搜索选中文本）是这里唯一的鼠标取词入口。
  // 旧实现先无条件 preventDefault 再早退，右击既不弹应用菜单也不弹原生菜单——选中文字后无法复制
  if (effectiveMode.value === 'preview' || (event.target as Element | null)?.closest?.('.markdown-preview')) return
  // 分屏模式下预览侧同样是只读文档面：活跃侧为预览（或事件落在预览 DOM）时走原生菜单，
  // 不得弹出基于 CodeMirror 选区的编辑菜单把原生复制/搜索入口吞掉
  if (isPreviewSurface.value) return
  // 非放行区一律阻止原生菜单
  event.preventDefault()
  menuCoordinator.open()

  const x = Math.max(C().editor.contextMenuViewportMargin, Math.min(event.clientX, window.innerWidth - C().editor.editorMenuEstimatedWidth))
  contextMenu.value = {
    visible: true,
    x,
    y: Math.max(C().editor.contextMenuViewportMargin, Math.min(event.clientY, window.innerHeight - C().editor.editorMenuEstimatedHeight)),
    // 贴近右缘时子菜单向右展开会被视口裁剪且不可滚动到达：翻转为向左展开
    flip: x + C().editor.editorMenuEstimatedWidth + C().editor.aiSubmenuEstimatedWidth > window.innerWidth,
  }
  aiSubmenuVisible.value = false
}

function dismissContextMenu() {
  contextMenu.value = { visible: false, x: 0, y: 0, flip: false }
  aiSubmenuVisible.value = false
}

async function handleClipboard(op: 'cut' | 'copy' | 'paste' | 'selectAll') {
  const view = editorView.value
  dismissContextMenu()
  // 复制/全选为只读操作，锁定态放行；写操作 cut/paste 由模板按钮 :disabled="isLocked" 结构性拦截，
  // clipboard await 期间锁定态翻转由 cut/paste 分支内的复查兜底
  if (!view || isPreviewSurface.value) return

  if (op === 'selectAll') {
    view.dispatch({ selection: { anchor: 0, head: view.state.doc.length }, scrollIntoView: true })
    return
  }

  const clipboard = navigator.clipboard
  if (!clipboard) return
  const range = view.state.selection.main
  try {
    if (op === 'cut') {
      const text = view.state.sliceDoc(range.from, range.to)
      if (!text) return
      // writeText 前先判锁：锁定文件选区不得外泄剪贴板（模板 :disabled 是第一道，
      // 此处覆盖「点击时未锁、await 前翻转」窗口——旧实现只在 writeText 后复查，锁定内容已降级为 copy 外泄）
      if (props.isLocked) return
      await clipboard.writeText(text)
      if (editorView.value === view && !isPreviewSurface.value && !props.isLocked) {
        const current = view.state.selection.main
        // await 窗口内选区可能被用户改变：删除前校验身份，不一致时放弃删除（文本已进剪贴板，降级为 copy），
        // 保证「所删即所拷」的原生 cut 语义
        if (current.from === range.from && current.to === range.to) {
          view.dispatch({ changes: { from: current.from, to: current.to } })
        }
      }
    } else if (op === 'copy') {
      const text = view.state.sliceDoc(range.from, range.to)
      if (text) await clipboard.writeText(text)
    } else {
      const text = await clipboard.readText()
      if (text && editorView.value === view && !isPreviewSurface.value && !props.isLocked) {
        const current = view.state.selection.main
        view.dispatch({ changes: { from: current.from, to: current.to, insert: text } })
      }
    }
  } catch {
    // 剪贴板权限失败不得改动编辑器缓冲区；静默吞掉会让右键「粘贴」在权限拒绝时看似无响应
    discreteMessage.warning('剪贴板操作失败（权限被拒绝或剪贴板不可用）')
  }
}

/** 润色重写（选区栏 ⚡ 按钮 / 右键菜单）：悬浮写作助手的快捷入口——
 *  打开浮窗并以当前选区发送内置指令，对话在浮窗流式呈现，结果直写落盘（版本历史可回滚） */
function handlePolishAction() {
  dismissContextMenu()
  if (selection.value) emit('assist-custom', builtinPolishRewriteAction(), selection.value)
}

/** 动态配置的快捷操作：把配置的提示词模板交给父层（实例化选区后发送） */
function handleCustomAction(action: SelectionActionConfig) {
  dismissContextMenu()
  if (selection.value) emit('assist-custom', action, selection.value)
}

function handleFind() {
  dismissContextMenu()
  emit('find')
}

function handleRevealInTree() {
  dismissContextMenu()
  // 统一发 tabId（与 FileTabs 的 reveal-in-tree 转发同语义）：宿主按 id 优先、path 兜底解析
  if (props.activeTab) emit('revealInTree', props.activeTab.id)
}

// ── 点击菜单外部 / Escape 关闭 ──
function onDocumentClick(event: MouseEvent) {
  const target = event.target as HTMLElement | null
  if (!target) return
  if (!target.closest('.editor-context-menu')) dismissContextMenu()
}
/** Escape（仲裁栈层）：菜单可见时关闭并消费按键；不可见返回 false 让位给更下层 */
const unregisterEscapeMenu = registerEscapeLayer(() => {
  if (!contextMenu.value.visible) return false
  dismissContextMenu()
  return true
})
onMounted(() => {
  document.addEventListener('click', onDocumentClick)
})
onUnmounted(() => {
  document.removeEventListener('click', onDocumentClick)
  unregisterEscapeMenu()
})






// ── 字数里程碑行号标记：每 500 字所在行的行号带特殊标记 ──
class MilestoneMarker extends GutterMarker {
  constructor(private readonly words: number) { super() }
  override toDOM() {
    const el = document.createElement('span')
    el.className = 'cm-milestone-marker'
    el.textContent = '◆'
    el.title = `第 ${this.words} 字`
    return el
  }
}

// 里程碑缓存：CodeMirror 的 Text 文档是不可变对象，按 doc 标识缓存计算结果，
// 避免 gutter 每次重绘（滚动/主题切换等）都执行全文 toString + 扫描
const milestoneCache = new WeakMap<Text, WordMilestone[]>()

/** 里程碑标记扩展（内容变化时 gutter 回调自动重算）。行号槽由 codeMirrorExtensions 内的 basicSetup
 *  提供（其首项即 lineNumbers()），此处不得再注册一份——重复注册仅在 CM6 扩展展平按提供者对象身份
 *  去重（同一 activeGutters 提供者被 seen 跳过）时才等价，正确性不得依赖该内部细节 */
const milestoneGutter = [
  gutter({
    class: 'cm-milestone-gutter',
    markers(view) {
      const doc = view.state.doc
      let milestones = milestoneCache.get(doc)
      if (!milestones) {
        milestones = computeWordMilestones(doc.toString())
        milestoneCache.set(doc, milestones)
      }
      return RangeSet.of(milestones.map(m => ({ from: doc.line(m.line).from, to: doc.line(m.line).from, value: new MilestoneMarker(m.words) })))
    },
  }),
]

// 编辑器内 Mod-f / Mod-r 与 Markdown 快捷键（Mod-b/i/u/k/Enter/Tab）走共享扩展单例
// （utils/editor-view-session.ts）：随会话态缓存跨实例存活，一切实例状态经 runtime 委托。
// Prec.high 提权原因：本数组在 basicSetup 之后进入主 Compartment，keymap facet「先注册先检查」
// 下仍排在 basicSetup 内置 keymap 之后——显式提权才能压过它们（否则 Mod-u 被 historyKeymap 的
// undoSelection 吞掉、Mod-i 在正文行被 selectParentSyntax 吞掉、Mod-f 被 searchKeymap 吞掉）。
function runInlineFormat(format: MarkdownFormat): boolean {
  if (props.activeTab?.fileType !== 'markdown') return false
  return applyInlineFormat(format)
}
function runInsertLink(): boolean {
  if (props.activeTab?.fileType !== 'markdown' || effectiveMode.value === 'preview' || props.isLocked) return false
  applyInsertFormat('link')
  return true
}

/** 列表行回车：非列表行返回 false 让位 CM 默认 Enter（插入换行） */
function runListEnter(view: EditorView): boolean {
  if (props.activeTab?.fileType !== 'markdown' || isPreviewMode() || props.isLocked) return false
  const range = view.state.selection.main
  if (!range.empty) return false
  const result = continueMarkdownList(view.state.doc.toString(), range.from)
  if (!result) return false
  dispatchFormatChange(result)
  return true
}

/** 列表缩进/反缩进（Tab / Shift-Tab）：选区无列表行时返回 false 让位 CM 默认 */
function runListIndent(view: EditorView, outdent: boolean): boolean {
  if (props.activeTab?.fileType !== 'markdown' || isPreviewMode() || props.isLocked) return false
  const range = view.state.selection.main
  const result = indentMarkdownListLines(view.state.doc.toString(), range.from, range.to, outdent)
  if (!result) return false
  dispatchFormatChange(result)
  return true
}

/** IME 合成期守卫（候选上屏前的中文输入法状态）：合成事务逐笔改写 doc，updateListener 的
 *  docChanged 分支随之逐笔派发——若照常入缓冲并触发防抖自动保存，中间字母（如 "nihao"）会先落盘
 *  并进版本历史；候选上屏后同一路径再写终稿，回声判定时磁盘停在中间态，用户视角即「打字
 *  中途磁盘文件冲突、无法保存」（假分叉横幅拦截后续自动保存与手动保存）。合成期一律不外抛
 *  change：缓冲与防抖保存都停在合成前的内容，上屏后由 flushAfterComposition 一次性补齐 */
const composing = ref(false)

/** 合成期吞掉 change：中间字母既不入缓冲也不触发防抖自动保存（编辑器显示照常，输入法无感）。
 *  程序化同步回声抑制（与 vue-codemirror 的「doc === modelValue 不派发 change」契约同口径）：
 *  外部改写/恢复回填经装载层 dispatch replace 时 doc 已与 props.content 一致——若照常外抛，
 *  宿主会以陈旧 CAS 基准排一次自动保存（写冲突 → 标签假脏 → 恢复历史前的 flushDirtyBuffer 失败） */
function handleDocChange(content: string) {
  if (composing.value) return
  if (content === props.content) return
  emit('change', content)
}

/** 合成结束补齐：与缓冲一致（取消合成恢复原文、无实际变更）时无需外抛 */
function flushAfterComposition() {
  const view = editorView.value
  if (!view) return
  const doc = view.state.doc.toString()
  if (doc !== props.content) emit('change', doc)
}

// ── 实例回调面登记（共享扩展单例只认当前存活实例，见 utils/editor-view-session.ts）──
// 会话态缓存跨实例存活：恢复的 state 内嵌的是模块级共享扩展，事件链经 runtime 委托
// 写回「当前」实例——绑定/解绑必须成对，且解绑带身份校验（避免新实例绑定被旧实例卸载抹掉）
const editorRuntime: EditorCanvasRuntime = {
  onUpdate: handleCodeMirrorUpdate,
  onDocChange: handleDocChange,
  compositionStart,
  compositionEnd,
  inlineFormat: runInlineFormat,
  insertLink: runInsertLink,
  listEnter: runListEnter,
  listIndent: runListIndent,
}
bindEditorCanvasRuntime(editorRuntime)

// 合成事件走 CM6 官方 domEventHandlers 通道（挂 contentDOM，与 CM6 自身的合成观察器同链），
// 转发实现在共享扩展 editorCompositionGuard（实例状态经 runtime 委托）：一律返回 false
// 不 preventDefault，不干预输入法行为
function compositionStart(): void {
  composing.value = true
}
function compositionEnd(): void {
  composing.value = false
  // CM6 自身在 compositionend 里经微任务 observer.flush 应用上屏文本：本 flush 后置于
  // 同一微任务队列，读到的是候选上屏后的终稿而非合成中的中间态
  void Promise.resolve().then(flushAfterComposition)
}

/** 编辑态 Markdown 纯文本化：basicSetup 内置的 defaultHighlightStyle 是 fallback 档，会把
 *  heading 画成加粗 + 下划线、emphasis/strong/link 画成斜体/加粗/下划线——编辑区因此带着
 *  「渲染痕迹」（用户诉求：编辑模式下 md 文件不得出现任何渲染内容，标记符号保持原样可见）。
 *  登记一份非 fallback 空样式即整体顶替默认档（getHighlighters 有非 fallback 就不再回落），
 *  空样式按明/暗两种 themeType 各一份（themeType 非 dark 的样式在暗色主题下不生效、会回落
 *  默认档）。JSON 语言模式不在本次诉求内，仍保留默认着色 */
const plainTextHighlight = syntaxHighlighting(HighlightStyle.define([]))
const plainTextHighlightDark = syntaxHighlighting(HighlightStyle.define([], { themeType: 'dark' }))

const codeMirrorExtensions = computed<Extension[]>(() => {
  // basicSetup 必须显式携带：本数组整体进入主 Compartment——漏掉它主编辑器将失去
  // 撤销重做/drawSelection/当前行高亮。
  // 共享扩展单例（editorInkFormatKeymap/editorInkSearchKeymap/editorCompositionGuard）已自带
  // Prec.high 提权或 domEventHandlers 通道，置于数组首部即可压过 basicSetup 内置 keymap
  // （键位冲突面说明见 utils/editor-view-session.ts）。searchKeymap 其余键位（F3/Mod-g/Esc 等）
  // 由 basicSetup 内置副本提供，不再重复注册
  // 文件内查找面板置顶（IDEA 内联搜索条位置）；预览面查找面板同样走顶部定位
  const extensions: Extension[] = [...editorSharedExtensions(), basicSetup, search({ top: true, createPanel: createInkSearchPanel }), EditorView.lineWrapping, EditorView.darkTheme.of(isDarkTheme.value), ...milestoneGutter]
  // 语言模式按编辑模式单一裁决（editorFileModeOf）：markdown 语法扩展 / json 语言模式，
  // 其余文本（含 .csv/.yaml 等）与正文同款纯文本编辑器——json 文件不再误挂 markdown 编辑器。
  // markdown 附带纯文本高亮（见 plainTextHighlight）：编辑态不渲染任何 Markdown 结构样式
  if (props.activeTab?.fileType === 'markdown') extensions.push(markdown(), markdownFoldExtension(), plainTextHighlight, plainTextHighlightDark)
  if (props.activeTab?.fileType === 'json') extensions.push(json())
  if (props.activeTab?.path && isScriptFileName(props.activeTab.path)) extensions.push(scriptHighlight(), scriptDiagnostics(props.activeTab.name))
  return extensions
})
/** 预览内标题定位与滚动同步共用的标题行号序列：collectHeadingLines 为全文 split + 逐行正则，
 *  预览滚动同步热路径（每 outlineSyncThrottleMs 一次）逐次重算在长章节下反复分配与扫描；
 *  按 props.content 记忆化（与 milestoneCache 同思路，宿主侧的 outlineHeadings 亦为 computed） */
const headingLineNumbers = computed(() => collectHeadingLines(props.content).map(heading => heading.line))
/** 差异对比标签（IDEA 式 diff editor）：编辑器/工具栏/状态栏让位给双栏对比插槽 */
const isDiffTab = computed(() => props.activeTab?.kind === 'diff')
/** 选区栏手动关闭抑制（按文档失效，见下方标签切换 watcher）：
 *  声明须在各 watcher 之前——内容同步 watcher 带 immediate，挂载即执行回调，
 *  声明在后会命中 let 暂时性死区致整页渲染崩溃。
 */
let dismissedSelectionRange: { from: number; to: number } | null = null
/** 上次广播选区的 from/to（captureSelection 去重键）：ViewUpdate 对无变化选区重复触发，
 *  全选/大范围下每次键入都 O(选区长度) 全量切片重建并广播是热路径（声明须在 watcher 前） */
let lastCapturedRange: { from: number; to: number } | null = null

// 切换标签（含切到 diff 审阅标签）即清除上一文件的选区：残留选区会让悬浮栏对错误文件发起改写
// （diff 标签无 CM 编辑面，没有后续 captureSelection 覆盖旧值；文件标签切换后的新选区由其自行重建）
watch(() => props.activeTab?.id, () => {
  selection.value = null
  selectionPosition.value = null
  // 关闭抑制按文档失效：切换标签后旧范围坐标不再有意义，不得抑制新标签的选区栏
  dismissedSelectionRange = null
  lastCapturedRange = null
  // 清本地选区同步广播 null：否则浮窗助手残留上一文件的陈旧选区（diff 标签无 CM 面，无后续 captureSelection 覆盖）
  emit('selectionChange', null)
  // 合成态随标签切换作废（换标签后旧合成会话不属于新文档）：残留 true 会吞掉新标签的编辑变更（不落盘）
  composing.value = false
  activeFormats.value = []
  activeHeading.value = 0
  closePreviewSearch()
})

// ── EditorView 直挂（不经 vue-codemirror，无 :key 整实例重建）────────────────
// 此前以 :key=activeTab.id 强制重建实例来换文档：切标签/进出 diff 对比页都会销毁
// EditorState——撤销历史随实例清零（切回后 Ctrl+Z 无从回退），滚动也回顶端。
// 现在一个 EditorView 常驻宿主，换文档走会话态归档（EditorState 含撤销栈/选区/折叠，
// 随组件卸载也存活于模块级缓存）→ setState 原样带回。机制见 utils/editor-view-session.ts。

/** 当前标签的编辑器基础状态。所有 state（新建与归档）都必须经此构建——共享扩展
 *  （updateListener 等）必须内嵌在每个 state 里（setState 不重注册扩展），归档态被
 *  装载后事件链才能继续工作；共享扩展经 runtime 委托到当前实例（跨实例纪律见模块注释） */
function buildEditorState(doc: string): EditorState {
  return EditorState.create({
    doc,
    extensions: [
      ...editorSharedExtensions(),
      keymap.of([indentWithTab]),
      EditorState.tabSize.of(2),
      indentUnit.of('  '),
      editorReadonlyCompartment.of(readonlyExtensions()),
      editorPlaceholderCompartment.of(placeholderExtension()),
      editorMainCompartment.of([...codeMirrorExtensions.value]),
    ],
  })
}

function placeholderExtension(): Extension {
  return cmPlaceholder(MODE_PLACEHOLDERS[props.activeTab?.fileType ?? 'txt'] ?? '')
}

function readonlyExtensions(): Extension[] {
  return props.isLocked ? [EditorView.editable.of(false), EditorState.readOnly.of(true)] : []
}

/** 程序化整档替换（磁盘热刷新 / 重载 / 标签归档重挂）：不进入撤销历史，
 *  避免用户误按 Ctrl+Z 把已弃用内容撤回并触发自动保存写回磁盘。 */
function replaceDocumentProgrammatically(view: EditorView, content: string): void {
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: content },
    annotations: Transaction.addToHistory.of(false),
  })
}

/** 把三个 Compartment 收敛到当前响应式值：归档态装载后其 compartment 快照可能过期
 *  （离开期间主题/锁定/文件类型变化），统一在此对齐；新建态刚以当前值构建，重复收敛幂等 */
function convergeEditorConfig(view: EditorView): void {
  view.dispatch({
    effects: [
      editorMainCompartment.reconfigure([...codeMirrorExtensions.value]),
      editorReadonlyCompartment.reconfigure(readonlyExtensions()),
      editorPlaceholderCompartment.reconfigure(placeholderExtension()),
    ],
  })
}

/** 归档当前会话（撤销栈/选区随 EditorState、滚动位置随 scrollTops） */
function stashCurrentSession(): void {
  const view = editorView.value
  if (view && mountedTabId !== null) {
    stashEditorSessionState(mountedTabId, view.state, view.scrollDOM.scrollTop)
  }
  mountedTabId = null
  mountedTabRef = null
}

/** 归档滚动位置回设：CM 在下一测量周期才重建视口，rAF 里回设避免被视口重算覆盖 */
function restoreSessionScroll(view: EditorView, scrollTop: number): void {
  requestAnimationFrame(() => {
    if (editorView.value === view) view.scrollDOM.scrollTop = scrollTop
  })
}

/** 宿主元素就绪：装载当前标签（优先归档态），滚动监听与选区首捕随之建立 */
function mountEditorView(host: HTMLElement): void {
  const tab = props.activeTab ?? null
  const tabId = tab?.id ?? null
  mountedTabId = tabId
  mountedTabRef = tab
  const snapshot = tabId !== null ? takeEditorSession(tabId) : undefined
  const view = new EditorView({ state: snapshot?.state ?? buildEditorState(props.content), parent: host })
  editorView.value = view
  if (snapshot) {
    // 归档期间文档被外部改写（磁盘热刷新/分叉回填）：整体替换到当前内容（与旧 setDoc 语义同）
    if (view.state.doc.toString() !== props.content) {
      replaceDocumentProgrammatically(view, props.content)
    }
    restoreSessionScroll(view, snapshot.scrollTop)
  }
  convergeEditorConfig(view)
  handleEditorReady(view)
}

/** 宿主元素卸载（末标签关闭/diff 对比页/磁盘分叉横幅）：归档后销毁视图 */
function unmountEditorView(): void {
  // 归档当前会话：磁盘分叉横幅这类「无标签切换的卸载」依赖这里把撤销栈带回缓存
  // （有标签切换的卸载已由 syncEditorToTab 归档，此处归档的是同一状态，幂等）
  if (props.activeTab?.kind !== 'diff') stashCurrentSession()
  if (scrollObserver) {
    scrollObserver()
    scrollObserver = null
  }
  editorView.value?.destroy()
  editorView.value = undefined
}

/** 标签切换 / 同标签内容同步 */
function syncEditorToTab(): void {
  const view = editorView.value
  if (!view) return
  // 结构模式下 CodeMirror 隐藏但常驻：键入期间不向隐藏编辑面整档替换并重建撤销栈，
  // 切回源码模式时由 structureMode watcher 补一次同步
  if (props.structureMode) return
  const activeTab = props.activeTab ?? null
  const tabId = activeTab?.id ?? null
  if (tabId === mountedTabId) {
    mountedTabRef = activeTab
    // 同标签内容同步（键入回声/外部改写/分叉回填）：文档一致即无事，不一致整体替换
    if (view.state.doc.toString() !== props.content) {
      replaceDocumentProgrammatically(view, props.content)
    }
    return
  }
  // 原地重命名/移动：同一 tab 对象仅 id/path 变了（store.remapTabPath）——视口/撤销栈/选区
  // 都是同一文档的连续状态，直接迁移键名，不做归档→装载（旧实现会把撤销历史留在旧键并新建空栈）
  if (mountedTabId !== null && mountedTabRef !== null && activeTab === mountedTabRef && tabId !== null) {
    remapEditorSessionState(mountedTabId, tabId)
    mountedTabId = tabId
    if (view.state.doc.toString() !== props.content) {
      replaceDocumentProgrammatically(view, props.content)
    }
    // 重命名可能改变扩展名（.md -> .json）：收敛语言模式/占位符 compartment
    convergeEditorConfig(view)
    return
  }
  // 标签切换：先归档当前视图状态（撤销历史随 EditorState 存活），再装载目标标签
  stashCurrentSession()
  mountedTabId = tabId
  mountedTabRef = activeTab
  // 末标签关闭 / diff 对比标签：宿主即将随 v-if 卸载（cmHostRef watcher 收尾），无需装载
  if (tabId === null || props.activeTab?.kind === 'diff') return
  const snapshot = takeEditorSession(tabId)
  if (snapshot) {
    view.setState(snapshot.state)
    if (view.state.doc.toString() !== props.content) {
      replaceDocumentProgrammatically(view, props.content)
    }
    restoreSessionScroll(view, snapshot.scrollTop)
  } else {
    view.setState(buildEditorState(props.content))
  }
  convergeEditorConfig(view)
  // 装载后首捕必须重建（上一文件的 lastCapturedRange 不属于本文档）
  lastCapturedRange = null
  captureSelection(view)
  updateActiveFormats(view)
}

// 宿主元素生命周期：surface 的 v-if（末标签空态/diff 对比页）随渲染增删宿主，
// EditorView 的生灭锚在这里（flush post：DOM 已实际挂载后才创建视图）
watch(cmHostRef, host => {
  if (host) mountEditorView(host)
  else unmountEditorView()
}, { flush: 'post' })

// immediate：宿主以 v-else 整块替换编辑区时（磁盘分叉横幅退场）本组件重挂载，
// 挂载时 props 已是非空内容但之后无变化触发，无 immediate 则编辑面永空；
// 视图未就绪时此 watcher 空转（装载由 cmHostRef watcher 负责）
watch([() => props.activeTab?.id, () => props.content], () => {
  syncEditorToTab()
}, { immediate: true })
// 结构模式 → 源码模式切回时补一次内容/标签同步（隐藏期间不跟随键入整档替换）
watch(() => props.structureMode, hidden => {
  if (!hidden) syncEditorToTab()
})

// 响应式配置变化 → 收敛 Compartment（主题/语言模式/gutter 随 codeMirrorExtensions 重算）
watch(codeMirrorExtensions, () => {
  const view = editorView.value
  if (view) view.dispatch({ effects: editorMainCompartment.reconfigure([...codeMirrorExtensions.value]) })
})
watch(() => props.isLocked, () => {
  const view = editorView.value
  if (view) view.dispatch({ effects: editorReadonlyCompartment.reconfigure(readonlyExtensions()) })
})

// 会话态缓存随打开标签清理：闭掉的标签不得拖住失效的文档与撤销栈
watch(() => props.tabs.map(tab => tab.id).join('\n'), ids => {
  pruneEditorSessions(ids.length > 0 ? ids.split('\n') : [])
})

// 预览侧不再卸载编辑器（display 切换），editorView/滚动监听常驻：切换模式不丢编辑器状态。
// 仅需在切入纯预览时作废合成态（隐藏元素不可能有输入法合成，残留 true 会在切回编辑后吞字）。
watch(effectiveMode, mode => {
  if (mode === 'preview') composing.value = false
})

function handleEditorReady(view: EditorView) {
  captureSelection(view)
  updateActiveFormats(view)
  setupScrollTracking(view)
}

function setupScrollTracking(view: EditorView) {
  if (scrollObserver) scrollObserver()
  const scroller = view.scrollDOM
  const onScroll = () => {
    const top = scroller.scrollTop
    const line = view.lineBlockAtHeight(top)
    if (line !== null) {
      currentVisibleLine.value = view.state.doc.lineAt(line.from).number - 1
    }
    // 滚动后重算选区悬浮栏位置：coordsAtPos 为视口坐标，滚动会使旧值过期、悬浮栏钉在旧位置；
    // 无活动选区时保持现状不重算。此处只重算坐标——滚动不改变选区文本/行号，复用 captureSelection
    // 会按每个 scroll 事件重建 EditorSelection 并经 selectionChange 广播，令浮窗助手对整段选区
    // 文本反复重算选区预览（开销与选区长度成正比）
    if (selection.value !== null) positionSelectionBar(view)
    // 分屏同步：编辑侧为活跃侧且非程序化滚动时，驱动预览跟随（同一 scroll handler 派发三件事）
    if (effectiveMode.value === 'split' && activeSide.value === 'edit' && !syncGuard) {
      syncPreviewToEditor(currentVisibleLine.value)
    }
  }
  scroller.addEventListener('scroll', onScroll, { passive: true })
  scrollObserver = () => scroller.removeEventListener('scroll', onScroll)
  // 首次捕获
  onScroll()
}

/** 滚动定位到指定行。契约：lineNumber 为 1 基行号（证据跳转传 lineStart 原文；大纲点击侧
 *  0 基 heading.line 由宿主 EditorLayout +1 换算），内部 -1 转 0 基索引。
 *  非编辑态（预览 / 分屏）下预览区可见：预览同步滚到对应标题；编辑态可见时编辑器视口同步移动。 */
function scrollToLine(lineNumber: number) {
  if (!Number.isFinite(lineNumber)) return
  const lineIndex = Math.max(0, Math.trunc(lineNumber) - 1)
  // 预览可见（预览 / 分屏）：大纲点击必须带动右侧预览滚动，不能只动编辑器
  if (effectiveMode.value !== 'edit') scrollToHeadingInPreview(lineIndex)
  // 纯预览无编辑面：无需移动编辑器
  if (effectiveMode.value === 'preview') return
  const view = editorView.value
  if (!view) return
  const clamped = Math.min(lineIndex, view.state.doc.lines - 1)
  const line = view.state.doc.line(clamped + 1)
  view.dispatch({
    selection: { anchor: line.from },
    scrollIntoView: true,
  })
  view.focus()
}


// ── 剧本源码实时结构解析（parseScript 单一真源，输入即编译；仅受管 剧本/*.script）──
const isScriptTab = computed(() => Boolean(props.activeTab?.path && isScriptPath(props.activeTab.path)))
const scriptDoc = computed(() => {
  const tab = props.activeTab
  if (!tab || !isScriptTab.value) return null
  return parseScript(props.content, { fileName: tab.name })
})
const normalizedScript = computed(() => {
  const tab = props.activeTab
  if (!tab || !isScriptTab.value) return ''
  return normalizeScriptContent(props.content, { fileName: tab.name })
})
const scriptIssueStatus = computed(() => {
  const doc = scriptDoc.value
  if (!doc) return { cls: 'is-ok', text: '' }
  const errors = doc.issues.filter(issue => issue.severity === 'error').length
  const warnings = doc.issues.length - errors
  if (errors > 0) return { cls: 'is-error', text: `${errors} 个结构错误${warnings > 0 ? ` · ${warnings} 条提示` : ''}` }
  if (warnings > 0) return { cls: 'is-warning', text: `${warnings} 条结构提示` }
  return { cls: 'is-ok', text: '结构校验通过' }
})
const showScriptStructure = ref(false)
watch(() => props.activeTab?.path, () => { showScriptStructure.value = false })

function scriptBlockTypeLabel(type: ScriptBlock['type']): string {
  if (type === 'dialogue') return '对白'
  if (type === 'action') return '动作'
  if (type === 'parenthetical') return '提示'
  if (type === 'transition') return '转场'
  if (type === 'narration') return '旁白'
  if (type === 'subtitle') return '字幕'
  if (type === 'sfx') return '音效'
  if (type === 'music') return '音乐'
  if (type === 'shot') return '镜头'
  if (type === 'art') return '美术'
  if (type === 'styling') return '造型'
  if (type === 'prop') return '道具'
  if (type === 'vfx') return '特效'
  return '备注'
}

function scriptBlockPreview(block: ScriptBlock): string {
  const labeled = block.type === 'narration' || block.type === 'subtitle' || block.type === 'sfx'
    || block.type === 'music' || block.type === 'shot'
    || block.type === 'art' || block.type === 'styling' || block.type === 'prop' || block.type === 'vfx'
  const text = block.type === 'dialogue'
    ? `${block.character ?? ''}${block.parenthetical ? `（${block.parenthetical}）` : ''}：${block.text}`
    : labeled
      ? `${block.label ?? ''}：${block.text}`
      : block.text
  return text.length > 60 ? `${text.slice(0, 60)}…` : text
}

function applyScriptNormalize(): void {
  if (props.isLocked) return
  const next = normalizedScript.value
  if (!next || next === props.content) return
  emit('change', next)
}

/** 预览容器内按序号定位标题：大纲 line 为 0 基源文行号；目标行不是可渲染标题（围栏内行/
 *  被表格收编的行/过期行号）或无对应元素时静默返回 */
function scrollToHeadingInPreview(lineIndex: number) {
  const container = markdownPreview.value
  if (!container) return
  const ordinal = headingLineNumbers.value.indexOf(lineIndex)
  if (ordinal === -1) return
  const target = container.querySelectorAll('h1, h2, h3, h4, h5, h6')[ordinal]
  if (!target) return
  target.scrollIntoView({ block: 'start' })
  // scrollIntoView 触发的 scroll 事件经下方同步重算为同一值；此处先写入，保证定位当帧高亮即落位
  currentVisibleLine.value = lineIndex
}

// ── 预览滚动 → 大纲高亮同步（编辑模式 setupScrollTracking 的预览侧对应物）──
// 编辑模式由 CM scroller 的 scroll 实时更新 currentVisibleLine；纯预览下编辑器随 display 切换隐藏，
// 其滚动不再发生，大纲高亮不再跟随正文滚动——挂到 .markdown-preview（overflow:auto
// 的实际滚动容器）补齐，宿主 EditorLayout 经 expose 的 currentVisibleLine 消费，契约不变
let detachPreviewScroll: (() => void) | null = null
let previewOutlineTrailing = 0
let previewOutlineLastSync = 0

function syncOutlineFromPreview() {
  const container = markdownPreview.value
  if (!container) return
  // 分屏同步：预览侧为活跃侧且非程序化滚动时，反查源行并驱动编辑区跟随（一个 scroll handler 派发同步）
  if (effectiveMode.value === 'split' && activeSide.value === 'preview' && !syncGuard) {
    syncEditorToPreview(container.scrollTop)
  }
  const headings = container.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6')
  if (headings.length === 0) return
  const headingLines = headingLineNumbers.value
  const containerTop = container.getBoundingClientRect().top
  // 取「已越过视口顶部的最后一个标题」的源文行号为当前可见行：大纲按 activeLine === heading.line
  // 精确匹配高亮，只有标题自身行号能点亮条目；尚未越过首个标题时按文首处理（与编辑模式顶行语义一致）
  let line = 0
  for (let i = 0; i < headings.length; i++) {
    if (headings[i].getBoundingClientRect().top - containerTop > C().editor.outlineSyncTopTolerancePx) break
    line = headingLines[i] ?? line
  }
  currentVisibleLine.value = line
}

function handlePreviewScroll() {
  // 节流：editor.outlineSyncThrottleMs 窗口内至多计算一次（前沿立即执行保证跟随手感），
  // 窗口内再排尾随补算，保证停止滚动后高亮精确落在最终位置
  const now = performance.now()
  window.clearTimeout(previewOutlineTrailing)
  if (now - previewOutlineLastSync >= C().editor.outlineSyncThrottleMs) {
    previewOutlineLastSync = now
    syncOutlineFromPreview()
    return
  }
  previewOutlineTrailing = window.setTimeout(() => {
    previewOutlineLastSync = performance.now()
    syncOutlineFromPreview()
  }, C().editor.outlineSyncThrottleMs - (now - previewOutlineLastSync))
}

// markdownPreview 为模板 ref：预览面以 v-show 切换 display、元素常驻（不随三模式切换卸载），
// 模板 ref 只在组件挂载/卸载时变更——滚动监听的生命周期 = 组件卸载时经 onUnmounted 收口，
// 无需另挂 preview prop 侦听
watch(markdownPreview, el => {
  detachPreviewScroll?.()
  detachPreviewScroll = null
  window.clearTimeout(previewOutlineTrailing)
  if (!el) return
  el.addEventListener('scroll', handlePreviewScroll, { passive: true })
  detachPreviewScroll = () => el.removeEventListener('scroll', handlePreviewScroll)
  // 进入预览先同步一次：高亮立即落到当前视口所在标题，不停留在切预览前的位置
  syncOutlineFromPreview()
})
onUnmounted(() => {
  detachPreviewScroll?.()
  detachPreviewScroll = null
  window.clearTimeout(previewOutlineTrailing)
})

function handleCodeMirrorUpdate(update: ViewUpdate) {
  captureSelection(update.view, update.docChanged)
  updateActiveFormats(update.view)
}

/** 光标处语法激活态：按光标所在位置的 markdown 语法树（局部解析，不进全文）判定行内语法与标题级别 */
const activeFormats = ref<MarkdownFormat[]>([])
const activeHeading = ref(0)
function updateActiveFormats(view: EditorView): void {
  if (props.activeTab?.fileType !== 'markdown') {
    activeFormats.value = []
    activeHeading.value = 0
    return
  }
  const pos = view.state.selection.main.head
  const names = new Set<string>()
  const tree = syntaxTree(view.state)
  let node: ReturnType<typeof tree.resolveInner> | null = tree.resolveInner(pos, -1)
  while (node) {
    names.add(node.name)
    node = node.parent
  }
  const next: MarkdownFormat[] = []
  if (names.has('StrongEmphasis')) next.push('bold')
  if (names.has('Emphasis')) next.push('italic')
  if (names.has('Strikethrough')) next.push('strikethrough')
  if (names.has('InlineCode')) next.push('inlineCode')
  activeFormats.value = next
  let heading = 0
  for (let level = 1; level <= 6; level++) {
    if (names.has(`ATXHeading${level}`)) {
      heading = level
      break
    }
  }
  activeHeading.value = heading
}
function captureSelection(view: EditorView, docChanged = false) {
  const range = view.state.selection.main
  if (!props.activeTab || range.empty) {
    // 空选区幂等：塌缩后的每次 update 都会走到这里，重复置空/广播是无谓的响应式开销
    if (selection.value !== null || lastCapturedRange !== null) {
      selection.value = null
      selectionPosition.value = null
      dismissedSelectionRange = null
      lastCapturedRange = null
      emit('selectionChange', null)
    }
    return
  }
  // 选区真正变化（范围不同）= 新一轮选区：解除关闭抑制
  if (dismissedSelectionRange && (dismissedSelectionRange.from !== range.from || dismissedSelectionRange.to !== range.to)) {
    dismissedSelectionRange = null
  }
  // 选区未变（from/to 相同）且文档未变：坐标重算照常（行内位置可能变），不重复切片重建与
  // 广播——全选/大范围选区下每次键入都 O(选区长度) 全量切片是热路径；文档变化时即使
  // from/to 相同也可能改了选区内文本（等长替换），照常重建
  if (!docChanged && lastCapturedRange && lastCapturedRange.from === range.from && lastCapturedRange.to === range.to) {
    positionSelectionBar(view)
    return
  }

  const text = view.state.sliceDoc(range.from, range.to)
  // 契约：EditorSelection 事件载荷为 0 基行号（消费方 floatingAssistant store 发 IPC 时 +1 转 1 基）
  const nextSelection: EditorSelection = {
    text,
    startLine: view.state.doc.lineAt(range.from).number - 1,
    endLine: view.state.doc.lineAt(range.to).number - 1,
  }
  lastCapturedRange = { from: range.from, to: range.to }
  selection.value = nextSelection
  emit('selectionChange', nextSelection)

  // 已显式关闭且选区未变：保持栏隐藏（selection/selectionChange 仍正常下发，浮窗选区卡片不受影响）
  positionSelectionBar(view)
}

/** 选区悬浮栏坐标重算（滚动热路径与 captureSelection 共用）：只刷新 selectionPosition，
 *  不重建/广播 EditorSelection——滚动仅改变视口坐标，选区文本与行号不变 */
function positionSelectionBar(view: EditorView) {
  const range = view.state.selection.main
  // 已显式关闭（保持隐藏）或选区已塌缩：无栏可定位
  if (dismissedSelectionRange || range.empty) {
    selectionPosition.value = null
    return
  }
  const start = view.coordsAtPos(range.from)
  const end = view.coordsAtPos(range.to)
  if (!start || !end) {
    selectionPosition.value = null
    return
  }
  // 钳制与 SelectionAIBar 共用同源常量：半宽兜底（栏内 ResizeObserver 实测后参与二次钳制）、顶部安全线、与选区间距
  const maxX = window.innerWidth - C().editor.selectionBarFallbackHalfWidth
  selectionPosition.value = {
    x: Math.min(maxX, Math.max(C().editor.selectionBarFallbackHalfWidth, (start.left + end.right) / 2)),
    y: Math.max(C().editor.selectionBarTopMin, Math.min(start.top, end.top) - C().editor.selectionBarTopGap),
  }
}

/** 行内格式/标题级别共用派发：两函数的守卫、dispatch、focus 逐字相同，仅 markdown-formatting 的结果计算之差 */
function dispatchFormatChange(result: FormatResult) {
  const view = editorView.value
  if (!view) return
  view.dispatch({
    changes: { from: result.changeFrom, to: result.changeTo, insert: result.replacement },
    selection: { anchor: result.selectionFrom, head: result.selectionTo },
    scrollIntoView: true,
  })
  view.focus()
}

/** 执行行内格式变更；返回是否实际派发（守卫未过返回 false，键位路径据此让位 CM 默认命令）。
 *  空选区按「插标记对、光标居中」处理（友好骨架），故无 range.empty 早退 */
function applyInlineFormat(format: MarkdownFormat): boolean {
  const view = editorView.value
  if (!view || props.activeTab?.fileType !== 'markdown' || effectiveMode.value === 'preview' || props.isLocked) return false
  const range = view.state.selection.main
  dispatchFormatChange(applyMarkdownInlineFormat(view.state.doc.toString(), range.from, range.to, format))
  return true
}

/** 标题级别：空选区按光标所在行处理（点按钮即给当前行加标题，与块级格式同口径），
 *  空行 no-op 在 applyMarkdownHeading 内收口 */
function applyHeading(level: number) {
  const view = editorView.value
  if (!view || props.activeTab?.fileType !== 'markdown' || effectiveMode.value === 'preview' || props.isLocked) return
  const range = view.state.selection.main
  dispatchFormatChange(applyMarkdownHeading(view.state.doc.toString(), range.from, range.to, level))
}

/** 块级语法（引用/列表/任务列表）：空选区按光标所在行处理，故无 range.empty 早退 */
function applyBlockFormat(format: MarkdownBlockFormat) {
  const view = editorView.value
  if (!view || props.activeTab?.fileType !== 'markdown' || effectiveMode.value === 'preview' || props.isLocked) return
  const range = view.state.selection.main
  dispatchFormatChange(applyMarkdownBlockFormat(view.state.doc.toString(), range.from, range.to, format))
}

/** 插入类语法（代码块/分割线） */
function applyInsertFormat(format: MarkdownInsertFormat) {
  const view = editorView.value
  if (!view || props.activeTab?.fileType !== 'markdown' || effectiveMode.value === 'preview' || props.isLocked) return
  const range = view.state.selection.main
  dispatchFormatChange(applyMarkdownInsert(view.state.doc.toString(), range.from, range.to, format))
}

/** 插入表格（行列数来自工具栏可视化选择器） */
function applyTable(size: { rows: number; cols: number }) {
  const view = editorView.value
  if (!view || props.activeTab?.fileType !== 'markdown' || effectiveMode.value === 'preview' || props.isLocked) return
  const range = view.state.selection.main
  dispatchFormatChange(applyMarkdownTable(view.state.doc.toString(), range.from, range.to, size.rows, size.cols))
}


function dismissSelectionActions() {
  const range = editorView.value?.state.selection.main
  dismissedSelectionRange = range && !range.empty ? { from: range.from, to: range.to } : null
  selectionPosition.value = null
}

/** 预览查找输入：先落查询再排程，避免 v-model 与 schedule 的监听顺序竞态 */
function onPreviewSearchInput(event: Event): void {
  previewSearchQuery.value = (event.target as HTMLInputElement).value
  schedulePreviewSearch()
}

/** 预览面选区文本（用于预填查找框）：选区必须落在 .markdown-preview 内 */
function selectedPreviewText(): string {
  const root = markdownPreview.value
  const selection = window.getSelection()
  if (!root || !selection || selection.isCollapsed) return ''
  const anchor = selection.anchorNode
  if (!anchor || !root.contains(anchor)) return ''
  return selection.toString().replace(/\s+/g, ' ').trim()
}

/**
 * 打开查找面板（自定义 IDEA 式面板，search-panel.ts）：查找属只读操作，锁定态保持可用——readOnly 下
 * 面板隐藏替换行且 replaceNext/replaceAll 结构性拒绝。focusReplace=true（Ctrl+R）时展开替换行并聚焦替换框。
 *
 * 预览面（纯预览或分屏预览侧）没有可写的源码视图：只开只读查找面板，不支持替换；
 * 编辑面仍走 CM6 面板。返回是否真正打开：对比标签/无视图时不适用，调用方据此给可感知提示。
 */
function openSearch(focusReplace = false): boolean {
  if (props.activeTab?.kind === 'diff' || props.structureMode) return false
  if (isPreviewSurface.value) {
    // focusReplace 在预览面降级为纯查找：不展示替换行，也不改写渲染后的 DOM
    void focusReplace
    openPreviewSearch(selectedPreviewText())
    return true
  }
  const view = editorView.value
  if (!view) return false
  closePreviewSearch()
  openInkSearchPanel(view, focusReplace)
  return true
}
/** 把焦点归还编辑器（全局替换遮罩/全局搜索面板关闭后的统一出口）：无 CM 视图时返回 false */
function focusEditor(): boolean {
  const view = editorView.value
  if (!view || props.structureMode) return false
  view.focus()
  return true
}
/** 全局搜索结果定位：以文件偏移选中命中区间并滚动到可视（跨行命中整段选中）。
 *  偏移以磁盘内容为基准，缓冲与磁盘不一致时由 CM6 按 doc 长度钳制，不抛错 */
function revealMatchRange(from: number, to: number) {
  const view = editorView.value
  if (!view || isPreviewSurface.value || props.structureMode) return
  const clampedFrom = Math.min(Math.max(0, from), view.state.doc.length)
  const clampedTo = Math.min(Math.max(clampedFrom, to), view.state.doc.length)
  view.focus()
  view.dispatch({ selection: { anchor: clampedFrom, head: clampedTo }, scrollIntoView: true })
}

/** 在当前选区插入文本（剧本场次导航的「+场次/+对白」等快捷块；预览面与锁定态拒绝）。
 *  只改编辑器缓冲，落盘仍走既有自动保存/版本历史车道。 */
function insertText(text: string): boolean {
  const view = editorView.value
  if (!view || props.isLocked || isPreviewSurface.value || props.structureMode) return false
  const range = view.state.selection.main
  view.dispatch({
    changes: { from: range.from, to: range.to, insert: text },
    selection: { anchor: range.from + text.length },
    scrollIntoView: true,
  })
  view.focus()
  return true
}

defineExpose({ revealMatchRange, scrollToLine, currentVisibleLine, openSearch, focusEditor, insertText })
</script>

<style scoped>
.editor-canvas {
  position: relative;
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--ink-line);
  border-radius: var(--ink-radius-xl);
  background: var(--ink-canvas-elevated);
  box-shadow: var(--ink-shadow-sm);
  /* 容器查询锚点：中栏可被拖宽/拖窄而视口不变，窄档必须按本容器宽度触发（@media 永不命中） */
  container-type: inline-size;
  container-name: editor-canvas;
}
.canvas-empty-state { display: grid; min-height: 0; flex: 1; place-content: center; justify-items: center; gap: var(--ink-sp-2); padding: var(--ink-sp-7); color: var(--ink-text-sub); text-align: center; }
.empty-mark { display: grid; width: 56px; height: 56px; place-items: center; border: 1px solid var(--ink-surface-empty-border); border-radius: var(--ink-radius-xl); background: linear-gradient(135deg, var(--ink-surface-empty-icon), var(--ink-panel-raised)); color: var(--ink-accent); font-family: var(--ink-font-serif); font-size: var(--ink-fs-hero); font-weight: 700; box-shadow: var(--ink-shadow-xs); }
.canvas-empty-state h1 { margin: var(--ink-sp-2) 0 0; color: var(--ink-text); font-family: var(--ink-font-serif); font-size: var(--ink-fs-display); }
.canvas-empty-state p { max-width: 300px; margin: 0; font-size: var(--ink-fs-base); line-height: 1.7; }
.canvas-empty-state button { padding: var(--ink-sp-2) var(--ink-sp-3); border: 1px solid var(--ink-accent-line); border-radius: var(--ink-radius-md); background: var(--ink-panel-raised); color: var(--ink-accent); cursor: pointer; font-size: var(--ink-fs-sm); font-weight: 700; }
/* 空态行动区：主行动（问 AI）在前，项目导航为次行动；视觉重心落在暖色渐变按钮上 */
.empty-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: var(--ink-sp-2); margin-top: var(--ink-sp-3); }
.canvas-empty-state .empty-primary {
  border-color: transparent;
  background: linear-gradient(135deg, var(--ink-accent), color-mix(in srgb, var(--ink-accent) 72%, var(--ink-primary)));
  color: var(--ink-on-primary);
  box-shadow: var(--ink-shadow-sm);
}
.canvas-empty-state .empty-primary:hover { filter: brightness(1.06); }
.canvas-empty-state .empty-primary:active { transform: translateY(1px); }
/* 空态宣纸底：中心淡墨晕染 + 点阵纹理，告别纯白空屏 */
.canvas-empty-state {
  background:
    radial-gradient(420px 260px at 50% 36%, color-mix(in srgb, var(--ink-accent) 10%, transparent), transparent 72%),
    radial-gradient(circle at 1px 1px, color-mix(in srgb, var(--ink-text) 6%, transparent) 1px, transparent 0);
  background-size: auto, 22px 22px;
}
.canvas-empty-state p { max-width: 360px; }
/* 高度真源归组件自身（FileTabs/EditorToolbar 各自 min-height），宿主只覆盖配色差异 */
.editor-canvas :deep(.file-tabs) { padding-inline: var(--ink-sp-2); border-bottom-color: var(--ink-line); background: var(--ink-panel-sub); }
.script-source-bar { flex: 0 0 auto; display: flex; flex-direction: column; gap: 4px; padding: 6px var(--ink-sp-3); border-bottom: 1px solid var(--ink-line); background: var(--ink-panel); }
.ssb-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.ssb-title { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); font-weight: 700; }
.ssb-chip { padding: 1px 6px; border: 1px solid var(--ink-line); border-radius: 999px; background: var(--ink-panel-raised); color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.ssb-status { font-size: var(--ink-fs-xs); font-weight: 600; }
.ssb-status.is-ok { color: var(--ink-success); }
.ssb-status.is-warning { color: var(--ink-warning); }
.ssb-status.is-error { color: var(--ink-error); }
.ssb-spacer { flex: 1; }
.ssb-btn { padding: 2px 7px; border: 1px solid var(--ink-line); border-radius: var(--ink-radius-sm); background: var(--ink-panel-raised); color: var(--ink-text-sub); cursor: pointer; font-size: var(--ink-fs-xs); }
.ssb-btn:hover:not(:disabled) { color: var(--ink-accent); border-color: var(--ink-accent-line); }
.ssb-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.ssb-issues { display: flex; flex-wrap: wrap; gap: 4px; max-height: 88px; margin: 0; padding: 0; overflow: auto; list-style: none; }
.ssb-issue { display: inline-flex; align-items: center; gap: 4px; max-width: 360px; padding: 2px 6px; border: 1px solid var(--ink-line); border-radius: var(--ink-radius-sm); background: var(--ink-bg-sub); color: var(--ink-text-sub); cursor: pointer; font-size: var(--ink-fs-xs); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ssb-issue.is-error { color: var(--ink-error); border-color: color-mix(in srgb, var(--ink-error) 40%, var(--ink-line)); }
.ssb-issue.is-warning { color: var(--ink-warning); border-color: color-mix(in srgb, var(--ink-warning) 40%, var(--ink-line)); }
.ssb-issue-line { flex: 0 0 auto; opacity: 0.75; font-variant-numeric: tabular-nums; }
.ssb-issue-more { align-self: center; color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.ssb-structure { display: flex; flex-direction: column; gap: 4px; max-height: 210px; padding: 6px; overflow: auto; border: 1px solid var(--ink-line); border-radius: var(--ink-radius-sm); background: var(--ink-bg-sub); }
.ssb-empty { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.ssb-scene { display: flex; flex-direction: column; gap: 2px; }
.ssb-scene-head { display: flex; align-items: center; gap: 6px; padding: 2px 4px; border: 0; border-radius: var(--ink-radius-sm); background: transparent; color: var(--ink-text); cursor: pointer; text-align: left; font-size: var(--ink-fs-xs); }
.ssb-scene-head:hover { background: var(--ink-panel-raised); }
.ssb-scene-no { padding: 0 5px; border-radius: 999px; background: var(--ink-accent-soft); color: var(--ink-accent); font-weight: 700; }
.ssb-scene-heading { font-weight: 600; }
.ssb-scene-meta { color: var(--ink-text-sub); }
.ssb-block { display: flex; gap: 6px; padding-left: 14px; color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.ssb-block-type { flex: 0 0 auto; color: var(--ink-accent); }
.ssb-block.is-dialogue .ssb-block-type { color: var(--ink-cat-violet); }
.ssb-block.is-transition .ssb-block-type { color: var(--ink-cat-orange); }
.ssb-block.is-narration .ssb-block-type { color: var(--ink-cat-sky); }
.ssb-block.is-subtitle .ssb-block-type { color: var(--ink-cat-emerald); }
.ssb-block.is-sfx .ssb-block-type, .ssb-block.is-music .ssb-block-type { color: var(--ink-cat-orange); }
.ssb-block.is-shot .ssb-block-type { color: var(--ink-cat-violet); }
.ssb-block-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.canvas-surface { position: relative; display: flex; min-height: 0; flex: 1; overflow: hidden; }
.surface-txt { background: radial-gradient(circle at 50% -30%, var(--ink-panel-raised), transparent 54%), var(--ink-panel-sub); }
.surface-markdown { background: radial-gradient(circle at 50% -30%, var(--ink-panel-raised), transparent 54%), var(--ink-canvas-sub); }
.surface-diff { background: var(--ink-panel-sub); }
/* 三模式容器：编辑侧与预览侧并排放置（分屏），常驻不卸载（display 切换） */
.canvas-panes { position: relative; display: flex; width: 100%; min-width: 0; min-height: 0; flex: 1; overflow: hidden; }
.writing-stage.pane-hidden { display: none; }
.canvas-divider { flex: 0 0 var(--ink-split-divider, 4px); align-self: stretch; cursor: col-resize; background: var(--ink-line); transition: background 0.12s ease; }
.canvas-divider:hover, .canvas-divider.dragging { background: var(--ink-accent); }
.canvas-surface.is-split .writing-stage { flex: 0 0 auto; width: auto; min-width: var(--ink-split-editor-min, 400px); }
.canvas-surface.is-split .markdown-preview { flex: 1 1 0; width: auto; min-width: var(--ink-split-preview-min, 220px); }
.writing-stage { position: relative; display: flex; width: 100%; min-width: 0; min-height: 0; flex: 1 1 0; overflow: hidden; background: var(--ink-paper); }
.writing-ruler { position: absolute; z-index: 1; top: 0; bottom: 0; left: 52px; width: 1px; background: var(--ink-accent-soft); pointer-events: none; }
/* 本类即 CM 宿主（.cm-editor 的父盒）：display:block + width:100% 夺回盒模型，
   否则 .cm-editor 会按最长行内容撑宽（flex-basis:auto），滚动条因此悬浮在纸张
   内部而非贴住文本栏右缘 */
.canvas-codemirror { position: relative; z-index: 0; display: block; width: 100%; min-width: 0; min-height: 0; flex: 1; color: var(--ink-text); font: var(--ink-fs-prose)/2 var(--ink-font-serif); letter-spacing: 0.02em; }
/* 源码面（markdown/json）与预览面的基准字号各自独立（14px 等宽），用 --ink-editor-zoom
   （编辑器字号相对出厂默认的比例）等比缩放：Ctrl+滚轮/设置页改字号时全区内容跟随，
   而不只是正文（--ink-fs-prose 只驱动 txt 正文排版） */
.surface-markdown .canvas-codemirror { font-family: var(--ink-font-mono); font-size: calc(var(--ink-fs-lg) * var(--ink-editor-zoom, 1)); line-height: 1.75; }
.surface-json .canvas-codemirror { font-family: var(--ink-font-mono); font-size: calc(var(--ink-fs-lg) * var(--ink-editor-zoom, 1)); line-height: 1.75; }
.canvas-codemirror :deep(.cm-editor) { height: 100%; outline: 0; }
.canvas-codemirror :deep(.cm-scroller) { overflow: auto; font: inherit; }
.canvas-codemirror :deep(.cm-content),
.canvas-codemirror :deep(.cm-gutter) { color: var(--ink-text); }
/* 纸张内边距收进 .cm-content：整个纸面都是 .cm-editor 的点击/聚焦区，
   点击空白处也能落光标；wrapper 层 padding 会把点击点排除在 .cm-editor 之外导致聚焦失败 */
.canvas-codemirror :deep(.cm-content) { padding: var(--ink-sp-6) 52px 68px; }
.canvas-codemirror :deep(.cm-line) { padding: 0; }
/* 光标：2px 强调色，聚焦即清晰可见 */
.canvas-codemirror :deep(.cm-cursor),
.canvas-codemirror :deep(.cm-dropCursor) { border-left-width: 2px; border-left-color: var(--ink-accent); }
/* 行号 + 字数里程碑标记：里程碑行号用强调色 ◆ 标出 */
.canvas-codemirror :deep(.cm-gutters) {
  border-right: 1px solid var(--ink-line);
  background: var(--ink-panel-sub);
  min-width: 52px;
}
.canvas-codemirror :deep(.cm-lineNumbers .cm-gutterElement) {
  color: var(--ink-text-disabled);
  font: 600 var(--ink-fs-sm)/2 var(--ink-font-mono);
  padding: 0 8px 0 10px;
  min-width: 40px;
  text-align: right;
  position: relative;
}
.canvas-codemirror :deep(.cm-milestone-gutter) { width: 0; }
.canvas-codemirror :deep(.cm-milestone-marker) {
  position: absolute;
  left: 0;
  color: var(--ink-accent);
  font-size: var(--ink-fs-micro);
  line-height: 2;
}
.canvas-codemirror :deep(.cm-activeLineGutter) { background: transparent; color: var(--ink-text); }
/* 当前行高亮：CM baseTheme 冷青硬编码与暖棕主题冲突，换暖调 token（!important 策略同下方 selectionBackground，baseTheme 特异性相当且注入顺序不定） */
.canvas-codemirror :deep(.cm-activeLine) { background-color: var(--ink-editor-active-line) !important; }
.canvas-codemirror :deep(.cm-focused) { outline: 0; }
.canvas-codemirror :deep(.cm-selectionBackground),
.canvas-codemirror :deep(.cm-content ::selection) { background: var(--ink-focus-ring) !important; }
.canvas-codemirror :deep(.cm-placeholder) { color: var(--ink-placeholder); }
.markdown-preview { width: 100%; min-width: 0; min-height: 0; flex: 1 1 0; padding: 36px 52px 72px; overflow: auto; background: var(--ink-canvas-sub); color: var(--ink-text); font-size: calc(var(--ink-fs-lg) * var(--ink-editor-zoom, 1)); line-height: 1.85; }
.markdown-preview:focus-visible { outline: 2px solid var(--ink-primary); outline-offset: -2px; }
.markdown-preview :deep(h1) { margin: 0.8em 0 0.4em; padding-bottom: 0.3em; border-bottom: 2px solid var(--ink-border); font-size: 1.8em; }
.markdown-preview :deep(h2) { margin: 0.8em 0 0.4em; padding-bottom: 0.3em; border-bottom: 1px solid var(--ink-border-light); font-size: 1.5em; }
.markdown-preview :deep(h3) { margin: 0.8em 0 0.4em; font-size: 1.25em; }
.markdown-preview :deep(p) { margin: 0.6em 0; }
.markdown-preview :deep(code) { padding: var(--ink-sp-0) var(--ink-sp-2); border-radius: var(--ink-radius-xs); background: var(--ink-bg-sub); color: var(--ink-accent); font-family: var(--ink-font-mono); font-size: 0.9em; }
.markdown-preview :deep(pre) { margin: 1em 0; padding: var(--ink-sp-4); overflow-x: auto; border-radius: var(--ink-radius-md); background: var(--ink-bg-sub); }
.markdown-preview :deep(pre code) { padding: 0; background: transparent; color: var(--ink-text); }
.markdown-preview :deep(blockquote) { margin: 1em 0; padding: var(--ink-sp-2) var(--ink-sp-4); border-left: var(--ink-sp-1) solid var(--ink-primary); background: var(--ink-bg-sub); color: var(--ink-text-sub); }
.markdown-preview :deep(ul),
.markdown-preview :deep(ol) { padding-left: 1.5em; }
.markdown-preview :deep(.md-table-wrap) { margin: 1em 0; overflow-x: auto; border: 1px solid var(--ink-border); border-radius: var(--ink-radius-md); }
/* 表格按内容自然宽度铺开（而不是被容器宽度挤成每列最小宽）：列多/单元格长时由 .md-table-wrap
   横向滚动承接，单元格不折行。否则窄预览下每列被压到 6em，右侧长文本列会折成十几行，
   左侧看着「行高特别高、却没有内容」。 */
.markdown-preview :deep(.md-table) { width: max-content; min-width: 100%; border-collapse: collapse; }
.markdown-preview :deep(.md-table th),
.markdown-preview :deep(.md-table td) { min-width: 6em; padding: var(--ink-sp-2) var(--ink-sp-3); border-right: 1px solid var(--ink-border); border-bottom: 1px solid var(--ink-border); text-align: left; vertical-align: top; white-space: nowrap; }
/* 外框由 .md-table-wrap 承担：单元格只画内侧分隔线，末列/末行收边，避免与外框叠成双线 */
.markdown-preview :deep(.md-table th:last-child),
.markdown-preview :deep(.md-table td:last-child) { border-right: 0; }
.markdown-preview :deep(.md-table tbody tr:last-child td) { border-bottom: 0; }
.markdown-preview :deep(.md-table:not(:has(tbody)) th) { border-bottom: 0; }
.markdown-preview :deep(.md-table th) { background: var(--ink-bg-sub); }
.markdown-preview :deep(.md-table tbody tr:nth-child(even)) { background: var(--ink-surface-hover); }
/* 编辑器预览不再渲染 mermaid 图表：```mermaid 围栏按普通代码块显示源码（可读可复制，不静默空白）。
   聊天气泡链仍保留 mermaid（ChatMessage + useMermaid 仍有消费者） */
.editor-canvas :deep(.editor-status-bar) { border-top-color: var(--ink-line); background: var(--ink-panel-sub); }
/* 窄容器纸张收窄：编辑器与预览同步减边距，标尺随纸张内缘移动（按中栏宽度触发，视口断点无效） */
@container editor-canvas (max-width: 860px) { .writing-stage, .markdown-preview { width: calc(100% - 28px); margin: 14px auto; } .canvas-codemirror :deep(.cm-content), .markdown-preview { padding: 26px 30px 56px; } .writing-ruler { left: 22px; } }
@container editor-canvas (max-width: 620px) { .canvas-codemirror { font-size: calc(var(--ink-fs-xl) * var(--ink-editor-zoom, 1)); } .editor-canvas :deep(.editor-status-right) { display: none; } }
/* ── IDEA 式文件内搜索面板（CM6 createPanel 渲染于 .cm-editor 内，scoped :deep 生效）──
   z-index 为局部层叠上下文（.canvas-codemirror z-index:0）内的小值，非全局 z scale（--ink-z-*） */
.editor-canvas :deep(.ink-search-panel) {
  position: absolute;
  top: var(--ink-sp-2);
  right: var(--ink-sp-6);
  z-index: 2;
  display: flex;
  flex-direction: column;
  gap: var(--ink-sp-1);
  padding: var(--ink-sp-2) var(--ink-sp-3);
  border: 1px solid var(--ink-border);
  border-radius: var(--ink-radius-md);
  background: var(--ink-panel-raised);
  box-shadow: var(--ink-shadow-sm);
  backdrop-filter: blur(var(--ink-panel-blur));
  font-size: var(--ink-fs-base);
  color: var(--ink-text);
}
.editor-canvas :deep(.isp-row) { display: flex; align-items: center; gap: var(--ink-sp-1); }
.preview-search-panel { max-width: calc(100% - var(--ink-sp-6) * 2); }
.preview-search-panel .isp-row { flex-wrap: wrap; }
.editor-canvas :deep(.isp-field) { position: relative; display: flex; align-items: center; }
.editor-canvas :deep(.isp-input) {
  width: 200px;
  padding: var(--ink-sp-1) 22px var(--ink-sp-1) var(--ink-sp-2);
  border: 1px solid var(--ink-border);
  border-radius: var(--ink-radius-sm);
  background: var(--ink-bg-sub);
  color: var(--ink-text);
  font-size: var(--ink-fs-base);
  outline: none;
}
.editor-canvas :deep(.isp-input:focus) { border-color: var(--ink-accent-line); box-shadow: 0 0 0 2px var(--ink-focus-ring); }
.editor-canvas :deep(.isp-input.is-invalid) { border-color: var(--ink-error); }
.editor-canvas :deep(.isp-history-btn) {
  position: absolute;
  right: 2px;
  padding: 0 var(--ink-sp-1);
  border: none;
  background: transparent;
  color: var(--ink-text-sub);
  cursor: pointer;
  font-size: var(--ink-fs-sm);
}
.editor-canvas :deep(.isp-history-list) {
  position: absolute;
  top: calc(100% + 2px);
  left: 0;
  /* 局部层叠上下文（同 .ink-search-panel），盖过面板内输入行即可 */
  z-index: 3;
  display: flex;
  flex-direction: column;
  min-width: 200px;
  max-height: 180px;
  overflow-y: auto;
  border: 1px solid var(--ink-border);
  border-radius: var(--ink-radius-sm);
  background: var(--ink-panel-raised);
  box-shadow: var(--ink-shadow-sm);
}
.editor-canvas :deep(.isp-history-item) {
  padding: var(--ink-sp-1) var(--ink-sp-2);
  border: none;
  background: transparent;
  color: var(--ink-text);
  cursor: pointer;
  text-align: left;
  font-size: var(--ink-fs-base);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.editor-canvas :deep(.isp-history-item:hover) { background: var(--ink-surface-tint); }
.editor-canvas :deep(.isp-toggle),
.editor-canvas :deep(.isp-btn) {
  padding: 2px var(--ink-sp-1);
  border: 1px solid transparent;
  border-radius: var(--ink-radius-sm);
  background: transparent;
  color: var(--ink-text-sub);
  cursor: pointer;
  font-size: var(--ink-fs-sm);
  line-height: 1.4;
}
.editor-canvas :deep(.isp-toggle:hover),
.editor-canvas :deep(.isp-btn:hover) { background: var(--ink-surface-tint); color: var(--ink-text); }
.editor-canvas :deep(.isp-toggle.is-active) { border-color: var(--ink-accent-line); background: var(--ink-accent-soft); color: var(--ink-accent); }
.editor-canvas :deep(.isp-text-btn) { padding: 2px var(--ink-sp-2); border: 1px solid var(--ink-border); }
.editor-canvas :deep(.isp-count) { min-width: 52px; color: var(--ink-text-sub); font-size: var(--ink-fs-sm); font-variant-numeric: tabular-nums; }
.editor-canvas :deep(.isp-error) { max-width: 320px; color: var(--ink-error); font-size: var(--ink-fs-sm); }

/* ── 编辑器右键菜单差异（基类 .ink-context-menu 见 global.scss；菜单虽 Teleport 到 body，
   scoped 属性仍随本组件渲染的元素下发，scoped 选择器可命中，无需非 scoped 块）── */
.editor-context-menu { min-width: 172px; overflow: visible; border-radius: var(--ink-radius-lg); }
.editor-context-menu button { white-space: nowrap; }
.editor-context-menu button:disabled { color: var(--ink-text-disabled); cursor: not-allowed; }
.editor-context-menu .menu-divider { height: 1px; margin: var(--ink-sp-1) var(--ink-sp-1); background: var(--ink-line-strong); }

/* ── AI 子菜单 ── */
.submenu-trigger { position: relative; }
.ai-submenu {
  position: absolute;
  z-index: var(--ink-z-context-menu);
  top: -5px;
  left: calc(100% + var(--ink-sp-1));
  min-width: 140px;
  padding: var(--ink-sp-1);
  border: 1px solid var(--ink-line-strong);
  border-radius: var(--ink-radius-lg);
  background: var(--ink-panel-raised);
  box-shadow: var(--ink-shadow-md);
  backdrop-filter: blur(var(--ink-panel-blur));
}
/* 悬停桥接：覆盖子菜单与触发器之间 var(--ink-sp-1) 的视觉间隙——指针进入间隙时事件目标会落在
   .editor-context-menu（非 trigger 后代）上触发 mouseleave 提前关闭子菜单；桥接为子菜单伪元素，
   命中测试归属 trigger 子树，正常速度移动即可到达子菜单。宽度含子菜单自身 1px 左边框
   （::before 的 right:100% 相对 padding box，边框在之外，不加 1px 会留未覆盖缝隙） */
.ai-submenu::before {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  right: 100%;
  width: calc(var(--ink-sp-1) + 1px);
}
.ai-submenu button { padding: var(--ink-sp-2) var(--ink-sp-2); font-size: var(--ink-fs-sm); }
/* 主菜单贴近视口右缘时（handleContextMenu 判定）子菜单翻转为向左展开，避免 fixed 定位下超出视口被裁剪不可达 */
.editor-context-menu.menu-flip .ai-submenu {
  left: auto;
  right: calc(100% + var(--ink-sp-1));
}
/* 悬停桥镜像：翻转后桥接在子菜单右侧（相对触发器），宽度同样含子菜单自身 1px 右边框 */
.editor-context-menu.menu-flip .ai-submenu::before {
  right: auto;
  left: 100%;
}
</style>
