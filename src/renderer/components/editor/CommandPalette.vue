<template>
  <n-modal
    :show="visible"
    :mask-closable="true"
    transform-origin="center"
    @update:show="handleClose"
  >
    <div
      class="command-palette"
      role="dialog"
      aria-label="命令面板"
    >
      <!-- Header - search input -->
      <div class="palette-header">
        <div class="palette-search-wrapper">
          <svg
            class="palette-search-icon"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <circle cx="11" cy="11" r="8" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
          </svg>
          <input
            ref="searchInput"
            v-model="query"
            :placeholder="placeholder"
            class="palette-search"
            spellcheck="false"
            autocomplete="off"
            @focus="onFocus"
            role="combobox"
            :aria-expanded="filteredItems.length > 0"
            aria-autocomplete="list"
            :aria-controls="filteredItems.length ? 'palette-listbox' : undefined"
            :aria-activedescendant="filteredItems.length ? `palette-item-${selectedIndex}` : undefined"
          />
        </div>
        <span class="palette-mode-badge">{{ mode === 'files' ? '文件' : '命令' }}</span>
      </div>

      <!-- Results list -->
      <div id="palette-listbox" class="palette-results" role="listbox" v-if="filteredItems.length > 0" @mousemove="onListMouseMove">
        <template v-for="(item, index) in filteredItems" :key="item.kind === 'file' ? item.path : item.id">
          <!-- 命令分组头：仅命令模式基态（空查询）渲染；查询态按得分混排无分组语义。
               aria-hidden：listbox 子元素契约只允许 option，分组头以视觉呈现为主，
               键盘导航索引仍与 filteredItems 一一对应（分组头不占位） -->
          <div v-if="groupHeaderFor(index)" class="palette-group-header" aria-hidden="true">{{ groupHeaderFor(index) }}</div>
          <div
            class="palette-item"
            role="option"
            :data-index="index"
            :id="`palette-item-${index}`"
            :aria-selected="index === selectedIndex"
            :class="{ 'is-selected': index === selectedIndex }"
            :ref="(el) => setItemRef(el as HTMLElement, index)"
            @click="selectItem(item)"
          >
          <!-- File item -->
          <template v-if="item.kind === 'file'">
            <div class="item-icon">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                <polyline points="14 2 14 8 20 8" />
                <line x1="16" y1="13" x2="8" y2="13" />
                <line x1="16" y1="17" x2="8" y2="17" />
                <line x1="10" y1="9" x2="8" y2="9" />
              </svg>
            </div>
            <div class="item-content">
              <div class="item-primary">
                <template v-if="item.highlightedName">
                  <span
                    v-for="(part, pi) in item.highlightedName"
                    :key="pi"
                    :class="{ 'highlight-match': part.highlight }"
                  >{{ part.text }}</span>
                </template>
                <template v-else>{{ item.name }}</template>
              </div>
              <div class="item-secondary">
                <template v-if="item.highlightedPath">
                  <span
                    v-for="(part, pi) in item.highlightedPath"
                    :key="pi"
                    :class="{ 'highlight-match': part.highlight }"
                  >{{ part.text }}</span>
                </template>
                <template v-else>{{ item.path }}</template>
              </div>
            </div>
          </template>

          <!-- Command item -->
          <template v-else>
            <div class="item-icon">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <polyline points="4 17 10 11 4 5" />
                <line x1="12" y1="19" x2="20" y2="19" />
              </svg>
            </div>
            <div class="item-content">
              <div class="item-primary">
                <template v-if="item.highlightedLabel">
                  <span
                    v-for="(part, pi) in item.highlightedLabel"
                    :key="pi"
                    :class="{ 'highlight-match': part.highlight }"
                  >{{ part.text }}</span>
                </template>
                <template v-else>{{ item.label }}</template>
              </div>
              <div class="item-secondary">
                <template v-if="item.highlightedDescription">
                  <span
                    v-for="(part, pi) in item.highlightedDescription"
                    :key="pi"
                    :class="{ 'highlight-match': part.highlight }"
                  >{{ part.text }}</span>
                </template>
                <template v-else>{{ item.description }}</template>
              </div>
            </div>
            <span class="item-shortcut" v-if="item.shortcut">
              <template v-for="(key, ki) in item.shortcutKeys" :key="ki">
                <kbd class="shortcut-key">{{ shortcut(key) }}</kbd>
                <span v-if="ki < item.shortcutKeys.length - 1" class="shortcut-plus">+</span>
              </template>
            </span>
          </template>

        </div>
        </template>
      </div>
      <div v-if="resultsTruncated" class="palette-truncated">
        {{ fill(C().ui.commandPaletteTruncatedHint, '{max}', String(C().ui.commandPaletteMaxResults)) }}
      </div>

      <!-- Empty state：结果集为空即展示（文件树为空 + 空查询时同样给出反馈，不留只剩搜索框的空白面板）；
           有查询（含纯空白）显示「未找到匹配项」，无查询仅可能是文件模式空树，显示「暂无文件」 -->
      <div class="palette-empty" v-else>
        <svg
          class="palette-empty-icon"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <circle cx="11" cy="11" r="8" />
          <line x1="21" y1="21" x2="16.65" y2="16.65" />
          <line x1="8" y1="11" x2="14" y2="11" />
        </svg>
        <span>{{ query.trim().length > 0 ? '未找到匹配项' : '暂无文件' }}</span>
      </div>

    </div>
  </n-modal>
