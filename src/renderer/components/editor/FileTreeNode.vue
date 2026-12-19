<template>
  <div class="file-tree-node-wrapper">
<!--
  漫游 tabindex（roving）：树内仅活动节点 tabindex=0，其余 -1（WAI-ARIA tree 惯例），Tab 只停一站。
  方向键导航见 script 的 handleTreeKeydown；活动态由 DOM 命令式管理（setRoving），
  不绑定响应式 tabindex——递归实例间无共享状态源，且命令式改动会被重渲染冲掉。
-->
    <div
      class="file-tree-node"
      :class="{
        'is-directory': node.type === 'directory',
        'is-file': node.type === 'file',
        'is-selected': selectedPath === node.path,
        'is-expanded': node.type === 'directory' && node.expanded,
        'is-drag-over': isDragOver,
        'is-cut': cutPath !== null && cutPath !== undefined && cutPath === node.path,
        'is-search-active': isSearchActive
      }"
      :style="{ paddingLeft: `calc(${level} * var(--ink-sp-4) + var(--ink-sp-2))` }"
      :data-tree-path="node.path"
      ref="nodeEl"
      role="treeitem"
      :aria-expanded="node.type === 'directory' ? node.expanded : undefined"
      :aria-selected="selectedPath === node.path"
      draggable="true"
      @click="handleClick"
      @focus="handleNodeFocus"
      @keydown="handleTreeKeydown"
      @keydown.enter.prevent="handleClick"
      @keydown.space.prevent="handleClick"
      @contextmenu.prevent.stop="handleContextMenu"
      @dragstart="handleDragStart"
      @dragover="handleDragOver"
      @dragleave="handleDragLeave"
      @drop="handleDrop"
    >
      <span v-if="node.type === 'directory'" class="file-tree-arrow">
        <n-icon v-if="node.expanded"><ArrowDown /></n-icon>
        <n-icon v-else><ArrowRight /></n-icon>
      </span>
      <span v-else class="file-tree-arrow"></span>
      <span class="file-tree-icon" :class="iconToneClass">
        <n-icon v-if="node.type === 'directory'"><Folder /></n-icon>
        <n-icon v-else-if="node.outlineKind === 'mind'"><Sitemap /></n-icon>
        <n-icon v-else-if="node.outlineKind === 'timeline'"><CalendarEvent /></n-icon>
        <n-icon v-else-if="node.outlineKind === 'characterGraph'"><Share /></n-icon>
        <n-icon v-else-if="node.outlineKind === 'screenplay'"><Movie /></n-icon>
        <n-icon v-else><File /></n-icon>
      </span>
      <span
        v-if="genderColor"
        class="file-tree-gender"
        role="img"
        :style="{ background: genderColor }"
        :title="`性别：${node.gender}`"
        :aria-label="`性别：${node.gender}`"
      />
      <n-tooltip v-if="description" trigger="hover" placement="right">
        <template #trigger>
          <span class="file-tree-name">
            <template v-for="(part, index) in nameParts" :key="index">
              <mark v-if="part.highlight" class="tree-search-mark">{{ part.text }}</mark>
              <template v-else>{{ part.text }}</template>
            </template>
          </span>
        </template>
        {{ description }}
      </n-tooltip>
      <span v-else class="file-tree-name">
        <template v-for="(part, index) in nameParts" :key="index">
          <mark v-if="part.highlight" class="tree-search-mark">{{ part.text }}</mark>
          <template v-else>{{ part.text }}</template>
        </template>
      </span>
      <span v-if="node.type === 'file' && typeof node.wordCount === 'number'" class="file-word-count">{{ node.wordCount?.toLocaleString() }} 字</span>
      <span v-if="node.type === 'file' && badge" :class="badgeClass(badge.kind)">{{ badge.label }}</span>
      <span
        v-if="node.status === 'locked'"
        class="file-lock"
        :title="node.lockDirect === false ? '上级目录已锁定，禁止修改' : '已锁定，禁止修改'"
        aria-label="已锁定"
      ><n-icon :size="12"><Lock /></n-icon></span>
      <button
        v-if="node.type === 'file' && selectedPath === node.path && node.path !== workspaceInstructionsFile"
        class="ai-assist-button"
        aria-label="AI 辅助"
        title="AI 辅助"
        @click.stop="emit('aiAssist', node)"
        @keydown.enter.stop
        @keydown.space.stop
      >
        <n-icon><Wand /></n-icon>
      </button>
    </div>
    <div v-if="node.type === 'directory' && node.expanded && node.children && node.children.length > 0" class="file-tree-children" role="group">
      <FileTreeNode
        v-for="child in node.children"
        :key="child.path"
        :node="child"
        :level="level + 1"
        :selected-path="selectedPath"
        :search-query="searchQuery"
        :search-active-path="searchActivePath"
        :cut-path="cutPath"
        @select-file="handleSelectFile"
        @toggle-dir="handleToggleDir"
        @contextmenu="handleChildContextMenu"
        @ai-assist="handleChildAiAssist"
        @move-node="(sourcePath: string, targetDirPath: string) => emit('moveNode', sourcePath, targetDirPath)"
        @import-external-files="(files: File[], targetDirPath: string) => emit('importExternalFiles', files, targetDirPath)"
      />
    </div>
  </div>
