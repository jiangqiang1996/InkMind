import { defineStore } from 'pinia'
import { ref, reactive, computed } from 'vue'
import type { EditorFileMode, FileTreeNodeData } from '@shared/types'
import { editorFileModeOf, isImageFileName } from '@shared/text-files'
import { describeThrown } from '../utils/errors'
import { baseName } from '../utils/editor-paths'

export type SaveState = 'clean' | 'dirty' | 'saving' | 'saved'
type FileTreeStatus = 'loading' | 'loaded' | 'error'

/** 标签形态：普通文件标签（file/缺省）为唯一持有文本缓冲的形态；其余两类（视觉标签）
 *  均不建 editorContents 缓冲，不参与自动保存/字数统计——diff 为编辑区内差异对比，
 *  image 为只读图片预览 */
type TabKind = 'file' | 'diff' | 'image'

/** 视觉标签单源谓词：所有「kind 是否非文本标签」的散点判定一律经此收编，
 *  新增视觉 kind 时只改本函数（消费点：fileTabForPath/字数统计/浮窗绑定/保存路径/封面提示词来源等） */
export function isVisualKind(tab: { kind?: TabKind }): boolean {
  return tab.kind === 'diff' || tab.kind === 'image'
}

export interface TabItem {
  id: string
  name: string
  path: string
  fileType: EditorFileMode
  dirty: boolean
  kind?: TabKind
}

type VisualTabKind = Extract<TabKind, 'image'>

export interface VisualTabTransition {
  path: string
  kind: VisualTabKind
  existing: TabItem | null
  activeTab: TabItem | null
}

type VisualTabGuard = (transition: VisualTabTransition) => Promise<boolean>

interface EditorState {
  content: string
  saveState: SaveState
}