</template>

<script setup lang="ts">
import { shortcut } from '@renderer/utils/shortcut'
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'
import { NModal } from 'naive-ui'
import type { FileTreeNodeData, WorkTrack } from '@shared/types'
import { isImeComposing } from '../../utils/ime'
import { registerEscapeLayer } from '../../utils/escape-layers'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'

/** 占位符填充（shared 单源 replacePlaceholder 的本面板别名） */
const fill = replacePlaceholder

interface HighlightPart {
  text: string
  highlight: boolean
}

interface FileItem {
  kind: 'file'
  id: string
  name: string
  path: string
  highlightedName?: HighlightPart[]
  highlightedPath?: HighlightPart[]
}

interface CommandItem {
  kind: 'command'
  id: string
  label: string
  description: string
  shortcut: string
  shortcutKeys: string[]
  group: CommandGroup
  highlightedLabel?: HighlightPart[]
  highlightedDescription?: HighlightPart[]
}

type PaletteItem = FileItem | CommandItem

// ── Command definitions ──

// 命令 id 为稳定字符串（与 EditorLayout.handleCommandExecute 的 switch 分发一一对应），
// 增删/调序不会造成父级按 id 映射错位。
// 契约锚定：shortcut/shortcutKeys 仅是展示文案，真源是 EditorLayout.handleGlobalKeydown
// 的实际键位注册——改动任一侧必须同步另一侧，否则面板展示的快捷键与真实行为脱节。
/** 命令分组：基态（空查询）按组渲染分组头，组内保持声明序；查询态按模糊得分混排（分组头隐藏） */
type CommandGroup = '文件' | '视图' | '搜索' | '应用'
// 命令表惰性构建：`C()` 只能在引导完成后读取（模块顶层调用会在测试/非渲染环境 import 即抛），
// 且工作空间常量覆盖热更新后标签必须跟着变。
function commands(projectKind: WorkTrack): Array<Omit<CommandItem, 'highlightedLabel' | 'highlightedDescription'>> {
  const entries: Array<Omit<CommandItem, 'highlightedLabel' | 'highlightedDescription'>> = [
    { kind: 'command', id: 'new-file', label: '新建文件', description: projectKind === 'screenplay' ? '在剧本正文目录创建新文件' : '在正文目录创建新文件', group: '文件', shortcut: 'Ctrl+Shift+N', shortcutKeys: ['Ctrl', 'Shift', 'N'] },
    { kind: 'command', id: 'save', label: '保存', description: '保存当前文件', group: '文件', shortcut: 'Ctrl+S', shortcutKeys: ['Ctrl', 'S'] },
    { kind: 'command', id: 'close-all-tabs', label: '关闭所有标签页', description: '关闭所有打开的标签页', group: '文件', shortcut: 'Ctrl+Shift+W', shortcutKeys: ['Ctrl', 'Shift', 'W'] },
  // 全书改名（实体改名）：label/description 全部真源 defaults/constants.json rename.ui（经 C() 读取），
  // description 由「扫描命中 → 应用改名」两段既有键拼合（rename.ui 无独立 description 键），无快捷键
    { kind: 'command', id: 'rename-book', label: C().rename.ui.title, description: `${C().rename.ui.scan} → ${C().rename.ui.apply}`, group: '文件', shortcut: '', shortcutKeys: [] },
    { kind: 'command', id: 'toggle-sidebar', label: '切换侧栏', description: '显示或隐藏文件树侧栏', group: '视图', shortcut: 'Ctrl+Shift+B', shortcutKeys: ['Ctrl', 'Shift', 'B'] },
    { kind: 'command', id: 'toggle-panel', label: '切换 AI 助手', description: '显示或隐藏 AI 助手面板', group: '视图', shortcut: 'Ctrl+J', shortcutKeys: ['Ctrl', 'J'] },
    { kind: 'command', id: 'toggle-assistant', label: '切换写作助手', description: '显示或隐藏写作助手浮窗', group: '视图', shortcut: 'Ctrl+Shift+J', shortcutKeys: ['Ctrl', 'Shift', 'J'] },
    { kind: 'command', id: 'toggle-theme', label: '切换主题', description: '在亮色/暗色主题间切换', group: '视图', shortcut: 'Ctrl+Shift+T', shortcutKeys: ['Ctrl', 'Shift', 'T'] },
    { kind: 'command', id: 'toggle-preview', label: '切换预览', description: '在编辑和预览模式间切换（仅 Markdown）', group: '视图', shortcut: 'Ctrl+Shift+V', shortcutKeys: ['Ctrl', 'Shift', 'V'] },
    { kind: 'command', id: 'find', label: '查找', description: '在当前文件中查找文本', group: '搜索', shortcut: 'Ctrl+F', shortcutKeys: ['Ctrl', 'F'] },
    { kind: 'command', id: 'replace', label: '替换', description: '在当前文件中替换文本', group: '搜索', shortcut: 'Ctrl+R', shortcutKeys: ['Ctrl', 'R'] },
    { kind: 'command', id: 'find-in-files', label: '在工作空间中查找', description: '在目录树可见的全部文件中查找（支持正则）', group: '搜索', shortcut: 'Ctrl+Shift+F', shortcutKeys: ['Ctrl', 'Shift', 'F'] },
    { kind: 'command', id: 'replace-in-files', label: '在工作空间中替换', description: '在目录树可见的全部文件中替换（支持正则）', group: '搜索', shortcut: 'Ctrl+Shift+R', shortcutKeys: ['Ctrl', 'Shift', 'R'] },
    { kind: 'command', id: 'batch-generate', label: '批量生成章节', description: '按章纲批量生成正文章节', group: '应用', shortcut: '', shortcutKeys: [] },
  // 整书导出（书级操作）：入口与批量生成章节同构——目录树「正文」右键 + 命令面板，无顶栏按钮
    { kind: 'command', id: 'export-book', label: C().bookExport.menuLabel, description: C().bookExport.paletteDescription, group: '应用', shortcut: '', shortcutKeys: [] },
    { kind: 'command', id: 'settings', label: '设置', description: '打开应用设置', group: '应用', shortcut: '', shortcutKeys: [] },
  ]
  // 小说专属命令（批量生成章节 / 整书导出）不在剧本工作空间出现
  return projectKind === 'screenplay'
    ? entries.filter(item => item.id !== 'batch-generate' && item.id !== 'export-book')
    : entries
}