</template>

<script lang="ts">
// ── 模块级漫游站自愈（全部节点实例共享，非 <script setup> 的每实例作用域）──
// 整树替换（editor store 以新数组刷新）时旧站点节点卸载、新节点挂载交错，挂载瞬间可能短暂
// 出现「零站点」；nextTick 待批次 DOM 稳定后补判——若 root 内无 tabindex=0 的 treeitem，
// 则把 DOM 首个设为 0。ensure 幂等（已有站点即跳过）。
// microtask 去重：整树刷新时 n 个节点各挂载一次，若每实例独立 nextTick 全树
// querySelectorAll 即 O(n²) 扫描；这里按 root 元素聚合，同一 root 的全部节点共享一次
// 扫描（单点自愈收敛在模块内，不依赖树根组件配合）
// nextTick 不在本块重复 import：普通 <script> 与 <script setup> 合并为同一模块，
// 两块各自 import 同一绑定会构成重复声明（SyntaxError），统一由 setup 块的 vue import 提供

function moduleTreeItems(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>('[role="treeitem"]'))
}
function ensureRovingInRoot(root: HTMLElement) {
  // 遍历 treeItems 判定站点（querySelector 属性选择器对 DOM 属性与 property 的口径不一致，
  // 命令式 setRoving 走的是 tabIndex property）：任一 treeitem 的 tabIndex===0 即已有站点
  const items = moduleTreeItems(root)
  if (items.some(item => item.tabIndex === 0)) return
  if (items[0]) items[0].tabIndex = 0
}
const pendingRovingRoots = new Set<HTMLElement>()
let rovingFlushScheduled = false
function scheduleRovingEnsure(root: HTMLElement) {
  pendingRovingRoots.add(root)
  if (rovingFlushScheduled) return
  rovingFlushScheduled = true
  void nextTick(() => {
    rovingFlushScheduled = false
    const roots = [...pendingRovingRoots]
    pendingRovingRoots.clear()
    // 已脱离文档的 root（调度后被整树替换掉）无需自愈
    for (const item of roots) {
      if (item.isConnected) ensureRovingInRoot(item)
    }
  })
}
</script>

<script setup lang="ts">
import { computed, ref, inject, nextTick, onBeforeUnmount, onMounted } from 'vue'
import { ArrowDown, ArrowRight, Folder, File, Wand, Lock, Sitemap, CalendarEvent, Share, Movie } from '@vicons/tabler'
import FileTreeNode from './FileTreeNode.vue'
import { CATALOG_DESCRIPTIONS_KEY } from './injection-keys'
import { C } from '@shared/app-config'
import { isImeComposing } from '../../utils/ime'
import { docBadgeClass, docBadgeOf } from '../../utils/doc-badge'
import { genderColorVar } from '../../utils/gender-color'
import type { FileTreeNodeData } from '@shared/types'

