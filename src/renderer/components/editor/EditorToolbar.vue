<template>
  <div class="editor-toolbar" role="group" aria-label="编辑器工具栏">
    <!-- role=group：按钮均为原生可聚焦控件，未实现 toolbar 箭头键 roving 导航（与 SelectionAIBar 同策略） -->
    <template v-if="fileType === 'markdown'">
      <div class="editor-toolbar-group" role="group" aria-label="Markdown 标题与行内格式">
        <!-- H1-H6 六按钮收进单一下拉：标题级别作为一族聚合；光标落在标题内时触发器回显当前级别 -->
        <n-dropdown trigger="click" :options="headingOptions" @select="handleHeadingSelect">
          <button type="button" class="md-chip" :class="{ active: activeHeading > 0 }" :disabled="disabled" aria-label="标题级别" :title="titleOf('标题级别')">
            <n-icon :size="18"><Heading /></n-icon>
            {{ activeHeading > 0 ? `标题 ${activeHeading}` : '标题' }}
            <n-icon class="dropdown-caret"><ChevronDown /></n-icon>
          </button>
        </n-dropdown>
        <button type="button" class="md-chip" :class="{ active: hasFormat('bold') }" :disabled="disabled" aria-label="加粗" :title="titleOf('加粗（Ctrl+B）')" @click="emit('bold')"><n-icon :size="18"><Bold /></n-icon></button>
        <button type="button" class="md-chip" :class="{ active: hasFormat('italic') }" :disabled="disabled" aria-label="斜体" :title="titleOf('斜体（Ctrl+I）')" @click="emit('italic')"><n-icon :size="18"><Italic /></n-icon></button>
        <button type="button" class="md-chip" :disabled="disabled" aria-label="下划线" :title="titleOf('下划线（Ctrl+U）')" @click="emit('underline')"><n-icon :size="18"><Underline /></n-icon></button>
        <button type="button" class="md-chip" :class="{ active: hasFormat('strikethrough') }" :disabled="disabled" aria-label="删除线" :title="titleOf('删除线（Ctrl+Shift+X）')" @click="emit('strikethrough')"><n-icon :size="18"><Strikethrough /></n-icon></button>
        <button type="button" class="md-chip" :class="{ active: hasFormat('inlineCode') }" :disabled="disabled" aria-label="行内代码" :title="titleOf('行内代码')" @click="emit('inline-code')"><n-icon :size="18"><Code /></n-icon></button>
      </div>
      <div class="editor-toolbar-group editor-toolbar-collapsible" role="group" aria-label="Markdown 块级格式">
        <button type="button" class="md-chip" :disabled="disabled" aria-label="引用" :title="titleOf('引用')" @click="emit('block-format', 'quote')"><n-icon :size="18"><Blockquote /></n-icon></button>
        <button type="button" class="md-chip" :disabled="disabled" aria-label="无序列表" :title="titleOf('无序列表')" @click="emit('block-format', 'unorderedList')"><n-icon :size="18"><List /></n-icon></button>
        <button type="button" class="md-chip" :disabled="disabled" aria-label="有序列表" :title="titleOf('有序列表')" @click="emit('block-format', 'orderedList')"><n-icon :size="18"><ListNumbers /></n-icon></button>
        <button type="button" class="md-chip" :disabled="disabled" aria-label="任务列表" :title="titleOf('任务列表')" @click="emit('block-format', 'taskList')"><n-icon :size="18"><ListCheck /></n-icon></button>
        <button type="button" class="md-chip" :disabled="disabled" aria-label="代码块" :title="titleOf('代码块')" @click="emit('insert-format', 'codeBlock')"><n-icon :size="18"><FileCode /></n-icon></button>
        <button type="button" class="md-chip" :disabled="disabled" aria-label="分割线" :title="titleOf('分割线')" @click="emit('insert-format', 'hr')"><n-icon :size="18"><Minus /></n-icon></button>
      </div>
      <div class="editor-toolbar-group editor-toolbar-collapsible" role="group" aria-label="Markdown 插入">
        <button type="button" class="md-chip" :disabled="disabled" aria-label="表格" :title="titleOf('插入表格（可视化选择行列）')" @click="tablePickerVisible = true"><n-icon :size="18"><Table /></n-icon></button>
        <button type="button" class="md-chip" :disabled="disabled" aria-label="链接" :title="titleOf('插入链接（Ctrl+K）')" @click="emit('insert-format', 'link')"><n-icon :size="18"><Link /></n-icon></button>
        <button type="button" class="md-chip" :disabled="disabled" aria-label="图片" :title="titleOf('插入图片')" @click="emit('insert-format', 'image')"><n-icon :size="18"><Photo /></n-icon></button>
      </div>
      <!-- 窄工具栏（分屏/窄中栏）折叠：块级与插入组收进「更多」下拉（@container 断点见样式） -->
      <n-dropdown trigger="click" :options="moreOptions" @select="handleMoreSelect">
        <button type="button" class="md-chip toolbar-more" :disabled="disabled" aria-label="更多格式" :title="titleOf('更多格式')">
          更多
          <n-icon class="dropdown-caret"><ChevronDown /></n-icon>
        </button>
      </n-dropdown>
    </template>
    <div class="editor-toolbar-right">
      <!-- 剧本源码/结构切换：与保存入口同居工具栏右端，源码编辑时随时可切回结构模式；
           结构模式的对应入口在场景卡片编辑器顶栏（场次导航收起时仍可达） -->
      <div v-if="isScriptFile" class="view-switch script-view-switch" role="group" aria-label="剧本编辑模式">
        <button type="button" :class="{ active: scriptMode !== 'source' }" :aria-pressed="scriptMode !== 'source'" title="场景卡片与块编辑" @click="emit('update:scriptMode', 'structure')">结构</button>
        <button type="button" :class="{ active: scriptMode === 'source' }" :aria-pressed="scriptMode === 'source'" title="纯文本源码编辑（实时结构校验）" @click="emit('update:scriptMode', 'source')">源码</button>
      </div>
      <!-- Markdown 视图切换（编辑/分屏/预览）：与保存入口同居工具栏右端。激活态取实际渲染模式
           （effectiveViewMode）：宽度不足导致分屏退化时，切换按钮回落选中态而非停在分屏 -->
      <div v-if="fileType === 'markdown'" class="view-switch" role="group" aria-label="Markdown 视图">
        <button type="button" :class="{ active: effectiveViewMode === 'edit' }" :aria-pressed="effectiveViewMode === 'edit'" @click="emit('update:viewMode', 'edit')">编辑</button>
        <button type="button" :class="{ active: effectiveViewMode === 'split' }" :aria-pressed="effectiveViewMode === 'split'" @click="emit('update:viewMode', 'split')">分屏</button>
        <button type="button" :class="{ active: effectiveViewMode === 'preview' }" :aria-pressed="effectiveViewMode === 'preview'" @click="emit('update:viewMode', 'preview')">预览</button>
      </div>
      <!-- 保存状态徽章：宿主 saveState 直通（clean 不占位），文案真源 utils/save-state -->
      <span v-if="saveState && saveState !== 'clean'" class="save-indicator" :class="`is-${saveState}`">{{ SAVE_STATE_LABELS[saveState] }}</span>
      <!-- 封面生成入口（工具栏右上角）：仅封面提示词文件显示——封面设计目录下的 Markdown -->
      <button v-if="isCoverPrompt" type="button" class="md-chip" :disabled="disabled" aria-label="生成封面图" :title="titleOf('生成封面图')" @click="handleGenerateCover">
        <n-icon :size="18"><Photo /></n-icon>
        生成封面图
      </button>
      <button type="button" class="toolbar-save" :disabled="saveDisabled ?? disabled" aria-label="保存" :title="(saveDisabled ?? disabled) ? (saveDisabled ? disabledReason : '') || '保存不可用' : shortcut('保存（Ctrl+S）')" @click="handleSave">保存</button>
    </div>

    <TableSizePicker v-model:visible="tablePickerVisible" @select="handleTableSelect" />
  </div>