// ── Props ──

interface Props {
  visible: boolean
  mode: 'files' | 'commands'
  fileTree?: FileTreeNodeData[]
  projectKind?: WorkTrack
}

const props = withDefaults(defineProps<Props>(), {
  fileTree: () => [],
  projectKind: 'novel',
})

// ── Emits ──

const emit = defineEmits<{
  close: []
  executeCommand: [id: string]
  openFile: [path: string]
}>()

// ── State ──

const query = ref('')
const selectedIndex = ref(0)
const searchInput = ref<HTMLInputElement | null>(null)
const itemRefs = ref<Map<number, HTMLElement>>(new Map())

function setItemRef(el: HTMLElement | null, index: number) {
  if (el) {
    itemRefs.value.set(index, el)
  } else {
    itemRefs.value.delete(index)
  }
}

// ── Computed ──

const placeholder = computed(() => {
  return props.mode === 'files'
    ? '搜索文件...'
    : '输入命令...'
})

// ── Fuzzy matching ──

/**
 * Fuzzy match: characters must appear in order, case-insensitive.
 * Returns a score: lower is better (shorter gaps between matches).
 * Returns -1 if no match.
 */
function fuzzyScore(text: string, query: string): number {
  if (!query) return 0
  const lowerText = text.toLowerCase()
  const lowerQuery = query.toLowerCase()
  let qi = 0
  let score = 0
  let lastMatchIndex = -1
  for (let ti = 0; ti < lowerText.length && qi < lowerQuery.length; ti++) {
    if (lowerText[ti] === lowerQuery[qi]) {
      if (lastMatchIndex >= 0) {
        const gap = ti - lastMatchIndex - 1
        score += gap * gap
      }
      lastMatchIndex = ti
      qi++
    }
  }
  if (qi < lowerQuery.length) return -1
  return score
}