// 文档类型徽章（文案 + 分类色位）单一来源：renderer/utils/doc-badge.ts（扩展名/模式映射不在此重写）
const badge = computed(() => props.node.type === 'file' ? docBadgeOf(props.node) : null)
const badgeClass = docBadgeClass
/** 角色卡性别色点（颜色即数据）：取值来自 front matter 的 gender，空值不渲染 */
const genderColor = computed(() => (props.node.type === 'file' ? genderColorVar(props.node.gender) : null))
/** 图标色位类（文件夹 / 三种大纲格式各一色；普通文件保持次级文字色） */
const iconToneClass = computed(() => {
  if (props.node.type === 'directory') return 'is-dir'
  const kind = props.node.outlineKind
  return kind ? `is-${kind}` : ''
})
/** 节点类型单一来源 shared/types（删除本地副本）：status/fileType/wordCount/text/virtual 等
 *  字段与主进程 readTree 返回契约同源 */
const props = defineProps<{
  node: FileTreeNodeData
  level: number
  selectedPath: string | null | undefined
  searchQuery?: string
  searchActivePath?: string | null
  /** 剪切台账中的路径（IDEA 式变暗标记待移动项）；null/undefined = 无剪切条目 */
  cutPath?: string | null
}>()

const emit = defineEmits<{
  selectFile: [node: FileTreeNodeData]
  toggleDir: [node: FileTreeNodeData]
  contextmenu: [event: MouseEvent, node: FileTreeNodeData]
  aiAssist: [node: FileTreeNodeData]
  moveNode: [sourcePath: string, targetDirPath: string]
  importExternalFiles: [files: File[], targetDirPath: string]
}>()

/** 工作空间指令文件名（模板与描述判定共用）：真源 defaults/constants.json paths 段 */
const workspaceInstructionsFile = C().paths.workspaceInstructionsFile

const catalogDescriptionsRef = inject(CATALOG_DESCRIPTIONS_KEY)
const description = computed(() => {
  // 工作空间指令文件按路径判定（与 EditorLayout/主进程口径一致），避免子目录同名文件误判
  if (props.node.path === workspaceInstructionsFile) {
    return '项目记忆文件 · 此文件包含 AI 代理的工作空间指令，由 InkMind 自动管理，用于指导 AI 助手理解你的写作风格、设定与偏好。'
  }
  if (props.node.type !== 'directory') return null
  return catalogDescriptionsRef?.value[props.node.path] ?? null
})

const isDragOver = ref(false)

// ── 键盘导航（WAI-ARIA treeview 模式）──
// 搜索过滤的键盘导航（useTreeSearch）挂在搜索输入框上、只在过滤态生效；
// 本处是焦点在树节点上时的方向键漫游，两者互不干扰（tree-search-keynav.spec.ts 的按键全部发给输入框）。
const nodeEl = ref<HTMLElement>()

function treeRoot(): HTMLElement | null {
  return nodeEl.value?.closest<HTMLElement>('[role="tree"]') ?? null
}
/** 树内全部 treeitem，DOM 序即视觉序（折叠目录的子节点走 v-if 不在 DOM 中） */
function treeItems(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>('[role="treeitem"]'))
}
/** 漫游焦点切换：目标节点成为唯一 tabindex=0，其余复位 -1 */
function setRoving(target: HTMLElement) {
  const root = target.closest<HTMLElement>('[role="tree"]')
  if (root) for (const item of treeItems(root)) item.tabIndex = -1
  target.tabIndex = 0
}
function focusItem(target: HTMLElement | undefined) {
  if (!target) return
  setRoving(target)
  target.focus()
}
onMounted(() => {
  const root = treeRoot()
  if (!root) {
    // 未挂到 role=tree 容器下（理论上不发生）：本节点保持可聚焦兜底
    if (nodeEl.value) nodeEl.value.tabIndex = 0
    return
  }
  scheduleRovingEnsure(root)
})
// 鼠标点击/程序聚焦落到哪个节点，漫游站就迁移到哪（点击 tabindex=-1 元素浏览器同样派发 focus）
function handleNodeFocus() {
  if (nodeEl.value) setRoving(nodeEl.value)
}