</template>

<script setup lang="ts">
import { shortcut } from '@renderer/utils/shortcut'
import { computed, ref } from 'vue'
import type { TabItem, SaveState } from '../../stores/editor'
import {
  Photo, ChevronDown, Heading, Bold, Italic, Underline, Strikethrough,
  Code, Blockquote, List, ListNumbers, ListCheck, FileCode, Minus, Table, Link,
} from '@vicons/tabler'
import { NDropdown, NIcon } from 'naive-ui'
import { useCoverGeneration } from '../../composables/useCoverGeneration'
import { isCoverPromptPath } from '@shared/cover-prompt-file'
import { isScriptPath } from '@shared/script-format'
import { SAVE_STATE_LABELS } from '../../utils/save-state'
import type { EditorViewMode } from '../../utils/editor-view-mode'
import type { MarkdownBlockFormat, MarkdownInsertFormat, MarkdownFormat } from '../../utils/markdown-formatting'
import TableSizePicker from './TableSizePicker.vue'

// 文件类型单一来源 editor store 的 TabItem（删除本地副本）：宿主 EditorCanvas
// 直接透传 activeTab.fileType，类型扩展时编译器强制两侧同步
const props = withDefaults(defineProps<{
  fileType?: TabItem['fileType']
  /** 激活标签的工作空间相对路径：封面入口门控与提示词预填来源同一真源 */
  path?: string
  disabled?: boolean
  /** 保存按钮独立禁用态（预览模式下仅格式按钮禁用，保存仍可用）；缺省跟随 disabled */
  saveDisabled?: boolean
  /** 禁用原因（预览模式/文件锁定）：禁用按钮的 title 由它接管，原因可悬停发现 */
  disabledReason?: string
  /** 请求的视图模式（宿主状态真源）；active 展示取 effectiveViewMode */
  viewMode?: EditorViewMode
  /** 实际渲染模式（宽度不足时 split 已退化为活跃侧单栏）：切换按钮 active 以此为准 */
  effectiveViewMode?: EditorViewMode
  /** 光标处已激活的行内语法（宿主按 markdown 语法树局部判定）：按钮 active 态真源 */
  activeFormats?: MarkdownFormat[]
  /** 光标处所在标题级别（0 = 非标题）：标题触发器回显 */
  activeHeading?: number
  /** 保存状态徽章：dirty/saving/saved 渲染，clean/缺省不占位 */
  saveState?: SaveState
  /** 剧本编辑模式（structure=场景卡片 / source=源码；仅受管 剧本/*.script 显示切换） */
  scriptMode?: 'source' | 'structure'
}>(), {
  viewMode: 'edit',
  effectiveViewMode: 'edit',
  scriptMode: 'source',
})