/**
 * Build highlight parts from fuzzy match positions.
 */
function buildHighlightParts(text: string, query: string): HighlightPart[] {
  if (!query) return [{ text, highlight: false }]
  const lowerText = text.toLowerCase()
  const lowerQuery = query.toLowerCase()
  // toLowerCase 非等长映射（如 'İ' → 2 码元）：索引与原文错位会切错区间，退化为整段不高亮
  if (lowerText.length !== text.length || lowerQuery.length !== query.length) {
    return [{ text, highlight: false }]
  }
  const parts: HighlightPart[] = []
  let qi = 0
  let plainStart = 0
  for (let ti = 0; ti < lowerText.length && qi < lowerQuery.length; ti++) {
    if (lowerText[ti] === lowerQuery[qi]) {
      if (plainStart < ti) {
        parts.push({ text: text.slice(plainStart, ti), highlight: false })
      }
      parts.push({ text: text[ti], highlight: true })
      plainStart = ti + 1
      qi++
    }
  }
  if (plainStart < text.length) {
    parts.push({ text: text.slice(plainStart), highlight: false })
  }
  return parts.length > 0 ? parts : [{ text, highlight: false }]
}
// 收敛评估（utils/tree）：扁平化需要节点 name 组装 FileItem，tree 工具只回收路径不承载节点字段，保留本地实现

// ── File flattening ──

function flattenFiles(nodes: FileTreeNodeData[]): FileItem[] {
  const result: FileItem[] = []
  function walk(nodeList: FileTreeNodeData[]) {
    for (const node of nodeList) {
      if (node.type === 'file') {
        result.push({
          kind: 'file',
          id: `file:${node.path}`,
          name: node.name,
          path: node.path,
        })
      }
      if (node.children && node.children.length > 0) {
        walk(node.children)
      }
    }
  }
  walk(nodes)
  return result
}

/** 文件扁平化仅依赖文件树，query 敲键不再重复递归 */
const flattenedFiles = computed<FileItem[]>(() => flattenFiles(props.fileTree))

/** 两个匹配得分取优：均匹配取较小（更优）分，否则取命中者；都未命中为 -1 */
function bestOf(a: number, b: number): number {
  return a >= 0 && b >= 0 ? Math.min(a, b) : Math.max(a, b)
}

// ── Filtered items ──

const allFilteredItems = computed<PaletteItem[]>(() => {
  const q = query.value.trim()

  if (props.mode === 'files') {
    const files = flattenedFiles.value
    if (!q) return files

    // Score and filter files
    const scored = files
      .map((file) => {
        const nameScore = fuzzyScore(file.name, q)
        const pathScore = fuzzyScore(file.path, q)
        return { file, score: bestOf(nameScore, pathScore), nameScore, pathScore }
      })
      .filter((s) => s.score >= 0)
      .sort((a, b) => a.score - b.score)

    // 仅对实际命中的字段构建高亮：未命中字段不做贪心前缀部分标亮，避免「名字发光但并未匹配」的误导
    return scored.map((s) => ({
      ...s.file,
      highlightedName: s.nameScore >= 0 ? buildHighlightParts(s.file.name, q) : undefined,
      highlightedPath: s.pathScore >= 0 ? buildHighlightParts(s.file.path, q) : undefined,
    }))
  }

  // Command mode
  const entries = commands(props.projectKind)
  if (!q) {
    return entries.map((cmd) => ({ ...cmd }))
  }

  const scored = entries.map((cmd) => {
    const labelScore = fuzzyScore(cmd.label, q)
    const descScore = fuzzyScore(cmd.description, q)
    return { cmd, score: bestOf(labelScore, descScore), labelScore, descScore }
  })
    .filter((s) => s.score >= 0)
    .sort((a, b) => a.score - b.score)

  // 同上：仅对实际命中的字段构建高亮
  return scored.map((s) => ({
    ...s.cmd,
    highlightedLabel: s.labelScore >= 0 ? buildHighlightParts(s.cmd.label, q) : undefined,
    highlightedDescription: s.descScore >= 0 ? buildHighlightParts(s.cmd.description, q) : undefined,
  }))
})

