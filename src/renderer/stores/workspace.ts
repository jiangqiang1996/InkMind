import { defineStore } from 'pinia'
import { ref } from 'vue'
import { discreteMessage } from '../composables/discrete'
import type { NovelItem, CreateNovelRequest, WorkTrack } from '@shared/types'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
import { describeThrown } from '../utils/errors'

type NovelListStatus = 'loading' | 'empty' | 'loaded' | 'error'
type CreateDialogStatus = 'closed' | 'open' | 'submitting' | 'closing'
type DeleteDialogStatus = 'closed' | 'open' | 'submitting' | 'closing'

/** 导出进度订阅的退订句柄（模块级单例）：store 工厂在 HMR/测试里会重复执行，
 *  每次重新订阅前先退掉上一份，避免同一事件桥叠加多个监听。 */
let exportProgressUnsubscribe: (() => void) | null = null

export const useWorkspaceStore = defineStore('workspace', () => {
  // 状态
  const novels = ref<NovelItem[]>([])
  /** 当前列表页签：小说 / 剧本两个独立列表（记忆到 localStorage） */
  const LIST_KIND_STORAGE_KEY = 'inkmind.listKind'
  function readSavedListKind(): WorkTrack {
    try {
      const value = localStorage.getItem(LIST_KIND_STORAGE_KEY)
      return value === 'screenplay' ? 'screenplay' : 'novel'
    } catch {
      return 'novel'
    }
  }
  const listKind = ref<WorkTrack>(readSavedListKind())
  function setListKind(kind: WorkTrack): void {
    listKind.value = kind
    try {
      localStorage.setItem(LIST_KIND_STORAGE_KEY, kind)
    } catch {
      // localStorage 不可用时仅在当前会话生效
    }
  }
  const listStatus = ref<NovelListStatus>('loading')
  const listError = ref<string>('')
  const workspacePath = ref<string>('')
  // 工作空间路径加载态：'ready' 前 NovelListView 不得渲染「先设置工作空间」引导（防加载期误闪）；
  // 'error' = getPath IPC 失败——与「未配置」严格区分，视图渲染错误态+重试而非设置引导
  // （把读取失败误报为未配置会诱导用户重选目录，触发一次非预期的全量工作空间迁移）
  const pathStatus = ref<'loading' | 'ready' | 'error'>('loading')
  const pathError = ref<string>('')
  // 正在打开的集合（按 novelId 独立计入：多本可并行打开互不覆盖；打开按钮 loading/防重点击态）
  const openingNovelIds = ref<Set<string>>(new Set())
  // 导出/导入在途态：导出按 novelId 细粒度锁定单卡按钮，导入为全局单例（对话框互斥）
  const exportingNovelIds = ref<Set<string>>(new Set())
  /** 导出进度投影（novelId → done/total）：主进程节流推送，卡片转圈升级为可感知进度 */
  const exportProgress = ref<Record<string, { done: number; total: number }>>({})
  const importing = ref(false)
  // 对话框状态
  const createDialogVisible = ref(false)
  const createDialogStatus = ref<CreateDialogStatus>('closed')
  const createDialogError = ref<string>('')
  
  const deleteDialogVisible = ref(false)
  const deleteDialogStatus = ref<DeleteDialogStatus>('closed')
  const deleteDialogError = ref<string>('')
  /** 待删除小说（单本与批量共用同一对话框；空数组=无目标） */
  const novelsToDelete = ref<NovelItem[]>([])
  /** 扫描工作空间在途（按钮 loading 与重入互斥） */
  const scanning = ref(false)
  /** 列表窗动作结果提示文案（真源 defaults/constants.json novelListUi.feedback） */
  const FEEDBACK = C().novelListUi.feedback
  let pathRequestVersion = 0
  let listRequestVersion = 0
  

  /** 列表刷新。silent = 后台推送/动作后刷新：保留当前卡片与滚动位置，不把整页打回骨架屏；
   *  瞬时 IPC 失败也保留已加载列表（错误只在没有任何可显示内容时呈现，避免把正常配置误报成读取失败）。 */
  async function loadNovels(options: { silent?: boolean } = {}) {
    const version = ++listRequestVersion
    const silent = options.silent === true
    if (!silent) listStatus.value = 'loading'
    listError.value = ''
    try {
      const resp = await window.inkmind.workspace.listNovels()
      if (version !== listRequestVersion) return
      const list = resp?.novels
      const result = Array.isArray(list) ? list : []
      novels.value = result
      listStatus.value = result.length === 0 ? 'empty' : 'loaded'
    } catch (e) {
      if (version !== listRequestVersion) return
      if (silent && (listStatus.value === 'loaded' || listStatus.value === 'empty')) {
        console.warn('[workspace] 后台刷新小说列表失败，保留现有列表:', describeThrown(e))
        return
      }
      listError.value = describeThrown(e)
      listStatus.value = 'error'
    }
  }

  async function createNovel(data: CreateNovelRequest) {
    if (createDialogStatus.value === 'submitting' || createDialogStatus.value === 'closing') return
    createDialogStatus.value = 'submitting'
    createDialogError.value = ''
    try {
      const result = await window.inkmind.workspace.createNovel(data)
      // ST-create-dialog：submitting→closing（IPC 返回成功）；closing→closed 由组件动画完成触发
      createDialogStatus.value = 'closing'
      // 成功反馈与导入/导出口径统一（对话框关闭+列表刷新之外的显式确认）；
      // 书名以记录回传值为准（留空建书时 main 落占位名）
      discreteMessage.success(`已创建「${result.novel.name}」`)
      // 新建成功后自动切到对应列表页签，保证新作品立即可见
      const createdKind = result.novel.kind ?? data.kind
      if (createdKind === 'novel' || createdKind === 'screenplay') setListKind(createdKind)
      // 列表刷新与弹窗收口解耦：刷新是独立的数据面动作，其迟滞/失败不得拖住 closing→closed，
      // 否则用户看到「已创建成功但对话框一直不关、按钮常驻 loading」（loadNovels 内部已 catch
      // 并落 listStatus='error'，此处不阻塞即无未处理拒绝）
      void loadNovels({ silent: true })
    } catch (e) {
      createDialogError.value = describeThrown(e)
      createDialogStatus.value = 'open'
    }
  }

  /** 批量删除（单本删除 = 长度为 1 的 novelIds）：
   *  主进程逐本隔离失败（novel-ops.deleteNovels 返回 deleted/failed），因此「有删除成功」即收口对话框，
   *  全部失败时留在对话框内展示原因，避免已删的收口、没删的失联 */
  async function deleteNovels(novelIds: readonly string[], deleteFiles: boolean) {
    // 重入守卫与 createNovel 同口径：closing 态（IPC 已成功、动画未结束）同样拒绝二次提交，
    // 否则快速二次点击「确认删除」会再入一次删除 IPC（状态机口径不对称）
    if (deleteDialogStatus.value === 'submitting' || deleteDialogStatus.value === 'closing') return
    const targets = [...new Set(novelIds)]
    if (targets.length === 0) return
    const names = novelsToDelete.value.filter(novel => targets.includes(novel.id)).map(novel => novel.name)
    deleteDialogStatus.value = 'submitting'
    deleteDialogError.value = ''
    try {
      // IPC 整请求失败（工作空间未初始化/参数非法/记录文件损坏）走 throw：catch 即完整失败面。
      // 逐本失败不走异常，落在响应的 failed 里（删除不可回滚，必须让用户看到哪几本没删掉）
      const result = await window.inkmind.workspace.deleteNovels({ novelIds: targets, deleteFiles })
      const deleted = Array.isArray(result?.deleted) ? result.deleted : []
      const failed = Array.isArray(result?.failed) ? result.failed : []
      if (deleted.length === 0) {
        // 失败原因必须可读：主进程可能给出空/空白 reason（历史缺陷：?? 只挡 null/undefined，
        // 空串会落到对话框上「什么都不显示」而用户无从判断——对话框静默停留、删除无法推进）
        const reason = (failed[0]?.reason ?? '').trim()
        deleteDialogError.value = reason || FEEDBACK.deleteFailedFallback
        deleteDialogStatus.value = 'open'
        return
      }
      // ST-delete-dialog：submitting→closing（IPC 返回成功）；closing→closed 由组件动画完成触发
      deleteDialogStatus.value = 'closing'
      // 删除的目录名/失败原因是用户自由文本：占位符替换单源 replacePlaceholder
      const deletedName = names.length === 1 ? names[0] : ''
      discreteMessage.success(deletedName
        ? replacePlaceholder(FEEDBACK.deletedOne, '{name}', deletedName)
        : replacePlaceholder(FEEDBACK.deletedMany, '{count}', String(deleted.length)))
      if (failed.length > 0) {
        const reason = (failed[0]?.reason ?? '').trim() || FEEDBACK.deleteFailedFallback
        discreteMessage.warning(replacePlaceholder(
          replacePlaceholder(
            replacePlaceholder(FEEDBACK.deletedPartial, '{count}', String(deleted.length)),
            '{failed}', String(failed.length),
          ),
          '{reason}', reason,
        ))
      }
      // 前提：loadNovels 内部 catch 不外抛，刷新失败不得回退/阻塞 closing 状态（否则对话框状态机悬空）
      await loadNovels({ silent: true })
    } catch (e) {
      deleteDialogError.value = describeThrown(e)
      deleteDialogStatus.value = 'open'
    }
  }

  /** 扫描工作空间：把根下已有但未登记的小说目录收编进列表（删除小说不删文件，删掉的由此找回）。
   *  识别口径与启动收编同源（纯程序判定）；零新增时只提示不重渲染 */
  async function scanNovels() {
    if (scanning.value) return
    scanning.value = true
    try {
      const result = await window.inkmind.workspace.scanNovels()
      const adopted = Array.isArray(result?.adopted) ? result.adopted : []
      discreteMessage.success(adopted.length === 0
        ? FEEDBACK.scanNone
        : replacePlaceholder(FEEDBACK.scanFound, '{count}', String(adopted.length)))
      await loadNovels({ silent: true })
    } catch (e) {
      discreteMessage.error(describeThrown(e, FEEDBACK.scanFailedFallback))
    } finally {
      scanning.value = false
    }
  }

  async function openNovel(novelId: string) {
    // 仅拦同一本的重复点击（双击/连点）：不同书可并行开窗；全局单飞会让点另一张卡变成静默空操作
    if (openingNovelIds.value.has(novelId)) return
    openingNovelIds.value.add(novelId)
    try {
      await window.inkmind.workspace.openNovel({ novelId })
    } catch (e) {
      // 仅经 toast 反馈：listError 只在 listStatus === 'error' 时渲染，loaded 态写入永不可见（死写入），
      // 且会被下一次 loadNovels 清空——错误状态与提示二选一，不双写
      discreteMessage.error(describeThrown(e))
    } finally {
      openingNovelIds.value.delete(novelId)
    }
  }

  /** 导出指定小说为 zip 包（保存对话框由主进程弹出）。
   *  取消静默返回；成功/失败均经离散 toast 反馈（导出无列表态变更，不触碰 listError） */
  async function exportNovel(novelId: string) {
    // 同一本的重复点击拦在本地（按钮已 loading；主进程还有第二道在途去重）；不同书允许各自导出
    if (exportingNovelIds.value.has(novelId)) return
    exportingNovelIds.value.add(novelId)
    try {
      const result = await window.inkmind.workspace.exportNovel({ novelId })
      if (result.canceled) return
      // skippedFiles = 超限跳过（单文件/累计上限）：明说跳过数，导出包缺文件不能让用户以为完整
      discreteMessage.success(result.skippedFiles > 0 ? `已导出到：${result.path}（已跳过 ${result.skippedFiles} 个超限文件）` : `已导出到：${result.path}`)
    } catch (e) {
      discreteMessage.error(describeThrown(e, '导出小说失败'))
    } finally {
      exportingNovelIds.value.delete(novelId)
      delete exportProgress.value[novelId]
    }
  }

  /** 从 zip 包导入作品（小说/剧本共用，类型由包内 manifest 决定；打开对话框由主进程弹出）：成功后刷新列表。
   *  取消静默返回；renamedFrom 非空 = manifest 书名含非法字符被回退为合法展示名（书号解耦后同名直接放行，无派生） */
  async function importNovel() {
    if (importing.value) return
    importing.value = true
    try {
      const result = await window.inkmind.workspace.importNovel()
      if (result.canceled) return
      // renamedFrom 语义 = manifest 书名非法被回退（书名允许重复，同名直接放行）
      const renamed = result.renamedFrom
        ? `（原名「${result.renamedFrom}」含非法字符，已回退）`
        : ''
      // 包内 manifest 自带作品类型：同一导入功能同时服务小说与剧本，提示按实际类型称呼
      const kindLabel = result.novel.kind === 'screenplay' ? '剧本' : '小说'
      discreteMessage.success(`已导入${kindLabel}：${result.novel.name}${renamed}`)
      await loadNovels({ silent: true })
    } catch (e) {
      discreteMessage.error(describeThrown(e, '导入作品失败'))
    } finally {
      importing.value = false
    }
  }

  /** 书籍信息更新（书名/作者名）：成功后刷新列表；错误经 toast 反馈（与 openNovel 同口径，
   *  调用方——列表卡片/工作台面包屑——据返回值决定编辑态是否收起） */
  async function updateNovelMeta(novelId: string, patch: { name?: string; author?: string }): Promise<boolean> {
    try {
      await window.inkmind.workspace.updateNovelMeta({ novelId, ...patch })
      await loadNovels({ silent: true })
      discreteMessage.success('书籍信息已更新')
      return true
    } catch (e) {
      discreteMessage.error(describeThrown(e, '更新书籍信息失败'))
      return false
    }
  }

  async function loadWorkspacePath(options: { silent?: boolean } = {}) {
    const version = ++pathRequestVersion
    const silent = options.silent === true
    if (!silent) pathStatus.value = 'loading'
    pathError.value = ''
    try {
      const result = await window.inkmind.workspace.getPath()
      if (version !== pathRequestVersion) return
      workspacePath.value = typeof result?.path === 'string' ? result.path : ''
      pathStatus.value = 'ready'
    } catch (e) {
      if (version !== pathRequestVersion) return
      console.error('加载工作空间路径失败:', e)
      // 后台刷新失败不得把已就绪的工作空间打回错误态（列表会被整块替换成「读取失败」）
      if (silent && pathStatus.value === 'ready') return
      pathError.value = describeThrown(e, '读取工作空间配置失败')
      pathStatus.value = 'error'
    }
  }

  function showCreateDialog() {
    createDialogVisible.value = true
    createDialogStatus.value = 'open'
    createDialogError.value = ''
  }

  function hideCreateDialog() {
    createDialogVisible.value = false
    createDialogStatus.value = 'closed'
    createDialogError.value = ''
  }

  function showDeleteDialog(novels: readonly NovelItem[]) {
    novelsToDelete.value = [...novels]
    deleteDialogVisible.value = true
    deleteDialogStatus.value = 'open'
    deleteDialogError.value = ''
  }

  function hideDeleteDialog() {
    deleteDialogVisible.value = false
    deleteDialogStatus.value = 'closed'
    deleteDialogError.value = ''
    novelsToDelete.value = []
  }

  // 导出进度订阅（store 工厂每应用执行一次；早于任何导出发起，迟到事件按 novelId 投影）：
  // 主进程 200ms 节流推送 { novelId, done, total }，导出收口（finally）即清条目。
  // 环境守卫：非应用环境（无 window 桥）跳过订阅，进度投影保持空表。
  // 重订阅前先退掉旧的：HMR/测试会重复执行工厂，不退订则监听叠加、旧 store 的投影继续被写入。
  if (typeof window !== 'undefined') {
    exportProgressUnsubscribe?.()
    exportProgressUnsubscribe = window.inkmind?.workspace?.onNovelExportProgress?.(payload => {
      exportProgress.value = { ...exportProgress.value, [payload.novelId]: { done: payload.done, total: payload.total } }
    }) ?? null
  }

  return {
    novels,
    listKind,
    setListKind,
    listStatus,
    listError,
    workspacePath,
    pathStatus,
    pathError,
    openingNovelIds,
    createDialogVisible,
    createDialogStatus,
    createDialogError,
    deleteDialogVisible,
    deleteDialogStatus,
    deleteDialogError,
    novelsToDelete,
    scanning,
    loadNovels,
    createNovel,
    deleteNovels,
    scanNovels,
    openNovel,
    exportingNovelIds,
    exportProgress,
    importing,
    exportNovel,
    importNovel,
    updateNovelMeta,
    loadWorkspacePath,
    showCreateDialog,
    hideCreateDialog,
    showDeleteDialog,
    hideDeleteDialog
  }
})