export const useEditorStore = defineStore('editor', () => {
  // 状态
  const fileTree = ref<FileTreeNodeData[]>([])
  const fileTreeStatus = ref<FileTreeStatus>('loading')
  const fileTreeError = ref<string>('')
  const selectedPath = ref<string | null>(null)
  const tabs = ref<TabItem[]>([])
  const activeTabId = ref<string | null>(null)
  // 空原型容器：标签 id 源自文件路径，'__proto__'/'constructor' 等病态文件名会命中 Object.prototype 成员，
  // 污染存在性判断（editorContents[id] 真值）与赋值（写 __proto__ 改原型）；空原型切断原型链查找。
  // pinnedIds 为 Set（has/delete 不经原型链，天然免疫同类污染）
  const editorContents = reactive<Record<string, EditorState>>(Object.create(null))
  // 每个标签「最后已知在磁盘上」的内容（写盘 CAS 的比较基准；见 setTabDiskContent）
  const diskContents = reactive<Record<string, string>>(Object.create(null))
  // 视觉标签切换由真实画布控制器裁决；store 只负责在守卫通过后原子提交标签形态与活动 id。
  let visualTabGuard: VisualTabGuard | null = null
  let visualTransitionVersion = 0
  // 固定标签页（workspace.html §标签页右键菜单：固定后不被批量关闭）
  const pinnedIds = ref<Set<string>>(new Set())
  /** 当前活动标签对应的可编辑磁盘路径（视觉标签 diff/图片没有文本写入目标，返回 undefined）。
   *  写基线登记（agent:chat 的 sourcePath）与消息重发等宿主入口统一读这里，避免各入口各写一份判定。 */
  const activeFilePath = computed(() => {
    const tab = tabs.value.find(item => item.id === activeTabId.value)
    return tab && !isVisualKind(tab) ? tab.path : undefined
  })

  let treeLoadVersion = 0

  function logVisualTransition(action: string, generation: number, error?: unknown): void {
    if (typeof window === 'undefined') return
    const detail = error === undefined ? '' : `（${error instanceof Error ? error.name : typeof error}）`
    try {
      void Promise.resolve(window.inkmind.log.write(
        'warn',
        `编辑器视觉标签${action}（generation=${generation}）${detail}`,
        'editor-store',
      )).catch(() => undefined)
    } catch {
      // 日志桥异常不得阻断标签守卫
    }
  }

  function setVisualTabGuard(guard: VisualTabGuard | null): void {
    visualTabGuard = guard
  }

  // 动作
  /** 加载文件树；返回本次请求是否生效落树（true=成功；false=失败或被更新请求的版本失配作废）。
   *  静默刷新失败仍保留旧树不闪错误面板，调用方（如刷新按钮）据返回值决定是否补一次可见提示。
   *  目标小说由 IPC sender 窗口归属唯一裁决（payload 无回退），调用方不再传 id */
  async function loadFileTree(silent = false): Promise<boolean> {
    const version = ++treeLoadVersion
    if (!silent) fileTreeStatus.value = 'loading'
    fileTreeError.value = ''
    try {
      const result = await window.inkmind.editor.readTree()
      // version 单调递增即充分：并发的另一次 loadFileTree 必已递增 treeLoadVersion 使本次 version 失配
      if (version !== treeLoadVersion) return false
      fileTree.value = mergeExpandedState(result.tree, fileTree.value)
      fileTreeStatus.value = 'loaded'
      return true
    } catch (e) {
      if (version !== treeLoadVersion) return false
      // 后台静默刷新失败：保留已加载的树，避免把正常目录闪成错误面板
      if (silent && fileTreeStatus.value === 'loaded') return false
      fileTreeError.value = describeThrown(e)
      fileTreeStatus.value = 'error'
      return false
    }
  }

  function mergeExpandedState(newTree: FileTreeNodeData[], oldTree: FileTreeNodeData[]): FileTreeNodeData[] {
    const oldExpanded = new Set<string>()
    const collectExpanded = (nodes: FileTreeNodeData[]) => {
      for (const n of nodes) {
        if (n.type === 'directory' && n.expanded) oldExpanded.add(n.path)
        if (n.children) collectExpanded(n.children)
      }
    }
    collectExpanded(oldTree)
    const apply = (nodes: FileTreeNodeData[]): FileTreeNodeData[] => nodes.map(n => {
      if (n.type === 'directory') {
        // 后端契约：readTree 返回的目录节点恒为 expanded:false（展开态不落盘），
        // 故展开与否仅由旧树记忆（oldExpanded）决定；`|| n.expanded` 仅防御契约变化
        return { ...n, expanded: oldExpanded.has(n.path) || n.expanded, children: n.children ? apply(n.children) : n.children }
      }
      return n
    })
    return apply(newTree)
  }

  function openTab(node: FileTreeNodeData, options?: { activate?: boolean }) {
    if (node.type !== 'file') return
    const activate = options?.activate ?? true
    const existing = tabs.value.find(t => t.kind !== 'diff' && t.path === node.path)
    if (existing) {
      if (activate) activeTabId.value = existing.id
      return
    }
    const newTab: TabItem = {
      id: node.path,
      name: node.name,
      path: node.path,
      // 编辑模式单一裁决 shared/text-files.ts editorFileModeOf（与目录树徽章同源）：
      // .json/.jsonc 走 JSON 语言模式、.md/.markdown 走 Markdown、其余文本与正文同款编辑器
      fileType: editorFileModeOf(node.name),
      dirty: false
    }
    tabs.value.push(newTab)
    if (activate) activeTabId.value = newTab.id
    if (!editorContents[newTab.id]) {
      editorContents[newTab.id] = { content: '', saveState: 'clean' }
    }
  }

  function syncTabDirty(tabId: string, state: SaveState) {
    const tab = tabs.value.find(item => item.id === tabId)
    if (tab) tab.dirty = state === 'dirty' || state === 'saving'
  }

  function closeTab(tabId: string) {
    const idx = tabs.value.findIndex(t => t.id === tabId)
    if (idx === -1) return
    removeTabState(tabId)
    pinnedIds.value.delete(tabId)
    tabs.value.splice(idx, 1)
    if (activeTabId.value === tabId) {
      activeTabId.value = tabs.value.length > 0 ? tabs.value[Math.max(0, idx - 1)].id : null
    }
  }

  function removeTabState(tabId: string) {
    delete editorContents[tabId]
    delete diskContents[tabId]
  }

  function isPinned(tabId: string): boolean {
    return pinnedIds.value.has(tabId)
  }

  /** 固定/取消固定：固定标签页排到最前，批量关闭（其他/左侧/右侧/全部）时保留 */
  function toggleTabPin(tabId: string) {
    // 仅 diff 标签拒绝固定（无磁盘文件、id 为合成标识，固定无意义）；
    // image 标签同口径受理（真实路径、id≡path，固定语义与文件标签一致）
    if (tabs.value.find(item => item.id === tabId)?.kind === 'diff') return
    // 固定与取消固定共用同一次重排：均把标签移到固定区末尾（即未固定区之首），
    // 维护「固定在前」不变式——取消固定若原位不动，会让未固定标签滞留在固定区中间
    if (pinnedIds.value.has(tabId)) pinnedIds.value.delete(tabId)
    else pinnedIds.value.add(tabId)
    moveToPinnedBoundary(tabId)
  }

  /** 把标签移到固定区末尾（紧跟最后一个固定标签页、未固定区之首） */
  function moveToPinnedBoundary(tabId: string) {
    const fromIdx = tabs.value.findIndex(t => t.id === tabId)
    if (fromIdx === -1) return
    const [moved] = tabs.value.splice(fromIdx, 1)
    let insertAt = 0
    for (const tab of tabs.value) {
      if (!pinnedIds.value.has(tab.id)) break
      insertAt++
    }
    tabs.value.splice(insertAt, 0, moved)
  }

  function reorderTabs(fromId: string, toId: string) {
    const fromIdx = tabs.value.findIndex(t => t.id === fromId)
    const toIdx = tabs.value.findIndex(t => t.id === toId)
    if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return
    // 固定区与未固定区不可互相穿插
    if (pinnedIds.value.has(fromId) !== pinnedIds.value.has(toId)) return
    const [moved] = tabs.value.splice(fromIdx, 1)
    // 拖拽高亮画在目标标签左缘（插入到目标之前）：移除源后目标索引左移一位，
    // 向右拖时必须按 toIdx - 1 插入，否则会落到目标之后（与指示线相反）
    tabs.value.splice(fromIdx < toIdx ? toIdx - 1 : toIdx, 0, moved)
  }

  /** 重命名/移动后迁移标签路径：目录整体迁移其下所有文件标签。
   *  标签 id 与 editorContents/pinnedIds 均以路径为键，须同步换键，
   *  否则已打开标签仍指向旧路径，自动保存会在旧路径"复活"文件。
   *  isDirectory 由调用方显式传入（重命名/移动入口持有节点类型），不再由
   *  「旧键无编辑内容 + 前缀命中子标签」推断：推断在「文件未打开但存在同名前缀目录的子标签」
   *  等形态下会误判为目录迁移 */
  /** 重命名/移动后迁移标签键。返回「图片标签转回文本标签」的新 id 清单：图片标签从不持有
   *  文本缓冲与 CAS 基准，store 只建空占位——宿主须对其读盘回填（refillConvertedTextTab），
   *  否则该标签对非空文件显示空内容且写盘无基准（监听自愈不可依赖：可被关闭/降级） */
  function remapTabPath(oldPath: string, newPath: string, isDirectory: boolean): string[] {
    const isDirMove = isDirectory && oldPath !== newPath
    const convertedTextTabs: string[] = []
    // 快照遍历：目标 id 冲突去重分支的 closeTab 会同步变更 tabs.value
    for (const tab of [...tabs.value]) {
      let nextPath: string | null = null
      if (tab.path === oldPath) nextPath = newPath
      else if (isDirMove && tab.path.startsWith(`${oldPath}/`)) nextPath = `${newPath}/${tab.path.slice(oldPath.length + 1)}`
      if (nextPath === null) continue
      // diff 标签（kind==='diff'）id 是按对比来源构造的合成标识（如 diff:proposal:<changeId>）：
      // diff 面板以合成 id 匹配标签，覆写会失配（P1）。
      // 只更新 path/name 指向改名后的文件，合成 id 及 activeTabId/pinnedIds 保持不变。
      // image 标签 id≡path，与文件标签同走下方换键四件套（editorContents 无缓冲自然跳过）
      if (tab.kind === 'diff') {
        tab.path = nextPath
        tab.name = nextPath.split('/').pop() || nextPath
        continue
      }
      // 目标 id 冲突去重：新路径已被另一标签占用时（重命名/移动到已存在路径被主进程拒绝，
      // 此分支属防御性不变式），不可两个标签同挂一个 id——关闭本标签（其旧路径磁盘实体已消失），
      // 由占用标签承接该文件，杜绝自动保存在旧路径复活文件
      if (tabs.value.some(other => other !== tab && other.id === nextPath)) {
        closeTab(tab.id)
        continue
      }
      const oldId = tab.id
      tab.id = nextPath
      tab.path = nextPath
      tab.name = nextPath.split('/').pop() || nextPath
      const nextFileType = editorFileModeOf(tab.name)
      const becomesImage = isImageFileName(tab.name)
      // 图片标签按扩展名决定形态：改名/移动到非图片后缀后必须转回普通文本标签，
      // 否则从目录树打开同名 .md 只会激活一个仍走图片预览的标签，编辑入口永久失效。
      if (tab.kind === 'image' && !becomesImage) {
        tab.kind = undefined
        tab.fileType = nextFileType
        if (!editorContents[nextPath]) editorContents[nextPath] = { content: '', saveState: 'clean' }
        convertedTextTabs.push(nextPath)
      } else if (tab.kind !== 'image' && becomesImage) {
        // 文本标签改名为图片后缀：转回图片预览形态，不保留/恢复文本缓冲
        tab.kind = 'image'
        tab.fileType = nextFileType
        delete editorContents[oldId]
        delete diskContents[oldId]
        delete editorContents[nextPath]
        delete diskContents[nextPath]
      } else {
        // 文本标签改扩展名（.md <-> .json 等）必须同步编辑器形态
        tab.fileType = nextFileType
      }
      if (activeTabId.value === oldId) activeTabId.value = nextPath
      if (pinnedIds.value.has(oldId)) {
        pinnedIds.value.delete(oldId)
        pinnedIds.value.add(nextPath)
      }
      if (editorContents[oldId] !== undefined) {
        editorContents[nextPath] = editorContents[oldId]
        delete editorContents[oldId]
      }
      // 磁盘事实随标签键一起迁移（改名/移动后 CAS 基准不能丢，否则写盘会跳过比较）
      if (diskContents[oldId] !== undefined) {
        diskContents[nextPath] = diskContents[oldId]
        delete diskContents[oldId]
      }
    }

    // 选中态同样以路径为身份；只换标签键会让选中继续指向旧路径。
    if (selectedPath.value === oldPath || (isDirMove && selectedPath.value?.startsWith(`${oldPath}/`))) {
      selectedPath.value = isDirMove && selectedPath.value !== oldPath
        ? `${newPath}/${selectedPath.value!.slice(oldPath.length + 1)}`
        : newPath
    }
    return convertedTextTabs
  }

  /** 打开（或激活已存在的）差异对比标签：IDEA 式 diff editor 落在编辑区标签栏，
   *  id 由调用方按对比来源构造（如 diff:proposal:<changeId>），同 id 重复打开只激活不重建 */
  function openDiffTab(tab: { id: string; name: string; path: string }, options?: { activate?: boolean }) {
    const activate = options?.activate ?? true
    const existing = tabs.value.find(t => t.id === tab.id)
    if (existing) {
      if (activate) activeTabId.value = existing.id
      return
    }
    tabs.value.push({ id: tab.id, name: tab.name, path: tab.path, fileType: editorFileModeOf(tab.path), dirty: false, kind: 'diff' })
    if (activate) activeTabId.value = tab.id
  }

  async function transitionVisualTab(path: string, kind: VisualTabKind, name?: string): Promise<boolean> {
    const existing = tabs.value.find(tab => tab.id === path) ?? null
    const activeTab = tabs.value.find(tab => tab.id === activeTabId.value) ?? null
    const changesShape = !existing || existing.kind !== kind
    const changesActivation = activeTabId.value !== path
    const transitionVersion = ++visualTransitionVersion
    if (!visualTabGuard && existing && changesShape && !isVisualKind(existing)) {
      // 宿主尚未注册守卫时仍保护文本缓冲：脏/保存中的标签不得被静默升级为视觉形态。
      const state = editorContents[existing.id]?.saveState
      if (state === 'dirty' || state === 'saving') {
        logVisualTransition('文本缓冲未完成，保留原形态', transitionVersion)
        return false
      }
    }
    if ((changesShape || changesActivation) && visualTabGuard) {
      let allowed = false
      try {
        allowed = await visualTabGuard({ path, kind, existing, activeTab })
      } catch (error) {
        logVisualTransition('守卫异常，取消激活', transitionVersion, error)
        return false
      }
      if (transitionVersion !== visualTransitionVersion) {
        logVisualTransition('守卫返回已过期，取消激活', transitionVersion)
        return false
      }
      if (!allowed) {
        logVisualTransition('用户取消或保存失败，保持原活动标签', transitionVersion)
        return false
      }
    }

    // 守卫期间可能已有其它标签操作；只在版本仍最新时提交。
    if (transitionVersion !== visualTransitionVersion) return false
    const current = tabs.value.find(tab => tab.id === path)
    if (current) {
      if (current.kind !== kind) {
        current.kind = kind
        current.fileType = kind === 'image' ? 'txt' : 'json'
        current.dirty = false
        if (name) current.name = name
        delete editorContents[path]
      }
      activeTabId.value = current.id
      return true
    }
    tabs.value.push({
      id: path,
      name: name ?? baseName(path),
      path,
      fileType: kind === 'image' ? 'txt' : 'json',
      dirty: false,
      kind,
    })
    activeTabId.value = path
    return true
  }

  /** 视觉标签「建或复用」单一入口。
   *  真实画布 dirty controller 先裁决保存/放弃/取消；守卫失败时 activeTabId 与标签形态均不变。 */
  function openVisualTab(path: string, kind: VisualTabKind, name?: string): Promise<boolean> {
    return transitionVisualTab(path, kind, name).catch(error => {
      logVisualTransition('提交异常，保持原活动标签', visualTransitionVersion, error)
      return false
    })
  }

  /** 标签栏激活已有视觉标签也必须经过同一守卫，避免直接改 activeTabId 卸载脏画布。 */
  function activateVisualTab(tabId: string): Promise<boolean> {
    const existing = tabs.value.find(tab => tab.id === tabId)
    const kind = existing?.kind
    if (!existing || !kind || !isVisualKind(existing) || kind !== 'image') {
      return Promise.resolve(false)
    }
    return transitionVisualTab(existing.id, kind, existing.name).catch(error => {
      logVisualTransition('激活提交异常，保持原活动标签', visualTransitionVersion, error)
      return false
    })
  }

  /** 打开（或激活已存在的）图片预览标签：只读展示，同 path 重复打开只激活不重建。
   *  与文件标签不同，不创建 editorContents 条目——图片无文本缓冲，
   *  自动保存/字数统计等按 editorContents[id] 缺失即天然跳过（消费方经 isVisualKind 早退守卫） */
  function openImageTab(node: { path: string; name: string }): Promise<boolean> {
    return openVisualTab(node.path, 'image', node.name)
  }

  function setTabContent(tabId: string, content: string, markDirty: boolean = true) {
    if (!editorContents[tabId]) {
      editorContents[tabId] = { content, saveState: markDirty ? 'dirty' : 'clean' }
    } else {
      editorContents[tabId].content = content
      editorContents[tabId].saveState = markDirty ? 'dirty' : 'clean'
    }
    syncTabDirty(tabId, editorContents[tabId].saveState)
  }

  /**
   * 记录该标签**最后已知在磁盘上**的内容（CAS 的比较基准）。
   *
   * 为什么需要：自动保存是防抖触发的，外部工具（另一个编辑器/脚本/AI）在这期间改了同一个文件时，
   * 事件驱动的分叉检测可能还没回来 → 自动保存就把旧缓冲写回去，**外部的新内容被静默覆盖**。
   * 有「最后已知磁盘内容」就能在写盘前做一次比较并交换（compare-and-swap）：
   * 磁盘已经不是你以为的那份 → 拒绝写入 → 走分叉横幅（用户的未保存版本与外部版本都保住）。
   *
   * 更新点：读盘成功（打开/外部回读）、写盘成功（写进去的就是新的磁盘事实）。
   * 缺席 = 不知道磁盘内容（如新建未落盘）→ 写盘不带比较基准（不阻塞首次落盘）。
   * 显式传 undefined = 抹掉基准（磁盘读不到时不做比较，免得把「文件没了」误报成「被改过」）。
   */
  function setTabDiskContent(tabId: string, content: string | undefined) {
    if (content === undefined) {
      delete diskContents[tabId]
      return
    }
    diskContents[tabId] = content
  }

  /** 该标签最后已知在磁盘上的内容（undefined = 未知，写盘时不带比较基准） */
  function tabDiskContent(tabId: string): string | undefined {
    return diskContents[tabId]
  }

  function setTabSaveState(tabId: string, state: SaveState) {
    if (editorContents[tabId]) {
      editorContents[tabId].saveState = state
      syncTabDirty(tabId, state)
    }
  }


  return {
    fileTree,
    fileTreeStatus,
    fileTreeError,
    selectedPath,
    tabs,
    activeTabId,
    activeFilePath,
    pinnedIds,
    editorContents,
    diskContents,
    loadFileTree,
    openTab,
    openDiffTab,
    openImageTab,
    activateVisualTab,
    setVisualTabGuard,
    closeTab,
    reorderTabs,
    toggleTabPin,
    isPinned,
    setTabContent,
    remapTabPath,
    setTabSaveState,
    setTabDiskContent,
    tabDiskContent,
  }
})