/** 渲染上限：文件树全量铺开会挂载成千 DOM 节点，命令数也随功能增长；只截渲染量，排序与首项不变 */
const filteredItems = computed<PaletteItem[]>(() => allFilteredItems.value.slice(0, C().ui.commandPaletteMaxResults))
const resultsTruncated = computed(() => allFilteredItems.value.length > C().ui.commandPaletteMaxResults)

/** 分组头文案：命令模式基态（空查询）下，组首项返回组名，其余返回 null（查询态/文件模式恒 null） */
function groupHeaderFor(index: number): CommandGroup | null {
  if (props.mode !== 'commands' || query.value.trim()) return null
  const item = filteredItems.value[index]
  if (!item || item.kind !== 'command') return null
  if (index === 0) return item.group
  const prev = filteredItems.value[index - 1]
  return prev.kind === 'command' && prev.group === item.group ? null : item.group
}

// ── Selection management ──

// 契约：空结果集时 selectedIndex 无意义（钳为 0 但模板 listbox 以 v-if 隐藏、aria-activedescendant
// 置 undefined），消费方必须先判 filteredItems.length 再索引；且本函数的钳制仅经 watch(flush:'pre')
// 异步生效，结果集收缩瞬间同一 tick 内 selectedIndex 仍可能越界——索引点（Enter 分支）须就地钳制并判空兜底
function clampSelectedIndex() {
  const max = Math.max(0, filteredItems.value.length - 1)
  if (selectedIndex.value < 0) selectedIndex.value = 0
  if (selectedIndex.value > max) selectedIndex.value = max
}

// 新查询意味着全新结果集：高亮回到首项（clamp 只收敛越界，不重置）；列表长于可视区时
// 容器滚动位置由浏览器保留，首项可能停在可视区之外——同步把结果容器滚回首项
watch(query, () => {
  selectedIndex.value = 0
  scrollToSelected()
})

watch(filteredItems, () => {
  clampSelectedIndex()
})

function scrollToSelected() {
  nextTick(() => {
    const el = itemRefs.value.get(selectedIndex.value)
    if (el) {
      el.scrollIntoView({ block: 'nearest' })
    }
  })
}

// ── Actions ──

/** 指针移动才改选中项：键盘导航滚动列表时，元素会从静止的指针下经过，
 *  mouseenter 会把选中项抢走（表现为方向键乱跳、Enter 执行错项）。mousemove 只在真实移动时触发。 */
function onListMouseMove(event: MouseEvent): void {
  const target = event.target instanceof HTMLElement ? event.target.closest('.palette-item') : null
  if (!(target instanceof HTMLElement)) return
  const index = Number(target.dataset.index)
  if (Number.isInteger(index)) selectedIndex.value = index
}

function selectItem(item: PaletteItem) {
  // 判别联合按 item.kind 收窄（kind 是数据自带的判别字段，与 filteredItems 构建方一一对应），
  // 无需 as 断言；调用点传入的 item 类型与当前 mode 恒一致，编译器保证两分支互斥穷尽
  if (item.kind === 'file') {
    emit('openFile', item.path)
  } else {
    // 命令分发靠 id（与 EditorLayout.handleCommandExecute 的 switch 一一对应），不是 label：
    // label 是展示文案，改字不该改变命令路由
    emit('executeCommand', item.id)
  }
  // handleClose 会 emit('close') 通知父级关闭面板（父级 visible 受控，组件自身无法关闭）
  handleClose()
}

