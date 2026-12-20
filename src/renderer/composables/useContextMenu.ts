import { computed, onUnmounted, ref, watch } from 'vue'
import type { FileTreeNodeData } from '@shared/types'
import { C } from '@shared/app-config'
import { registerEscapeLayer } from '../utils/escape-layers'
import { MENU_OPEN_EVENT } from './useContextMenuCoordinator'
import { useFloatingAssistantStore } from '../stores/floatingAssistant'
import { describeThrown } from '../utils/errors'
import { findTreeNode } from '../utils/tree'
import { movedWorkspacePath } from '../utils/editor-paths'
import { outlineFormatOptions, outlineFormatSpec, outlineSkeleton, skeletonKindFor, type FileFormatKind, type OutlineFormatOption } from '@shared/outline-formats'
import { hasKnownFileExtension } from '@shared/text-files'


type ChapterState = 'locked' | 'unlocked'


interface ContextMenuMessageApi {
  error: (content: string) => void
  warning: (content: string) => void
}

interface ContextMenuStatusApi {
  setStatus: (path: string, kind: 'file' | 'directory', state: ChapterState) => Promise<void>
  syncDelete: (filePath: string) => Promise<unknown>
  syncRename: (oldPath: string, newPath: string) => Promise<unknown>
  syncMove: (oldPath: string, newPath: string) => Promise<unknown>
}

export interface WorkspaceContextMenuOptions {
  loadTree: () => Promise<void>
  selectPath: (path: string) => void
  message: ContextMenuMessageApi
  status: ContextMenuStatusApi
  confirmDelete: (name: string, node?: FileTreeNodeData) => Promise<boolean>
  /** 文件树（beginCreateFor 快捷入口需要按路径定位父目录） */
  tree?: () => FileTreeNodeData[]
  /** 当前项目类型（决定 正文/ 下推荐 .txt、剧本/ 下推荐 .script 等格式） */
  projectKind?: () => 'novel' | 'screenplay' | null
}
interface FileTreeContextState {
  visible: boolean
  x: number
  y: number
  node: FileTreeNodeData | null
}

/**
 * 持有文件树上下文操作及其关联对话框的状态。
 * 文件系统规则仍留在 IPC 层；本 composable 只管瞬态 UI 状态。
 */