async function handleTreeKeydown(event: KeyboardEvent) {
  // 焦点在节点内嵌控件（AI 辅助按钮等）时不劫持方向键
  if (event.target !== nodeEl.value) return
  if (isImeComposing(event)) return
  const root = treeRoot()
  if (!root) return
  const items = treeItems(root)
  const index = items.indexOf(nodeEl.value!)
  if (index < 0) return
  switch (event.key) {
    case 'ArrowDown':
      event.preventDefault()
      focusItem(items[index + 1])
      break
    case 'ArrowUp':
      event.preventDefault()
      focusItem(items[index - 1])
      break
    case 'Home':
      event.preventDefault()
      focusItem(items[0])
      break
    case 'End':
      event.preventDefault()
      focusItem(items[items.length - 1])
      break
    case 'ArrowRight':
      if (props.node.type === 'directory' && !props.node.expanded) {
        event.preventDefault()
        emit('toggleDir', props.node)
      } else if (props.node.type === 'directory' && props.node.expanded) {
        // 空目录展开后无子节点（children 分支 v-if 不进 DOM）：焦点留在本节点不移焦，
        // 也不 preventDefault（无导航发生，不劫持按键默认行为）
        if (!props.node.children || props.node.children.length === 0) break
        event.preventDefault()
        // 展开后子节点才进入 DOM：等一拍再取序列移入首子
        await nextTick()
        focusItem(treeItems(root)[index + 1])
      }
      break
    case 'ArrowLeft': {
      event.preventDefault()
      if (props.node.type === 'directory' && props.node.expanded) {
        emit('toggleDir', props.node)
        break
      }
      // 回父：父节点 = 包裹本节点的 .file-tree-children 所属 wrapper 的首个 treeitem
      const parentItem = nodeEl.value!.closest('.file-tree-children')?.parentElement?.querySelector<HTMLElement>('[role="treeitem"]')
      focusItem(parentItem ?? undefined)
      break
    }
  }
}

const nameParts = computed(() => {
  const q = (props.searchQuery ?? '').trim()
  if (!q) return [{ text: props.node.name, highlight: false }]
  const name = props.node.name
  const lower = name.toLowerCase()
  const qLower = q.toLowerCase()
  // toLowerCase 非等长映射（如 'İ' → 2 码元）：长度变化时索引错位会切错区间，退化为整名不高亮
  if (lower.length !== name.length || qLower.length !== q.length) {
    return [{ text: name, highlight: false }]
  }
  const parts: Array<{ text: string; highlight: boolean }> = []
  let remaining = name
  let idx = lower.indexOf(qLower)
  while (idx >= 0) {
    if (idx > 0) parts.push({ text: remaining.slice(0, idx), highlight: false })
    parts.push({ text: remaining.slice(idx, idx + q.length), highlight: true })
    remaining = remaining.slice(idx + q.length)
    idx = remaining.toLowerCase().indexOf(qLower)
  }
  if (remaining) parts.push({ text: remaining, highlight: false })
  return parts
})

const isSearchActive = computed(() => {
  // 严格相等（全库统一约定）：prop 声明 searchActivePath?: string | null，双覆盖 null 与 undefined
  return props.searchActivePath !== null && props.searchActivePath !== undefined && props.node.path === props.searchActivePath
})

function handleClick() {
  if (props.node.type === 'directory') {
    emit('toggleDir', props.node)
  } else {
    emit('selectFile', props.node)
  }
}
function handleContextMenu(event: MouseEvent) {
  event.preventDefault()
  event.stopPropagation()
  emit('contextmenu', event, props.node)
}

// 拖拽移动（business.md §四 拖拽移动）：全树节点皆可拖（IDEA 式自由树，主进程 moveEntry 守 .inkmind）
// （draggable=false 的元素浏览器不派发 dragstart；子节点 dragstart 在自身 handler stopPropagation，
// 子容器又是本节点的兄弟节点，不存在冒泡到达此处的路径），无需重复守卫
// 自定义拖拽 MIME：仅受理本树发起的拖拽，外部 text/plain（网页链接/选中文本）拖入不进入放置路径
const TREE_NODE_MIME = 'application/x-inkmind-tree-node'
/** 系统外部文件拖入（OS 文件管理器拖拽）：DataTransfer 含 Files 且不是树内节点 MIME */
function isExternalFileDrag(event: DragEvent): boolean {
  const types = Array.from(event.dataTransfer?.types ?? [])
  return types.includes('Files') && !types.includes(TREE_NODE_MIME)
}
/** 外部文件放置目标：目录本身；文件节点落到其父目录（根级条目落到工作空间根） */
function externalDropDir(node: FileTreeNodeData): string {
  if (node.type === 'directory') return node.path
  return node.path.includes('/') ? node.path.slice(0, node.path.lastIndexOf('/')) : '.'
}
function handleDragStart(event: DragEvent) {
  // 上一拖拽会话的 dragend 兜底监听可能残留（dragend 未到达：如拖拽中树刷新卸载了高亮节点），
  // window 级 once 监听会被下一次任意拖拽（含 FileTabs 标签拖拽）的 dragend 触发、误清本次高亮；
  // 会话开头先复位自身残留（clearDragOver 幂等：未武装时仅置 false）
  clearDragOver()
  event.stopPropagation()
  event.dataTransfer!.setData(TREE_NODE_MIME, props.node.path)
  event.dataTransfer!.effectAllowed = 'move'
}