function handleKeydown(e: KeyboardEvent) {
  // IME 合成期间的 Enter/方向键用于选词/上屏候选：整体拦截，避免确认候选词被误判为执行高亮项并关闭面板。
  // 判定单一来源 isImeComposing（utils/ime）；面板主要用途是搜索中文文件名，合成态高频出现
  if (isImeComposing(e)) return
  switch (e.key) {
    case 'ArrowDown':
      e.preventDefault()
      if (selectedIndex.value < filteredItems.value.length - 1) {
        selectedIndex.value++
        scrollToSelected()
      }
      break
    case 'ArrowUp':
      e.preventDefault()
      if (selectedIndex.value > 0) {
        selectedIndex.value--
        scrollToSelected()
      }
      break
    case 'Enter':
      e.preventDefault()
      if (filteredItems.value.length > 0) {
        // clampSelectedIndex 由 watch(flush:'pre') 异步排队：结果集收缩瞬间 selectedIndex 可能仍越界，
        // 索引前就地钳制，仍取不到则放弃本次激活，杜绝 selectItem(undefined) 抛 TypeError
        const index = Math.min(selectedIndex.value, filteredItems.value.length - 1)
        const item = filteredItems.value[index]
        if (!item) break
        selectItem(item)
      }
      break
  }
}

function handleClose() {
  resetState()
  emit('close')
}

function resetState() {
  query.value = ''
  selectedIndex.value = 0
}

function onFocus() {
  selectedIndex.value = 0
}

/** Escape（面板在栈上注册，打开期间置顶；关闭走与输入区同一 handleClose 编排）：
 *  keydown 仍绑 document 服务导航键（焦点在 body 时也要能操作），Escape 由仲裁栈统一分发 */
let unregisterEscapeLayer: (() => void) | null = null
watch(
  () => props.visible,
  (visible) => {
    if (visible) {
      // keydown 绑定在 document：焦点一旦离开面板子树（点击 n-modal 内非聚焦区域会移至 body），
      // div 级监听收不到按键，面板将呈现"可见但无法键盘操作"
      document.addEventListener('keydown', handleKeydown)
      unregisterEscapeLayer = registerEscapeLayer(() => { handleClose(); return true })
      nextTick(() => {
        searchInput.value?.focus()
      })
    } else {
      document.removeEventListener('keydown', handleKeydown)
      unregisterEscapeLayer?.()
      unregisterEscapeLayer = null
      resetState()
    }
  },
  { immediate: true }
)
onUnmounted(() => {
  document.removeEventListener('keydown', handleKeydown)
  unregisterEscapeLayer?.()
  unregisterEscapeLayer = null
})
</script>

<style scoped>
.command-palette {
  display: flex;
  width: min(520px, calc(100vw - 32px)); /* 视口 gutter 32px：与 ink-modal 工具类（global.scss）口径统一 */
  max-height: 70vh;
  min-height: 0;
  flex-direction: column;
  overflow: hidden;
  border-radius: var(--ink-radius-xl);
  background: var(--ink-surface-glass-strong);
  backdrop-filter: blur(var(--ink-panel-blur));
  box-shadow: var(--ink-shadow-lg), var(--ink-glow-subtle);
  animation: ink-fade-slide-up var(--ink-duration-base) var(--ink-ease-out);
}

/* ── Header ── */

.palette-header {
  display: flex;
  align-items: center;
  padding: var(--ink-sp-3) var(--ink-sp-3);
  gap: var(--ink-sp-2);
  border-bottom: 1px solid var(--ink-border-light);
}

.palette-search-wrapper {
  display: flex;
  flex: 1;
  align-items: center;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-1) var(--ink-sp-2);
  border-radius: var(--ink-radius-md);
  background: var(--ink-bg);
  border: 1px solid transparent;
  transition: border-color var(--ink-duration-fast) var(--ink-ease-out), box-shadow var(--ink-duration-fast) var(--ink-ease-out);
}

.palette-search-wrapper:focus-within {
  border-color: var(--ink-primary);
  box-shadow: 0 0 0 3px var(--ink-focus-ring);
}