export function useContextMenu(options: WorkspaceContextMenuOptions) {
  /** 重命名/删除/移动成功后清理浮窗会话：旧路径条目不清会让内存随已消失的文件累积。
   *  按**子树**清理（dropConversationsUnder）：目录操作若只清精确路径，子树内文件的会话条目
   *  全部残留（主进程持久会话同款滞留，同名目录重建后绑定即命中旧历史）。
   *  尽力而为——清理失败不阻断主流程（磁盘操作已成功，返回值不得因此改变） */
  function dropFloatingConversation(path: string) {
    try {
      useFloatingAssistantStore().dropConversationsUnder(path)
    } catch (e) {
      console.warn('[useContextMenu] 浮窗会话清理失败（不阻断主流程）:', describeThrown(e))
    }
  }

  /** 重命名/移动成功：迁移浮窗会话到新路径，保留绑定文件的对话历史 */
  function remapFloatingConversation(oldPath: string, newPath: string) {
    try {
      useFloatingAssistantStore().remapConversationsUnder(oldPath, newPath)
    } catch (e) {
      console.warn('[useContextMenu] 浮窗会话迁移失败（不阻断主流程）:', describeThrown(e))
    }
  }
  const context = ref<FileTreeContextState>({ visible: false, x: 0, y: 0, node: null })
  const tree = computed(() => options.tree?.() ?? [])
  const catalogInfo = ref<{ options: Array<{ name: string; description: string }> } | null>(null)
  const createDialogVisible = ref(false)
  const createDialogType = ref<'file' | 'directory'>('file')
  const createDialogParentPath = ref('')
  const createSubmitting = ref(false)
  const createError = ref('')
  const createDirOptions = ref<Array<{ name: string; description: string }>>([])
  const createDirOptionsLoading = ref(false)
  const renameDialogVisible = ref(false)
  const renameInput = ref('')
  const renameError = ref('')
  /** 重命名提交态：renameEntry IPC 在途期间为 true（确认按钮 loading/防双击、对话框保持打开） */
  const renameSubmitting = ref(false)
  let resolveRename: ((value: string) => void) | null = null
  let rejectRename: ((reason?: unknown) => void) | null = null
  /** 目录信息请求令牌：open/close 时递增，迟到响应校验后丢弃，防止旧节点结果覆盖 catalogInfo */
  let catalogReqId = 0
  /** 树菜单的 Escape 层：菜单是瞬态浮层，必须在打开时注册到仲裁栈顶——
   *  常驻层（角色图详情/搜索）会先于宿主兜底层抢走 Esc，导致「按 Esc 关的是别的浮层」。 */
  let unregisterEscape: (() => void) | null = null

  // 重命名对话框一切「变不可见」路径统一结算挂起的 rename Promise：cancelRename 按钮之外的
  // naive modal 关闭路径（Esc/右上角 X/遮罩点击）不经过 cancelRename，无此兜底时 rename()
  // 内的 await 永久悬挂（重命名流程死锁）。提交期间（renameSubmitting）不结算：
  // IPC 失败分支会重新打开对话框并重新武装 Promise 等待重试，提前 reject 会丢失重试机会
  watch(renameDialogVisible, visible => {
    if (!visible && !renameSubmitting.value) rejectPendingRename('cancel')
  })

  /** 目录皆可建子目录（IDEA 式自由目录树，无叶目录限制） */
  const canCreateDirectory = computed(() => context.value.node?.type === 'directory')

  /** 新建文件的目录推荐格式候选项：正文→.txt；角色设计域→角色卡/思维导图/关系图；
   *  大纲域→Markdown/思维导图/时间轴；其余目录→Markdown/思维导图。新建目录恒为 null */
  const createFormatOptions = computed<OutlineFormatOption[] | null>(() =>
    createDialogType.value === 'file'
      ? outlineFormatOptions(createDialogParentPath.value, options.projectKind?.() ?? null)
      : null,
  )

  function rejectPendingRename(reason: unknown) {
    const reject = rejectRename
    resolveRename = null
    rejectRename = null
    reject?.(reason)
  }

  function resolvePendingRename(value: string) {
    const resolve = resolveRename
    resolveRename = null
    rejectRename = null
    resolve?.(value)
  }

  function close() {
    unregisterEscape?.()
    unregisterEscape = null
    context.value.visible = false
    catalogReqId++
    catalogInfo.value = null
    // 结算挂起的 rename Promise 时必须同时收起对话框：close() 存在不经 cancelRename 的入口
    // （beginCreateFor 快捷键链、remove/setChapterState 等），残留「可见但无挂起 Promise」的
    // 对话框会让 confirmRename 置 renameSubmitting 后再无复位路径（finally 只随 rename() 的
    // await 结算执行），确认按钮永久 loading、本会话后续重命名入口全部失效
    if (rejectRename) {
      rejectPendingRename('cancel')
      renameDialogVisible.value = false
    }
  }

  function open(event: MouseEvent, node: FileTreeNodeData, point?: { x: number; y: number }) {
    event.preventDefault()
    // 菜单互斥：广播打开事件，标签页/编辑器右键菜单将自行关闭。
    // 顺序敏感：EditorLayout 对同一事件的监听不校验 detail，dispatchEvent 必须先于下方
    // context.value.visible = true——window 监听同步执行，此刻菜单尚未可见，close() 为无操作；
    // 若把广播移到状态赋值之后，树菜单会打开即自关（对比 useContextMenuCoordinator 以 instanceId 过滤自身广播）
    if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(MENU_OPEN_EVENT, { detail: `tree-${Math.random().toString(36).slice(2, 9)}` }))
    }
    // 菜单高度估算单一来源 defaults/constants.json editor 段（宿主 contextMenuStyle 同源消费）
    const menuHeight = C().editor.treeMenuHeightFull
    // 键盘 contextmenu 没有指针坐标（clientX/Y=0）：由调用方传锚点（节点矩形），否则菜单落到左上角
    const anchorX = point?.x ?? event.clientX
    const anchorY = point?.y ?? event.clientY
    context.value = {
      visible: true,
      // 上界钳制防菜单溢出右/下边缘；下界钳制防极窄窗口（估算宽/高大于视口）时 min 结果为负、菜单被推出视口左上
      x: Math.max(0, Math.min(anchorX, window.innerWidth - C().editor.treeMenuEstimatedWidth)),
      y: Math.max(0, Math.min(anchorY, window.innerHeight - menuHeight)),
      node,
    }
    options.selectPath(node.path)
    // Esc 层随菜单打开注册（栈顶）：只退这一层，且不会被常驻画布层抢走
    unregisterEscape?.()
    unregisterEscape = registerEscapeLayer(() => {
      close()
      return true
    })
    // 使上一个节点在途的目录请求失效
    const reqId = ++catalogReqId
    catalogInfo.value = null
    if (node.type === 'directory') {
      void window.inkmind.editor.getCatalogChildren({ parentPath: node.path })
        .then(info => {
          // 过期防护：响应迟到时菜单已切换节点或已关闭则丢弃
          if (reqId !== catalogReqId || context.value.node?.path !== node.path) return
          catalogInfo.value = info
        })
        .catch(() => {
          if (reqId !== catalogReqId || context.value.node?.path !== node.path) return
          catalogInfo.value = null
        })
    }
  }


  function beginCreate(type: 'file' | 'directory') {
    const node = context.value.node
    if (!node || node.type !== 'directory') return

    createDialogType.value = type
    createDialogParentPath.value = node.path
    createError.value = ''
    createDirOptions.value = []

    if (type === 'directory' && !catalogInfo.value) {
      // 过期防护：末尾 close() 会递增 catalogReqId，令牌口径在此不可用；
      // 改以"对话框仍在打开且父目录未切换"判定迟到响应是否作废，
      // 防止旧节点的目录信息写入 catalogInfo/createDirOptions，让新目录的新建对话框展示旧目录的预设分类选项
      const requestParent = node.path
      createDirOptionsLoading.value = true
      void window.inkmind.editor.getCatalogChildren({ parentPath: node.path })
        .then(info => {
          if (!createDialogVisible.value || createDialogParentPath.value !== requestParent) return
          catalogInfo.value = info
          createDirOptions.value = info.options
        })
        .catch(() => {
          if (!createDialogVisible.value || createDialogParentPath.value !== requestParent) return
          createDirOptions.value = []
        })
        // finally 复用同一过期守卫：A 目录的迟到响应不得提前清掉 B 目录在途请求的 loading 标志（B 由自己的 finally 收敛）
        .finally(() => {
          if (createDialogVisible.value && createDialogParentPath.value === requestParent) createDirOptionsLoading.value = false
        })
    } else {
      createDirOptionsLoading.value = false
      createDirOptions.value = catalogInfo.value?.options ?? []
    }

    createDialogVisible.value = true
    close()
  }

  /** 指定父目录直接新建（快捷键/命令面板入口，不依赖右键上下文） */
  function beginCreateFor(type: 'file' | 'directory', parentPath: string) {
    const node = findDirectory(tree.value, parentPath)
    if (!node) return false
    // 不依赖右键上下文：清掉上一节点残留的目录信息并使其在途请求失效，
    // 否则 beginCreate 的 !catalogInfo 判定会让目录模式对话框复用其他目录的分类选项
    catalogReqId++
    catalogInfo.value = null
    context.value = { visible: false, x: 0, y: 0, node }
    beginCreate(type)
    context.value = { visible: false, x: 0, y: 0, node: null }
    return true
  }

  /** 目录查找：树遍历口径单一来源 utils/tree（此前本文件另有一份深度优先递归，
   *  与 findTreeNode 同构重复，正是 tree.ts 头注释声明已收敛的那份漂移） */
  function findDirectory(nodes: FileTreeNodeData[], path: string): FileTreeNodeData | null {
    const node = findTreeNode(path, nodes)
    return node?.type === 'directory' ? node : null
  }

  /** 新建对话框父目录的兄弟条目名清单（对话框重名即时校验用；
   *  主进程 createEntry 的 existsSync 拒绝是最终防线，本清单仅提前给出可见反馈） */
  function siblingNamesFor(parentPath: string): string[] {
    if (!parentPath || parentPath === '.') return tree.value.map(item => item.name)
    return (findDirectory(tree.value, parentPath)?.children ?? []).map(item => item.name)
  }

  /** 树刷新尽力而为（create/rename/remove/setChapterState/move 五处共用）：磁盘操作已成功，
   *  刷新失败不改变调用方返回值、不报错（对话框已关闭的场景写错误槽永不可见），
   *  由树错误态/后续变更事件收敛 */
  async function reloadTreeBestEffort(): Promise<void> {
    try {
      await options.loadTree()
    } catch {
      // 见函数注释：失败仅留痕于树错误态
    }
  }

  async function confirmCreate(data: { name: string; type: 'file' | 'directory'; formatKind?: FileFormatKind }): Promise<string | null> {
    createSubmitting.value = true
    createError.value = ''
    let createdPath: string | null = null
    try {
      let name = data.name
      let skeleton = ''
      if (data.type === 'file') {
        // 目录推荐格式只是补后缀的快捷方式：名字已带已知扩展名时以输入为准（用户可手写任意后缀创建）
        if (data.formatKind && !hasKnownFileExtension(name)) {
          name = `${name}${outlineFormatSpec(data.formatKind).ext}`
        }
        // 初始内容按最终文件名的格式给：手写后缀时以手写格式为准（在正文写 .tl 就得到可用的时间轴文件），
        // 所选格式与最终后缀一致时以所选格式为准（角色设计域的 .md 是角色卡，其它域的 .md 是普通文档）
        const skeletonKind = skeletonKindFor(name, data.formatKind)
        if (skeletonKind) {
          // 传入文件名主体（去扩展名）供骨架写入（角色卡 id/name 与导图根标题注入）
          skeleton = outlineSkeleton(skeletonKind, name.replace(/\.[^.]+$/, ''))
        }
      }
      await window.inkmind.editor.createEntry({
        parentPath: createDialogParentPath.value,
        name,
        type: data.type,
      })
      if (skeleton) {
        const parent = createDialogParentPath.value
        const filePath = parent && parent !== '.' ? `${parent}/${name}` : name
        try {
          await window.inkmind.editor.writeFile({ filePath, content: skeleton })
        } catch (error) {
          // 建条目已成功、骨架写入失败：回滚刚建的空文件，避免「文件已存在 + 创建失败」的误导态
          await window.inkmind.editor.deleteEntry({ path: filePath }).catch(() => undefined)
          throw error
        }
      }
      // 新建文件的工作空间相对路径（宿主据此默认选中并打开；根目录/'.' 时直接用条目名）
      if (data.type === 'file') {
        const parent = createDialogParentPath.value
        createdPath = parent && parent !== '.' ? `${parent}/${name}` : name
      }
      createDialogVisible.value = false
      await reloadTreeBestEffort()
    } catch (error) {
      createError.value = describeThrown(error)
    } finally {
      createSubmitting.value = false
    }
    return createdPath
  }

  /** 重命名当前节点；成功返回新路径（调用方据此重映射已打开标签），取消/失败返回 null */
  async function rename(): Promise<string | null> {
    const node = context.value.node
    // 重命名菜单项位于 canRenameEntry 门控内（EditorLayout.vue，virtual 顶层 + 受控目录不渲染），rename 不可能以此类 node 被调用
    if (!node) return null
    // 选定动作即收起菜单：菜单在模态框打开期间留在遮罩背后，取消时会在原坐标重新露出且
    // 抢占第一次 Esc（关闭的是菜单而不是模态框）。node 已快照，后续流程不依赖菜单位置。
    close()
    renameInput.value = node.name
    renameError.value = ''
    renameDialogVisible.value = true

    let finalName: string | undefined
    let nextName = ''
    // 提交-重试循环：confirmRename 置 renameSubmitting 后 resolve 出名称，IPC 失败时错误留在
    // 对话框内并重新武装 Promise 等待修改/重试/取消（与 CreateEntryDialog 的 createError 口径一致）
    for (;;) {
      try {
        // 防止并发重命名：拒绝上一个未完成的 Promise，并释放其闭包引用。
        if (rejectRename) rejectPendingRename('concurrent')
        nextName = await new Promise<string>((resolve, reject) => {
          resolveRename = resolve
          rejectRename = reject
        })
        const result = await window.inkmind.editor.renameEntry({ oldPath: node.path, newName: nextName })
        // 主进程可能对名称做净化/去重（如非法字符、同名冲突追加序号），以回传的 finalName 为准
        finalName = result.finalName
        break
      } catch (error) {
        if (error !== 'cancel' && error !== 'concurrent') {
          if (renameSubmitting.value) {
            // IPC 提交失败：对话框保持/重新打开（遮罩关闭路径下 naive 可能已同步置 false），错误就地展示供重试
            renameError.value = describeThrown(error)
            renameDialogVisible.value = true
            continue
          }
          // 生产不可达分支（注释固化，防御性保留）：renameSubmitting 由 confirmRename 置位、finally 恒定清除，
          // 提交在途的 IPC 拒绝必带 submitting=true 走对话框内错误；此分支仅覆盖「提交态标记被异常破坏」
          // 的假想形态——错误经 toast 兜底报出，避免静默吞掉
          options.message.error(`${C().uiMessages.failureGenericPrefix}：${describeThrown(error)}`)
        }
        return null
      } finally {
        renameSubmitting.value = false
      }
    }
    renameDialogVisible.value = false
    // 磁盘重命名已成功：后置同步/刷新失败不得再报"重命名失败"，也不得返回 null——
    // 调用方依赖返回值重映射已打开标签，漏映射会让旧路径标签的自动保存"复活"已改名文件
    const nextPath = `${node.path.slice(0, node.path.lastIndexOf('/') + 1)}${finalName ?? nextName}`
    close()
    remapFloatingConversation(node.path, nextPath)
    try {
      await options.status.syncRename(node.path, nextPath)
    } catch (error) {
      options.message.warning(`${C().uiMessages.failureGenericPrefix}：${describeThrown(error)}`)
    }
    await reloadTreeBestEffort()
    return nextPath
  }

  function confirmRename() {
    // 提交态防双击：IPC 在途期间重复点击/回车直接忽略
    if (renameSubmitting.value) return
    const nextName = renameInput.value.trim()
    if (!nextName) {
      renameError.value = C().uiMessages.entryNameInvalid
      return
    }
    // 本条件同时拦截路径分隔符与纯 '.'/'..' 名称（放行「第1..2章合并.md」等含内嵌 .. 的合法文件名）
    if (/[\\/]/.test(nextName) || nextName === '..' || nextName === '.') {
      renameError.value = C().uiMessages.entryNameSeparator
      return
    }
    renameError.value = ''
    // 无挂起 Promise 即无提交对象（对话框可见性异常/close() 已结算）：置 renameSubmitting 会
    // 永久卡死提交态（复位只发生在 rename() 的 await 结算处），此处直接忽略。
    // 校验分支留在守卫之前：名称合法性提示与提交对象无关，不因对话框态异常而消失
    if (!resolveRename) return
    // 对话框保持打开直至 IPC 结算（成功关闭/失败就地报错），提交期间禁止二次确认
    renameSubmitting.value = true
    resolvePendingRename(nextName)
  }

  function cancelRename() {
    // 提交期间禁止取消：IPC 已飞行，中途关闭对话框会让失败分支无处落地（按钮侧由宿主 :disabled 同步锁定）
    if (renameSubmitting.value) return
    renameDialogVisible.value = false
    rejectPendingRename('cancel')
  }

  /** 删除当前节点；成功返回 true（调用方据此关闭对应标签，防止自动保存"复活"旧路径） */
  async function remove(): Promise<boolean> {
    const node = context.value.node
    // 删除菜单项位于 v-if="!virtual" 门控内（EditorLayout.vue），虚拟顶层节点时按钮不渲染，remove 不可能以 virtual node 被调用；受控目录允许删除（主进程已放行，映射由写入路径自愈）
    if (!node) return false
    // 同 rename：先收起菜单再弹确认框，取消后不得留下指向旧节点的浮层
    close()
    if (!await options.confirmDelete(node.name, node)) return false
    try {
      await window.inkmind.editor.deleteEntry({ path: node.path })
    } catch (error) {
      options.message.error(`${C().uiMessages.failureGenericPrefix}：${describeThrown(error)}`)
      return false
    }
    // 磁盘删除已成功：同步/刷新失败不改变返回值（调用方据此关闭旧路径标签，
    // 漏关闭会让自动保存在旧路径"复活"已删除文件）
    close()
    dropFloatingConversation(node.path)
    try {
      await options.status.syncDelete(node.path)
    } catch (error) {
      options.message.warning(`${C().uiMessages.failureGenericPrefix}：${describeThrown(error)}`)
    }
    await reloadTreeBestEffort()
    return true
  }

  async function setChapterState(state: ChapterState) {
    const node = context.value.node
    if (!node) return
    const kind = node.type === 'directory' ? 'directory' : 'file'
    try {
      await options.status.setStatus(node.path, kind, state)
    } catch (error) {
      options.message.error(`${C().uiMessages.failureGenericPrefix}：${describeThrown(error)}`)
      return
    }
    // 状态写入已成功：树刷新失败属尽力而为，不得再报"更新状态失败"（与 rename/remove 的 loadTree 口径一致）
    // 生效状态由树刷新统一重算（目录锁定要向下传播到每个后代节点），此处只标记自身
    node.status = state
    close()
    await reloadTreeBestEffort()
  }

  /** 移动文件；成功返回新路径（调用方据此重映射已打开标签），IPC 失败返回 null */
  async function move(sourcePath: string, targetDirPath: string): Promise<string | null> {
    let finalPath: string | undefined
    try {
      const response = await window.inkmind.editor.moveEntry({ srcPath: sourcePath, destDirPath: targetDirPath })
      finalPath = response.finalPath
    } catch (error) {
      options.message.error(`${C().uiMessages.failureGenericPrefix}：${describeThrown(error)}`)
      return null
    }
    // 同步/刷新失败不改变返回值（调用方以非 null 的 nextPath 重映射已打开标签，
    // 漏映射会让自动保存写回旧路径"复活"文件）
    const nextPath = movedWorkspacePath(sourcePath, targetDirPath, finalPath)
    // 磁盘移动已成功：浮窗会话随路径迁移，保留对话历史
    remapFloatingConversation(sourcePath, nextPath)
    try {
      await options.status.syncMove(sourcePath, nextPath)
    } catch (error) {
      options.message.warning(`${C().uiMessages.failureGenericPrefix}：${describeThrown(error)}`)
    }
    await reloadTreeBestEffort()
    return nextPath
  }
  /** 递归设置全部目录后代的展开态（expandAll/collapseAll 共用递归体，单点维护） */
  function setExpandedAll(node: FileTreeNodeData, expanded: boolean) {
    if (node.type !== 'directory' || !node.children) return
    node.expanded = expanded
    for (const child of node.children) {
      setExpandedAll(child, expanded)
    }
  }

  /** 递归展开全部目录后代 */
  function expandAll(node: FileTreeNodeData) {
    setExpandedAll(node, true)
  }

  /** 递归折叠全部目录后代 */
  function collapseAll(node: FileTreeNodeData) {
    setExpandedAll(node, false)
  }

  onUnmounted(() => {
    unregisterEscape?.()
    unregisterEscape = null
  })

  return {
    context,
    canCreateDirectory,
    createDialogVisible,
    createDialogType,
    createDialogParentPath,
    createSubmitting,
    createError,
    createDirOptions,
    createDirOptionsLoading,
    createFormatOptions,
    renameDialogVisible,
    renameInput,
    renameError,
    renameSubmitting,
    open,
    close,
    beginCreate,
    beginCreateFor,
    siblingNamesFor,
    confirmCreate,
    rename,
    confirmRename,
    cancelRename,
    remove,
    setChapterState,
    move,
    expandAll,
    collapseAll,
  }

}