// 拖拽结束兜底：拖拽以「窗口外释放 / Esc 取消」等方式结束时，放置目标节点的 dragleave
// 可能不触发（dragend 只在拖拽源上派发）；高亮期间监听冒泡到 window 的 dragend 一次性复位
let dragEndArmed = false
function clearDragOver() {
  isDragOver.value = false
  if (dragEndArmed) {
    dragEndArmed = false
    window.removeEventListener('dragend', clearDragOver)
  }
}
function armDragEndFallback() {
  if (dragEndArmed) return
  dragEndArmed = true
  window.addEventListener('dragend', clearDragOver, { once: true })
}
onBeforeUnmount(() => {
  if (dragEndArmed) {
    dragEndArmed = false
    window.removeEventListener('dragend', clearDragOver)
  }
})
// 卸载前解除武装的监听可能已排队（dragend 派发中节点被移除）：once 监听触发时组件已亡，
// 但 clearDragOver 是闭包内纯状态复位，无 DOM 访问，残留无害——保持现状不加 AbortController，避免过度设计

function handleDragOver(event: DragEvent) {
  // 外部文件拖入：目录与文件节点都可接收（文件节点落到父目录）
  if (isExternalFileDrag(event)) {
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer!.dropEffect = 'copy'
    isDragOver.value = true
    armDragEndFallback()
    return
  }
  // 内部移动只有目录节点可作为放置目标
  if (props.node.type !== 'directory') return
  // 校验拖拽来源类型：外部拖入（不含本树 MIME）不高亮、不放行放置，杜绝无效移动 IPC
  if (!event.dataTransfer?.types.includes(TREE_NODE_MIME)) return
  event.preventDefault()
  event.stopPropagation()
  event.dataTransfer!.dropEffect = 'move'
  isDragOver.value = true
  armDragEndFallback()
}

function handleDragLeave(event: DragEvent) {
  // 指针在节点内部子元素间移动会反复触发 dragleave：仅当真正离开本节点时清除高亮
  const related = event.relatedTarget as Node | null
  if (related && (event.currentTarget as HTMLElement).contains(related)) return
  clearDragOver()
}

function handleDrop(event: DragEvent) {
  if (isExternalFileDrag(event)) {
    event.preventDefault()
    event.stopPropagation()
    clearDragOver()
    const files = Array.from(event.dataTransfer?.files ?? [])
    if (files.length > 0) emit('importExternalFiles', files, externalDropDir(props.node))
    return
  }
  if (!event.dataTransfer?.types.includes(TREE_NODE_MIME)) return
  event.preventDefault()
  event.stopPropagation()
  clearDragOver()
  const sourcePath = event.dataTransfer.getData(TREE_NODE_MIME)
  if (!sourcePath || sourcePath === props.node.path) return
  // 锁定守卫由宿主 handleFileMove 前置拦截（源或子树命中锁定即警告拒绝，其余修改入口同口径）；
  // 完整校验由主进程 moveEntry 落地（file-ops.ts）：虚拟/受控目录不可移动、
  // 禁止移入自身或子孙目录（环）、目标必须是存在的目录；失败经 handleFileMove 提示
  emit('moveNode', sourcePath, props.node.path)
}

function handleSelectFile(node: FileTreeNodeData) {
  emit('selectFile', node)
}

function handleToggleDir(node: FileTreeNodeData) {
  emit('toggleDir', node)
}

function handleChildContextMenu(event: MouseEvent, node: FileTreeNodeData) {
  emit('contextmenu', event, node)
}