.palette-search-icon {
  width: 18px;
  height: 18px;
  flex: 0 0 auto;
  color: var(--ink-text-disabled);
}

.palette-search {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--ink-text);
  font-size: var(--ink-fs-lg);
  line-height: 1.4;
  caret-color: var(--ink-accent);
}

.palette-search::placeholder {
  color: var(--ink-text-disabled);
}

.palette-mode-badge {
  display: inline-flex;
  align-items: center;
  padding: var(--ink-sp-0) var(--ink-sp-2);
  border-radius: var(--ink-radius-pill);
  background: var(--ink-surface-tint);
  color: var(--ink-accent);
  font-size: var(--ink-fs-xs);
  font-weight: 600;
  flex: 0 0 auto;
  white-space: nowrap;
}

/* ── Results ── */

.palette-results {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: var(--ink-sp-2);
}

/* 命令分组头（基态）：弱化的分区标签，非交互、不参与键盘导航 */
.palette-group-header {
  padding: var(--ink-sp-2) var(--ink-sp-2) var(--ink-sp-1);
  color: var(--ink-text-disabled);
  font-size: var(--ink-fs-xs);
  font-weight: 600;
  letter-spacing: 0.04em;
}

.palette-item {
  display: flex;
  align-items: flex-start;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-2) var(--ink-sp-2);
  border-radius: var(--ink-radius-md);
  cursor: pointer;
  transition: background var(--ink-duration-fast) var(--ink-ease-out);
}

.palette-item:hover {
  background: var(--ink-surface-hover);
}

.palette-item.is-selected {
  background: linear-gradient(90deg, var(--ink-surface-tint), var(--ink-surface-tint));
  border: 1px solid var(--ink-accent-line);
  box-shadow: var(--ink-shadow-xs);
  /* compensate for border：基态 padding 8px（--ink-sp-2），border-box 下 8-1=7px 纵横向等值补偿，保持内容位置不抖动 */
  padding: 7px;
}

.item-icon {
  display: flex;
  width: 20px;
  height: 20px;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  margin-top: 1px;
  color: var(--ink-text-sub);
}

.item-icon svg {
  width: 18px;
  height: 18px;
}

.item-content {
  flex: 1;
  min-width: 0;
}

.item-primary {
  font-size: var(--ink-fs-base);
  font-weight: 500;
  line-height: 1.35;
  color: var(--ink-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.item-secondary {
  font-size: var(--ink-fs-xs);
  line-height: 1.35;
  color: var(--ink-text-sub);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  margin-top: 1px;
}


.item-shortcut {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: 0 0 auto;
  align-self: center;
  margin-left: auto;
}

.shortcut-key {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 4px;
  border-radius: var(--ink-radius-xs);
  background: var(--ink-bg-sub);
  border: 1px solid var(--ink-border);
  color: var(--ink-text-sub);
  font: 600 var(--ink-fs-micro)/1 var(--ink-font-mono);
  letter-spacing: 0.02em;
}

.shortcut-plus {
  font-size: var(--ink-fs-micro);
  color: var(--ink-text-disabled);
  margin: 0 1px;
}

/* ── Highlight ── */

.highlight-match {
  padding: 0 1px;
  border-radius: var(--ink-radius-micro);
  background: var(--ink-focus-ring);
  color: var(--ink-accent);
  font-weight: 600;
}

/* ── Empty ── */

.palette-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-7) var(--ink-sp-4);
  color: var(--ink-text-disabled);
  font-size: var(--ink-fs-base);
}

.palette-empty-icon {
  width: 20px;
  height: 20px;
  flex: 0 0 auto;
}

/* 截断提示：轻量一行，不参与 listbox 的 option 语义（键盘索引与渲染集合仍一一对应） */
.palette-truncated {
  padding: var(--ink-sp-1) var(--ink-sp-3) var(--ink-sp-2);
  border-top: 1px solid var(--ink-line);
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-xs);
  text-align: center;
}

/* ── Scrollbar ── */

.palette-results::-webkit-scrollbar {
  width: 5px;
}

.palette-results::-webkit-scrollbar-track {
  background: transparent;
}

.palette-results::-webkit-scrollbar-thumb {
  border-radius: var(--ink-radius-micro);
  background: var(--ink-scroll-thumb);
}
</style>