const activeFormatSet = computed(() => new Set(props.activeFormats ?? []))
const activeHeading = computed(() => props.activeHeading ?? 0)
const hasFormat = (format: MarkdownFormat): boolean => activeFormatSet.value.has(format)

/** 禁用态的 title 由禁用原因接管（全仓「禁用 + title 说明原因」惯例）；可用态回正常提示 */
const titleOf = (normal: string): string => (props.disabled && props.disabledReason ? props.disabledReason : shortcut(normal))

/** 封面入口可见性：仅封面提示词文件（封面设计目录下的 Markdown） */
const isCoverPrompt = computed(() => isCoverPromptPath(props.path))
/** 受管剧本文件标识（剧本/*.script）：只有这类文件才有结构模式，参考资料中的 .script 不显示模式切换 */
const isScriptFile = computed(() => Boolean(props.path && isScriptPath(props.path)))

const emit = defineEmits<{
  bold: []
  italic: []
  underline: []
  strikethrough: []
  'inline-code': []
  heading: [level: number]
  'block-format': [format: MarkdownBlockFormat]
  'insert-format': [format: MarkdownInsertFormat]
  'insert-table': [size: { rows: number; cols: number }]
  save: []
  'update:viewMode': [value: EditorViewMode]
  'update:scriptMode': [value: 'source' | 'structure']
}>()

const headingOptions = computed(() => [1, 2, 3, 4, 5, 6].map(level => ({
  label: `标题 ${level}`,
  key: level,
})))

const handleHeadingSelect = (key: number) => emit('heading', key)
const handleSave = () => emit('save')

/** 窄容器「更多」下拉的条目（块级 + 代码块/分割线 + 表格折叠入口；键与动作一一对应） */
const MORE_ACTIONS: Array<{ key: string; label: string; kind: 'block' | 'insert' | 'table'; value?: MarkdownBlockFormat | MarkdownInsertFormat }> = [
  { key: 'quote', label: '引用', kind: 'block', value: 'quote' },
  { key: 'unorderedList', label: '无序列表', kind: 'block', value: 'unorderedList' },
  { key: 'orderedList', label: '有序列表', kind: 'block', value: 'orderedList' },
  { key: 'taskList', label: '任务列表', kind: 'block', value: 'taskList' },
  { key: 'codeBlock', label: '代码块', kind: 'insert', value: 'codeBlock' },
  { key: 'hr', label: '分割线', kind: 'insert', value: 'hr' },
  { key: 'table', label: '表格…', kind: 'table' },
  { key: 'link', label: '链接', kind: 'insert', value: 'link' },
  { key: 'image', label: '图片', kind: 'insert', value: 'image' },
]
const moreOptions = computed(() => MORE_ACTIONS.map(action => ({ label: action.label, key: action.key })))
function handleMoreSelect(key: string): void {
  const action = MORE_ACTIONS.find(candidate => candidate.key === key)
  if (!action) return
  if (action.kind === 'table') { tablePickerVisible.value = true; return }
  if (action.kind === 'block') emit('block-format', action.value as MarkdownBlockFormat)
  else emit('insert-format', action.value as MarkdownInsertFormat)
}