function handleChildAiAssist(node: FileTreeNodeData) {
  emit('aiAssist', node)
}



</script>

<style scoped>
.file-tree-node-wrapper { user-select: none; }
.file-tree-node {
  display: flex;
  min-width: 0;
  align-items: center;
  margin: 1px 0;
  padding: var(--ink-sp-2) var(--ink-sp-2);
  border: 1px solid transparent;
  border-radius: var(--ink-radius-md);
  color: var(--ink-text);
  cursor: pointer;
  font-size: var(--ink-fs-base);
  line-height: 1.25;
  transition: background var(--ink-duration-fast) var(--ink-ease-out), border-color var(--ink-duration-fast) var(--ink-ease-out), color var(--ink-duration-fast) var(--ink-ease-out);
  white-space: nowrap;
}
.file-tree-node:hover {
  background: var(--ink-surface-tint);
  color: var(--ink-accent);
}
.file-tree-node.is-selected {
  border-color: var(--ink-accent-soft);
  background: linear-gradient(90deg, var(--ink-accent-soft), var(--ink-surface-tint));
  color: var(--ink-text);
  box-shadow: var(--ink-shadow-xs);
}
.file-tree-node.is-drag-over { background: var(--ink-surface-tint); box-shadow: inset 0 0 0 1px var(--ink-accent-soft); }
/* 剪切待移动（IDEA 式）：整行降透明作视觉标记；悬停/选中恢复可读性 */
.file-tree-node.is-cut { opacity: 0.55; }
.file-tree-node.is-cut:hover, .file-tree-node.is-cut:focus-visible { opacity: 1; }
.file-tree-arrow { display: inline-flex; width: 16px; align-items: center; justify-content: center; flex: 0 0 16px; color: var(--ink-text-sub); font-size: var(--ink-fs-micro); }
/* 图标按类型着色（文件夹=琥珀；大纲格式=各自分类色位；普通文件=次级文字色），
   与右侧徽章同一张色表（颜色即数据），行内靠颜色即可扫读格式 */
.file-tree-icon { display: inline-flex; margin-right: var(--ink-sp-2); align-items: center; justify-content: center; flex: 0 0 16px; color: var(--ink-text-sub); font-size: var(--ink-fs-lg); }
.file-tree-icon.is-dir { color: var(--ink-cat-amber); }
.file-tree-icon.is-mind { color: var(--ink-cat-violet); }
.file-tree-icon.is-timeline { color: var(--ink-cat-teal); }
.file-tree-icon.is-characterGraph { color: var(--ink-cat-fuchsia); }
.file-tree-icon.is-screenplay { color: var(--ink-cat-orange); }
/* 角色卡性别色点（颜色即数据）：8px 圆点紧贴文件名，行内扫读即可分辨性别；
   背景色由 gender-color.ts 注入分类色相变量，不在此写死颜色 */
.file-tree-gender { display: inline-block; width: 8px; height: 8px; margin-right: var(--ink-sp-2); flex: 0 0 8px; border-radius: 50%; box-shadow: 0 0 0 1px var(--ink-panel); }

.file-tree-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
/* 字数是常驻可读信息（非禁用态），用次级文字色；--ink-text-disabled 留给真正的禁用控件 */
.file-word-count { margin-left: var(--ink-sp-1); flex: 0 0 auto; color: var(--ink-text-sub); font-size: var(--ink-fs-micro); }
.ai-assist-button {
  display: grid;
  width: 22px;
  height: 22px;
  margin-left: auto;
  place-items: center;
  border: 0;
  border-radius: var(--ink-radius-sm);
  background: transparent;
  color: var(--ink-accent);
  cursor: pointer;
}
.ai-assist-button:hover { background: var(--ink-accent-soft); }
.file-tree-node.is-search-active { box-shadow: inset 0 0 0 1px var(--ink-accent-soft); }
.tree-search-mark { padding: 0 1px; border-radius: var(--ink-radius-micro); background: var(--ink-focus-ring); color: inherit; }
.file-lock { display: inline-flex; margin-left: var(--ink-sp-2); align-items: center; color: var(--ink-text-sub); }
.ai-assist-button:focus-visible { outline: 2px solid var(--ink-accent); outline-offset: 2px; }
</style>