/** 表格可视化行列选择弹窗（工具栏「表格」按钮与窄容器「更多 → 表格…」共用） */
const tablePickerVisible = ref(false)
function handleTableSelect(size: { rows: number; cols: number }): void {
  emit('insert-table', size)
}

/** 打开封面生成对话框：显式带上本标签路径（提示词预填源即入口所在文件，
 *  未配置图像模型时 composable 内弹对应提示并拒绝打开） */
const cover = useCoverGeneration()
const handleGenerateCover = () => { void cover.openFor(props.path) }
</script>

<style scoped>
.editor-toolbar {
  display: flex;
  min-height: 40px; /* 三画布顶行统一高度真源（时间视图/人物视图/检查视图同值） */
  align-items: center;
  padding: var(--ink-sp-1) var(--ink-sp-3);
  border-bottom: 1px solid var(--ink-line);
  background: var(--ink-panel);
  flex-shrink: 0;
  gap: var(--ink-sp-2);
  /* 基础语法全家桶在窄容器（分屏/窄中栏）下横向溢出：整体横滚，不挤压右侧视图切换与保存 */
  overflow-x: auto;
  /* 容器查询锚点：窄工具栏把块级/插入组折叠为「更多」下拉（按中栏宽度触发，视口断点无效） */
  container-type: inline-size;
  container-name: editor-toolbar;
}
.editor-toolbar-group {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-1);
  flex-shrink: 0;
}
.editor-toolbar-right {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-2);
  margin-inline-start: auto; /* 非 markdown 无左组时右组仍贴右缘（与其它画布顶行 spacer 同语义） */
  flex-shrink: 0;
}
.dropdown-caret {
  margin-inline-start: 2px;
  font-size: 12px;
}
/* 模式切换 chip：透明描边 chip 风格，激活 accent 描边 + raised 底 */
.view-switch { display: flex; align-items: center; gap: var(--ink-sp-1); }
.view-switch button { font: inherit; font-size: var(--ink-fs-sm); color: var(--ink-text-sub); background: none; border: 1px solid transparent; border-radius: var(--ink-radius-sm); padding: 2px var(--ink-sp-2); cursor: pointer; }
.view-switch button.active { color: var(--ink-text); border-color: var(--ink-accent-line); background: var(--ink-panel-raised); }
/* 保存状态纯文本：与编辑区状态指示同风格（warning/success/accent 纯色） */
.save-indicator { font-size: var(--ink-fs-xs); color: var(--ink-text-sub); white-space: nowrap; }
.save-indicator.is-saved { color: var(--ink-success); }
.save-indicator.is-dirty { color: var(--ink-warning); }
.save-indicator.is-saving { color: var(--ink-accent); }
/* 保存 chip：三画布顶行保存控件同风格（primary 描边 + raised 底） */
.toolbar-save { font: inherit; font-size: var(--ink-fs-sm); color: var(--ink-primary); background: var(--ink-panel-raised); border: 1px solid var(--ink-primary); border-radius: var(--ink-radius-sm); padding: 2px var(--ink-sp-2); cursor: pointer; }
.toolbar-save:disabled { opacity: 0.5; cursor: not-allowed; }
/* 格式/动作 chip：与模式切换 chip 同族（raised 底 + border 描边，悬停 accent 描边）；
   光标处语法激活态 = accent 描边 + accent-soft 底（与视图切换激活态同族） */
.md-chip { display: inline-flex; align-items: center; gap: 2px; font: inherit; font-size: var(--ink-fs-sm); color: var(--ink-text); background: var(--ink-panel-raised); border: 1px solid var(--ink-border); border-radius: var(--ink-radius-sm); padding: 2px var(--ink-sp-2); cursor: pointer; white-space: nowrap; }
.md-chip:hover { border-color: var(--ink-accent-line); }
.md-chip.active { color: var(--ink-accent); border-color: var(--ink-accent-line); background: var(--ink-accent-soft); }
.md-chip:disabled { opacity: 0.5; cursor: not-allowed; }
/* 窄工具栏折叠：宽容器全展开、「更多」隐藏；≤1000px 收掉块级/插入组、露出「更多」下拉 */
.toolbar-more { display: none; }
@container editor-toolbar (max-width: 1000px) {
  .editor-toolbar-collapsible { display: none; }
  .toolbar-more { display: inline-flex; }
}
</style>
