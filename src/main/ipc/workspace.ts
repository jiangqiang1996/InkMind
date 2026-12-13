// 01-workspace IPC 处理器（01-workspace ui-ux.md §9.2 IPC 端点）
import { ipcMain, dialog, Notification, BrowserWindow } from 'electron'
import { join, relative, sep, isAbsolute } from 'node:path'
import { readdir, stat, rm, readFile } from 'node:fs/promises'
import { C } from '../../shared/app-config.js'
import type { WindowManager } from '../window-manager.js'
import type { NovelItem } from '../../shared/types/index.js'
import { getWorkspaceRoot, getAppConfigPath, adoptUnregisteredNovels } from '../fs/workspace-init.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { listNovels, createNovel, deleteNovels, touchNovelOpened, pathTraversalRegex, upsertNovelRecord, updateNovelMeta, getNovelRecord, validateAuthorName, listNovelRecords, ensureNovelTrack, ensureScreenplayTrack, normalizeWorkTracks, type NovelDeletionReport } from '../fs/novel-ops.js'
import { findNovelDeletionBlockReason } from '../fs/novel-busy-guard.js'
import { findNovelCover } from '../fs/novel-cover.js'
import { createPipelineFromTemplate } from '../pipeline/template-store.js'
import { isImportRunning } from '../agent/import-staging.js'
import { requireRecord, requireStringArray } from './validation.js'
import { exportNovelArchive, importNovelArchive, sanitizeFileName } from '../fs/transfer.js'
import { resolveAppVersion } from '../app-version.js'
import { writeLog } from '../logger.js'
import {
  clearTaskReadAuthorizationForNovel,
  isContextPathApproved,
  issueContextSelectionTicket,
  issueNativeSelectionTicket,
  rawPath,
} from '../agent/task-read-grant.js'

import { describeError } from '../../shared/error-text.js'
function requireNovelId(data: unknown): string {
  const input = requireRecord(data, data === null || data === undefined ? '参数不能为空' : '参数无效')
  if (typeof input.novelId !== 'string' || !input.novelId.trim() || pathTraversalRegex().test(input.novelId)) {
    throw new Error('无效的小说 ID')
  }
  // 返回 trim 后的值：校验用 trim 值而返回原值时，带空格 ID 会在下游严格相等比对（如 novels.find）失配报「小说不存在」
  return input.novelId.trim()
}

function assertNovelWindowAccess(windowManager: WindowManager, event: { sender: Electron.WebContents } | null | undefined, novelId: string): void {
  if (!event?.sender) return
  const senderNovelId = windowManager.getNovelIdByWebContents(event.sender)
  if (senderNovelId && senderNovelId !== novelId) throw new Error('无权操作其它小说')
}

/** 目录/文件选择对话框挂到发起窗口（模态归属）：无父窗口时对话框独立于应用窗口层级，
 *  Windows 上可能藏到主窗口后面，用户表现为「按钮无响应」。sender 窗口已销毁时回退无父对话框 */
function showOpenDialogFor(event: Electron.IpcMainInvokeEvent, options: Electron.OpenDialogOptions): Promise<Electron.OpenDialogReturnValue> {
  const parent = BrowserWindow.fromWebContents(event.sender)
  return parent && !parent.isDestroyed() ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options)
}

/** 保存对话框挂到发起窗口（showOpenDialogFor 同口径的模态归属）：
 *  导出车道（editor:export-book 整书导出）复用同一模态归属口径，跨 ipc 模块导出 */
export function showSaveDialogFor(event: Electron.IpcMainInvokeEvent, options: Electron.SaveDialogOptions): Promise<Electron.SaveDialogReturnValue> {
  const parent = BrowserWindow.fromWebContents(event.sender)
  return parent && !parent.isDestroyed() ? dialog.showSaveDialog(parent, options) : dialog.showSaveDialog(options)
}

/** 删除小说前关闭其工作台窗口并等待 closed（批量删除逐本调用；单本删除即长度为 1 的批量）。
 *  删除以列表窗口的确认为权威：destroy 跳过小说窗口 beforeunload 的未保存确认对话框
 *  （被删小说的缓冲改动注定随目录销毁，弹保存确认无意义且用户思考超时会与删盘竞态——
 *  旧 2s 超时兜底删盘后残留窗口的自动保存会把已删目录「复活」成半截孤儿目录）。
 *  destroy 仍触发 'closed' → disposeNovelWindow 照常清理 watcher/会话/版本库，
 *  等待 closed 后再删盘保证资源先释放；窗口未打开时 closeNovelWindow 为无操作兜底。
 *  'closed' 无超时兜底会让 handler 永挂（删除按钮悬空）：与 MIGRATE 同口径经 constants.json（C().misc）超时 */
async function closeNovelWindowForDeletion(windowManager: WindowManager, novelId: string): Promise<void> {
  const { migrationWindowCloseTimeoutMs } = C().misc
  // getWebContents 的契约是事件投递定位而非窗口归属查询：__global__ 伪会话与「仅有后台会话
  // （backgroundCwd 登记）的小说」都会回退返回列表窗 webContents。把它当作待销毁小说窗直接 destroy
  // 会销毁应用主窗口（destroy 跳过 beforeunload，且小说存在性校验在其后，无法回滚）。
  // 归属复核经 getNovelIdByWebContents 单一来源（只认 novelWindows 注册表）：
  // 非该小说自身的窗口一律不销毁，交下方 closeNovelWindow（同源注册表，无注册即无操作）兜底
  const webContents = windowManager.getWebContents(novelId)
  const win = webContents && windowManager.getNovelIdByWebContents(webContents) === novelId
    ? BrowserWindow.fromWebContents(webContents)
    : null
  if (win && !win.isDestroyed()) {
    const closed = windowManager.waitForWindowClosed(win, migrationWindowCloseTimeoutMs)
    win.destroy()
    await closed
    return
  }
  // 兜底关窗同样等待 closed（closeNovelWindow 返回被关闭的窗口实例）：
  // 注册表中仍有实例时 close() 异步完成，不等待即删盘会与其 teardown 写入竞态
  const fallbackWin = windowManager.closeNovelWindow(novelId)
  if (fallbackWin && !fallbackWin.isDestroyed()) {
    await windowManager.waitForWindowClosed(fallbackWin, migrationWindowCloseTimeoutMs)
  }
}

// 应用版本解析已收编 src/main/app-version.ts（resolveAppVersion，与 ipc/settings.ts 导出清单共用
// 单一实现，消除两份逐字符重复与 '0.0.0' 占位双写），本文件经顶部 import 消费

/** 导出包 zip 扩展名（保存对话框 defaultPath 与 filters 共用；archiveExtension 真源含前导点） */
function zipExtension(): string {
  return C().transfer.archiveExtension.replace(/^\./, '')
}

/** 展示中的系统通知实例：仅局部变量引用会被 GC 提前关闭，模块级持有至 close */
const activeNotifications = new Set<Notification>()


/** pick 模式 → 原生对话框属性（file/files/directories 三分支；context 在上方已提前返回，不在此表） */
const PICK_DIALOG_PROPERTIES: Record<'file' | 'files' | 'directories', NonNullable<Electron.OpenDialogOptions['properties']>> = {
  file: ['openFile'],
  files: ['openFile', 'multiSelections'],
  directories: ['openDirectory', 'multiSelections', 'createDirectory'],
}

// skipped 记录统一走 cap：collectFiles 与 pick-external-files 顶层循环共用，
// 避免同 handler 内两套口径导致 skipped 数组无界增长并整体经 IPC 序列化返回
function pushSkipped(skipped: Array<{ path: string; reason: string }>, path: string, reason: string): void {
  if (skipped.length < C().limits.externalPickMaxSkippedRecords) skipped.push({ path, reason })
}

/**
 * 递归收集目录下文件（深度语义：currentDepth 从 0 起，最多进入 limits.externalPickMaxDepth 层子目录；
 * 循环内 currentDepth >= externalPickMaxDepth 时不再下钻，仅记录 depth_exceed）。
 */
async function collectFiles(dirPath: string, currentDepth: number, files: string[], skipped: Array<{ path: string; reason: string }>): Promise<void> {
  let entries
  try {
    entries = await readdir(dirPath, { withFileTypes: true })
  } catch (err) {
    // 目录不存在视为空收集；权限/句柄等真实故障留痕后再降级（status-store countTxtFiles 同口径）
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('[workspace] 外部目录读取失败（按空目录处理）:', dirPath, err)
    }
    return
  }
  for (const entry of entries) {
    const absPath = join(dirPath, entry.name)
    if (entry.isDirectory()) {
      // 文件数已达上限：不再下钻子目录，只记一条汇总 skipped
      if (files.length >= C().limits.externalPickMaxFileCount) pushSkipped(skipped, absPath, 'count_exceed')
      else if (currentDepth >= C().limits.externalPickMaxDepth) pushSkipped(skipped, absPath, 'depth_exceed')
      else await collectFiles(absPath, currentDepth + 1, files, skipped)
    } else if (entry.isFile()) {
      if (files.length >= C().limits.externalPickMaxFileCount) {
        pushSkipped(skipped, absPath, 'count_exceed')
        continue
      }
      try {
        const stats = await stat(absPath)
        if (stats.size > C().limits.externalPickMaxFileSize) {
          pushSkipped(skipped, absPath, 'size_exceed')
          continue
        }
        files.push(absPath)
      } catch {
        // stat 失败（占用/权限/竞态删除）：记入 skipped 供渲染层提示——静默丢弃会让
        // 用户「选了但没出现」且无任何解释（与 depth/count/size 三类同口径）
        pushSkipped(skipped, absPath, 'unreadable')
      }
    } else {
      // 符号链接等特殊条目：withFileTypes 下 isDirectory()/isFile() 均为 false，
      // 不静默丢弃，与其他排除口径一致记入 skipped
      pushSkipped(skipped, absPath, 'unsupported_type')
    }
  }
}

export function registerWorkspaceIpc(windowManager: WindowManager): void {
  // 外部选择批准记录随小说窗口生命周期清理；selection ticket 本身由一次性消费清理。
  windowManager.onNovelWindowClosed?.(novelId => clearTaskReadAuthorizationForNovel(novelId))

  // EP-01-list-novels：查询小说列表
  ipcMain.handle(C().ipcChannels.WORKSPACE_LIST_NOVELS, async () => {
    const root = await getWorkspaceRoot()
    if (!root) return { novels: [] }
    return { novels: await listNovels(root, getAppConfigPath()) }
  })

  // EP-01-create-novel：新建小说 + 初始化目录（R5）
  ipcMain.handle(C().ipcChannels.WORKSPACE_CREATE_NOVEL, async (_event, data: unknown) => {
    const root = await getWorkspaceRoot()
    if (!root) throw new Error('工作空间未初始化')
    const input = requireRecord(data, '创建小说参数无效')
    // 书名可选（书号解耦）：缺省/null/空白落占位名，进入工作台后可改；允许重名（目录名=随机 ID 天然隔离）
    if (input.name !== undefined && input.name !== null && typeof input.name !== 'string') throw new Error('小说名称无效')
    // 作者名可选（留空使用全局默认作者名，契约 §2）：规则校验均经
    // validateAuthorName 单源（trim/拒 \0/限 authorNameMaxLength，中文错误文案），handler 先行校验
    // 使非法入参在入口拒绝（createNovel 内部同函数复核幂等）
    if (input.author !== undefined && input.author !== null && typeof input.author !== 'string') throw new Error('作者名无效')
    const author = typeof input.author === 'string' ? validateAuthorName(input.author) : ''
    // 模板 id 可选：缺省 = 空白骨架（只建空书，区块树由作者自建）
    if (input.templateId !== undefined && input.templateId !== null && typeof input.templateId !== 'string') throw new Error('流水线模板无效')
    const templateId = typeof input.templateId === 'string' ? input.templateId : ''
    const novel = await createNovel(root, {
      ...(typeof input.name === 'string' ? { name: input.name } : {}),
      ...(author ? { author } : {}),
      // 兼容旧调用：未传 tracks 时不在请求里落字段，novel-ops 内部按小说轨兜底
      ...(input.tracks !== undefined ? { tracks: normalizeWorkTracks(input.tracks) } : {}),
    }, getAppConfigPath())
    // 模板的唯一作用是快速初始化流水线的区块树：建书即落一条同名流水线，作者可随时改删。
    // 建书与模板落地不是同一提交单元：模板引用失效（如自定义代理已删除）时降级为告警留痕，
    // 书照常建成返回、列表照常刷新（与全局助手建书路径同口径），模板可后补
    if (templateId) {
      try {
        await createPipelineFromTemplate(novel.path, join(root, INKMIND_DIR), novel.id, novel.name, templateId)
      } catch (error) {
        writeLog('warn', 'workspace', `建书模板初始化失败（书已建成，模板可后补）: id=${novel.id} template=${templateId} detail=${describeError(error)}`)
      }
    }
    windowManager.broadcastNovelsChanged()
    return { novel }
  })

  // EP-01-ensure-novel：纯剧本作品显式开启小说轨（幂等；只补缺失目录，不写种子文件）
  ipcMain.handle(C().ipcChannels.WORKSPACE_ENSURE_NOVEL, async (event, data: unknown) => {
    const novelId = requireNovelId(data)
    assertNovelWindowAccess(windowManager, event, novelId)
    const root = await getWorkspaceRoot()
    if (!root) throw new Error('工作空间未初始化')
    const novel = await getNovelRecord(root, novelId, getAppConfigPath())
    if (!novel) throw new Error('小说不存在或已从列表移除')
    const result = await ensureNovelTrack(novel.path)
    windowManager.broadcastNovelsChanged()
    return result
  })

  // EP-01-ensure-screenplay：已有作品显式开启剧本轨（幂等；绝不覆盖作者文件）
  ipcMain.handle(C().ipcChannels.WORKSPACE_ENSURE_SCREENPLAY, async (event, data: unknown) => {
    const novelId = requireNovelId(data)
    assertNovelWindowAccess(windowManager, event, novelId)
    const root = await getWorkspaceRoot()
    if (!root) throw new Error('工作空间未初始化')
    const novel = await getNovelRecord(root, novelId, getAppConfigPath())
    if (!novel) throw new Error('小说不存在或已从列表移除')
    const result = await ensureScreenplayTrack(novel.path)
    windowManager.broadcastNovelsChanged()
    return result
  })

  // 列表卡片封面位：按 novelId 读取「设计/封面设计」下最新一张封面图（入参无路径，目录由记录 + 围栏解析）
  ipcMain.handle(C().ipcChannels.WORKSPACE_COVER_READ, async (_event, data: unknown) => {
    const novelId = requireNovelId(data)
    const root = await getWorkspaceRoot()
    if (!root) return { success: false as const, reason: '工作空间未初始化' }
    // 单条记录 + 记录路径围栏（刻意不用 listNovels：那是列表全量装配（逐本扫正文计数），
    // 逐卡取封面会退化成 N² 次目录扫描）
    let novel: NovelItem | null
    try {
      novel = await getNovelRecord(root, novelId, getAppConfigPath())
    } catch (error) {
      writeLog('warn', 'workspace', `封面读取定位失败: id=${novelId} detail=${describeError(error)}`)
      return { success: false as const, reason: '小说不存在或已从列表移除' }
    }
    if (!novel) return { success: false as const, reason: '小说不存在或已从列表移除' }
    const cover = await findNovelCover(novel.path)
    if (!cover) return { success: false as const, reason: '未找到封面图' }
    if (cover.sizeBytes > C().imageGeneration.maxFileSizeBytes) {
      return { success: false as const, reason: '封面文件超出读取上限' }
    }
    try {
      const buffer = await readFile(cover.absPath)
      // 媒体类型由取片模块按扩展名白名单给出（单一来源，不在此二次查表）
      return { success: true as const, base64: buffer.toString('base64'), mediaType: cover.mediaType, fileName: cover.fileName, bytes: buffer.byteLength }
    } catch (error) {
      writeLog('warn', 'workspace', `封面读取失败: id=${novelId} detail=${describeError(error)}`)
      return { success: false as const, reason: '封面文件不存在或已被移动' }
    }
  })

  // EP-01-delete-novels：删除小说记录 + 可选删除目录（单本删除 = 长度为 1 的批量）
  ipcMain.handle(C().ipcChannels.WORKSPACE_DELETE_NOVELS, async (event, data: unknown) => {
    const input = requireRecord(data, '删除小说参数无效')
    const novelIds = requireStringArray(input.novelIds, '小说 ID 列表无效', C().validation.novelNameMaxLength, C().validation.maxNovelIdsPerDelete)
    if (typeof input.deleteFiles !== 'boolean') throw new Error('删除选项无效')
    for (const novelId of novelIds) assertNovelWindowAccess(windowManager, event, novelId)
    const root = await getWorkspaceRoot()
    if (!root) throw new Error('工作空间未初始化')
    const recordsPath = getAppConfigPath()
    // 在途任务守卫先于关窗：流水线运行/在途导入/无窗后台会话不受关窗影响，删盘后会把已删
    // 目录逐段重建为孤儿目录并继续空烧 token；命中的书不关窗（不动它的在途任务）、按 failed
    // 逐本回报中文原因（与迁移/恢复出厂的忙判定同族，裁决只在主进程）。关窗能中止的窗口内
    // 会话任务不在此列——对可删的书照常先关窗再删盘。
    const records = await listNovelRecords(root, recordsPath)
    const recordById = new Map(records.map(record => [record.id, record]))
    const deletable: string[] = []
    const report: NovelDeletionReport = { deleted: [], failed: [] }
    for (const novelId of novelIds) {
      const record = recordById.get(novelId)
      const reason = record ? await findNovelDeletionBlockReason(record, windowManager) : null
      if (reason) {
        report.failed.push({ novelId, reason })
        writeLog('warn', 'workspace', `小说删除被在途任务守卫拒绝: id=${novelId}`)
      } else {
        deletable.push(novelId)
      }
    }
    // 逐本先关窗再统一删盘：关闭是删除的前置（窗口持有文件句柄，teardown 写入会与删盘竞态）
    for (const novelId of deletable) await closeNovelWindowForDeletion(windowManager, novelId)
    if (deletable.length > 0) {
      const result = await deleteNovels(root, deletable, input.deleteFiles, recordsPath)
      report.deleted.push(...result.deleted)
      report.failed.push(...result.failed)
    }
    // 目录已不存在：内存中该小说的恢复登记一并丢弃，同名重建不得继承旧状态
    windowManager.broadcastNovelsChanged()
    return report
  })

  // 扫描工作空间：把根下已有但未登记的小说目录收编进列表（删本不删文件后可由此找回）
  ipcMain.handle(C().ipcChannels.WORKSPACE_SCAN_NOVELS, async () => {
    const root = await getWorkspaceRoot()
    if (!root) throw new Error('工作空间未初始化')
    const adopted = await adoptUnregisteredNovels(root)
    if (adopted.length > 0) windowManager.broadcastNovelsChanged()
    return { adopted }
  })

  // EP-01-open-novel：打开/聚焦小说窗口（R3）
  ipcMain.handle(C().ipcChannels.WORKSPACE_OPEN_NOVEL, async (event, data: unknown) => {
    const novelId = requireNovelId(data)
    assertNovelWindowAccess(windowManager, event, novelId)
    const root = await getWorkspaceRoot()
    if (!root) throw new Error('工作空间未初始化')
    const novel = await getNovelRecord(root, novelId, getAppConfigPath())
    if (!novel) throw new Error('小说不存在')
    // 导入态守卫（裁决只在主进程）：导入仍在途时禁止进入工作空间——
    // 渲染层的置灰只是提示，改包内调用与直接调 IPC 同样在这里被拒。
    if (novel.importState === 'importing' && isImportRunning(novelId)) {
      throw new Error(C().novelImport.states.importingHint)
    }
    // 进入小说工作空间即刷新「上次打开时间」（尽力而为，失败不阻断开窗）
    await touchNovelOpened(novelId, getAppConfigPath())
    await windowManager.openNovelWindow(novel.id, novel.name, novel.path)
    return { success: true }
  })

  // 书籍信息更新（书名/作者名，书号解耦后的唯一改名入口）：只动记录展示字段，目录与 id 不变
  ipcMain.handle(C().ipcChannels.WORKSPACE_UPDATE_NOVEL_META, async (event, data: unknown) => {
    const novelId = requireNovelId(data)
    assertNovelWindowAccess(windowManager, event, novelId)
    const root = await getWorkspaceRoot()
    if (!root) throw new Error('工作空间未初始化')
    const input = requireRecord(data, '书籍信息参数无效')
    // null 视同缺省（与 create-novel 的字段语义统一：null = 未提供，跳过该字段）
    if (input.name !== undefined && input.name !== null && typeof input.name !== 'string') throw new Error('小说名称无效')
    if (input.author !== undefined && input.author !== null && typeof input.author !== 'string') throw new Error('作者名无效')
    const patch: { name?: string; author?: string } = {}
    if (typeof input.name === 'string') patch.name = input.name
    if (typeof input.author === 'string') patch.author = input.author
    const novel = await updateNovelMeta(root, novelId, patch, getAppConfigPath())
    windowManager.broadcastNovelsChanged()
    // 书名变更同步小说窗口标题（窗口开着才更新；lockWindowTitle 锁初值，经 relock 覆盖）
    if (patch.name !== undefined) windowManager.updateNovelWindowTitle(novelId, novel.name)
    return { novel }
  })

  // 单条记录查询（渲染层展示名数据源；不存在返回 null，渲染层回退占位名）
  ipcMain.handle(C().ipcChannels.WORKSPACE_GET_NOVEL, async (event, data: unknown) => {
    const novelId = requireNovelId(data)
    assertNovelWindowAccess(windowManager, event, novelId)
    const root = await getWorkspaceRoot()
    if (!root) return { novel: null }
    return { novel: await getNovelRecord(root, novelId, getAppConfigPath()) }
  })

  // 返回小说列表首页并聚焦单例窗口
  ipcMain.handle(C().ipcChannels.WORKSPACE_SHOW_LIST, async () => {
    await windowManager.showListWindow()
    return { success: true }
  })
  // 设置页使用独立单例窗口
  ipcMain.handle(C().ipcChannels.WORKSPACE_SHOW_SETTINGS, async () => {
    await windowManager.showSettingsWindow()
    return { success: true }
  })

  ipcMain.handle(C().ipcChannels.NOTIFICATION_SHOW, (_event, data: unknown) => {
    // 系统通知不可用（Linux 无通知守护进程/Windows 焦点辅助等）时如实返回失败：
    // new Notification().show() 在不支持的平台静默无效，渲染层会误以为通知已送达。
    // 本通道契约为单一 { success, reason } 返回（inkmind-api.d.ts 声明）：非法入参同样走返回值，
    // throw 会成为 IPC rejection，渲染端只判 result.success 会吃到未捕获拒绝（logging.ts 同款教训）
    if (!Notification.isSupported()) return { success: false, reason: '系统不支持通知' }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { success: false, reason: '通知参数无效' }
    const input = data as Record<string, unknown>
    // trim 值统一校验与展示口径：前后空白不得原样进入系统通知
    if (typeof input.title !== 'string') return { success: false, reason: '通知标题无效' }
    const title = input.title.trim()
    // 长度校验与展示/空判同用 trim 值：此前用未 trim 原值比长度，首尾带空白的合法标题被误拒（与注释矛盾）
    if (!title || title.length > C().validation.notificationTitleMaxLength) {
      return { success: false, reason: '通知标题无效' }
    }
    // 正文与标题同口径（上方注释「trim 值统一校验与展示」对 body 同样成立）：
    // 此前用未 trim 原值比长度且原样展示，首尾带空白的合法正文被误拒/空白进系统通知
    if (input.body !== undefined && typeof input.body !== 'string') {
      return { success: false, reason: '通知正文无效' }
    }
    const body = (input.body as string | undefined)?.trim() ?? ''
    if (body.length > C().validation.notificationBodyMaxLength) {
      return { success: false, reason: '通知正文无效' }
    }
    const n = new Notification({ title, body })
    // 保留实例引用（Electron 官方口径：无引用的 Notification 会被 GC，展示中提前消失）；
    // close 与 failed 双路径移除——Windows 操作中心接管/展示失败时不触发 close，仅挂 close 会令实例滞留 Set 缓慢增长
    activeNotifications.add(n)
    const release = (): void => { activeNotifications.delete(n) }
    n.on('close', release)
    n.on('failed', release)
    n.show()
    return { success: true }
  })
  // EP-01-get-path：获取工作空间根目录
  ipcMain.handle(C().ipcChannels.WORKSPACE_GET_PATH, async () => {
    return { path: await getWorkspaceRoot() }
  })

  // EP-01-pick-directory：原生目录选择对话框
  ipcMain.handle(C().ipcChannels.WORKSPACE_PICK_DIRECTORY, async event => {
    const result = await showOpenDialogFor(event, {
      properties: ['openDirectory', 'createDirectory']
    })
    if (result.canceled || result.filePaths.length === 0) {
      return { path: null }
    }
    return { path: result.filePaths[0] }
  })

  // EP-01-pick-external-files：外部文件选择（R4 约束：5层/100个/10MB）
  // pick 各态显式分流（Windows 原生对话框不支持文件+目录可靠混选，导入快捷区文件/目录分设两按钮）：
  // - file（缺省，聊天「外部文件」挂载）：仅单个文件，不开目录也不开多选——挂载的是「一份参考稿」，
  //   选目录会在对话框背后静默递归收编整棵子树（用户只想引一个文件却挂进几十个），
  //   多选让「一次加几份参考」变得不可预期（顺序与取舍不可见）。要多份就多点几次，逐个加进上下文。
  // - files（导入「选择文件」）：仅文件多选，计数/尺寸守卫；原稿整批直选入口
  // - directories（导入「选择目录」/ 聊天「外部文件夹」挂载）：仅目录多选，目录整体放行
  //   （导入收编步递归全量拷贝并做计数/尺寸守卫；聊天挂载只记目录本身，子树授权由任务级 grant 按需放行）
  // 响应分档：files = 逐个文件（chip 与内容注入的单位），directories = 目录本身（chip 的单位就是目录，
  // 内层文件不进清单也不预注入），两者都进授权快照时 files 传 files、目录传 directoryRoots。
  ipcMain.handle(C().ipcChannels.WORKSPACE_PICK_EXTERNAL_FILES, async (event, data: unknown) => {
    const pick: unknown = typeof data === 'object' && data !== null && 'pick' in data ? data.pick : 'file'
    if (pick !== 'file' && pick !== 'files' && pick !== 'directories' && pick !== 'context') throw new Error('选择模式无效')

    // 工作空间文件范围确认/发送前刷新：主进程验证 sender 所属小说并签发一次性票据。
    // paths 只作为选择确认载荷，聊天 IPC 后续只接收 selectionId。
    if (pick === 'context') {
      const novelId = windowManager.getNovelIdByWebContents(event.sender)
      if (!novelId) throw new Error('工作空间文件范围仅支持小说窗口')
      const cwd = windowManager.getNovelCwd(novelId)
      if (!cwd) throw new Error('小说窗口未打开')
      const input = typeof data === 'object' && data !== null && 'paths' in data ? data.paths : undefined
      if (!Array.isArray(input) || input.length === 0 || input.length > C().limits.externalPickMaxFileCount) throw new Error('选择文件范围无效')
      const paths: string[] = []
      for (const item of input) {
        if (typeof item !== 'string' || !item.trim() || item.length > C().validation.relativePathMaxLength) throw new Error('选择文件范围无效')
        paths.push(item.trim())
      }
      // 渲染层挂载清单是文件与目录的混装（工作空间内文件、外部文件、外部文件夹同列），
      // 按实盘形态分档：目录走 directoryRoots（子树授权），其余走 files。
      // 清单里的工作空间条目是小说相对路径，分档必须按同一 cwd 解析（否则相对路径恒 stat 不到）
      const files: string[] = []
      const directories: string[] = []
      for (const path of paths) {
        // 词法围栏先行（与票据物化的 rawPath 同一实现）：NUL/`..` 段/备用数据流在触盘之前拒绝，
        // 不把未校验路径落到文件系统
        const absPath = rawPath(cwd, path)
        // 工作空间外路径必须是本窗口经原生选择器确认过的路径（零触盘审批预检）：
        // 未经确认不 stat，否则任意绝对路径可经本入口探测存在性（票据物化的审批检查在触盘之后）
        const rel = relative(cwd, absPath)
        if ((rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) && !isContextPathApproved(event.sender.id, novelId, absPath)) {
          throw new Error('选择的文件或文件夹尚未经本窗口确认，请重新挂载')
        }
        const info = await stat(absPath).catch(() => null)
        if (!info) throw new Error('选择的文件或文件夹已不存在，请重新挂载')
        if (info.isDirectory()) directories.push(path)
        else files.push(path)
      }
      const selectionId = await issueContextSelectionTicket({
        novelId,
        senderId: event.sender.id,
        cwd,
        files,
        directoryRoots: directories,
      })
      return { files, directories, skipped: [], selectionId }
    }

    // file 模式只给「选一个文件」：不开目录（避免静默递归收编子树），不开多选（一次只加一份参考）
    const properties = PICK_DIALOG_PROPERTIES[pick]
    const modeResult = await showOpenDialogFor(event, { properties })
    if (modeResult.canceled || modeResult.filePaths.length === 0) {
      return { files: [], directories: [], skipped: [] }
    }

    // file 模式的契约是「一份参考稿」：对话框已关掉多选，异常态（宿主返回多项）也只认第一项。
    // 在契约层而非只靠对话框标记兜底——多份文件静默挂进上下文时用户看不见自己加了什么
    const selectedPaths = pick === 'file' ? modeResult.filePaths.slice(0, 1) : modeResult.filePaths
    const files: string[] = []
    const directories: string[] = []
    const skipped: Array<{ path: string; reason: string }> = []
    for (const selectedPath of selectedPaths) {
      try {
        const stats = await stat(selectedPath)
        if (stats.isDirectory()) {
          // directories 模式目录整体放行；其余模式目录递归收集文件（file/files 模式对话框不提供目录，防御态同口径）
          if (pick === 'directories') directories.push(selectedPath)
          else await collectFiles(selectedPath, 0, files, skipped)
        } else {
          // directories 模式对话框不提供文件，意外出现按选择意图忽略
          if (pick === 'directories') continue
          if (files.length >= C().limits.externalPickMaxFileCount) {
            pushSkipped(skipped, selectedPath, 'count_exceed')
            continue
          }
          if (stats.size > C().limits.externalPickMaxFileSize) {
            pushSkipped(skipped, selectedPath, 'size_exceed')
            continue
          }
          files.push(selectedPath)
        }
      } catch {
        // 与 collectFiles 同口径：不可访问路径记入 skipped，渲染层据此提示
        pushSkipped(skipped, selectedPath, 'unreadable')
      }
    }

    const novelId = windowManager.getNovelIdByWebContents(event.sender)
    // 目录在 file/files 模式下只作为「递归收集的起点」，不进授权根：那一档的语义是逐文件参考，
    // 授权落到收集到的每个文件上（目录整体放行是 directories 档的语义）
    const directoryRoots = pick === 'directories' ? directories : []
    if (novelId && (files.length > 0 || directoryRoots.length > 0)) {
      const cwd = windowManager.getNovelCwd(novelId)
      if (!cwd) throw new Error('小说窗口未打开')
      try {
        const selectionId = await issueNativeSelectionTicket({
          novelId,
          senderId: event.sender.id,
          cwd,
          files,
          directoryRoots,
        })
        return { files, directories, skipped, selectionId }
      } catch (error) {
        // 选择器已展示但授权快照无法安全建立：保留 files 展示，聊天端拿不到 selectionId 会拒绝读取。
        console.warn('[workspace] 外部选择授权签发失败（本次不授予临时读取）:', error)
      }
    }
    return { files, directories, skipped }
  })

  // 小说导出：整目录（含版本历史/聊天历史）打包为 zip，保存对话框选定落点。
  // 同书在途去重（主进程级）：12k 级版本历史目录导出耗时分钟级，第二个并发导出只会在
  // I/O 上互相拖慢（历史上用户重复点击起过两个并发导出），fail-fast 给中文提示；
  // 进度经 WORKSPACE_EXPORT_PROGRESS 推给发起窗口（节流），卡片转圈有可感知的 n/total。
  const novelExportInFlight = new Set<string>()
  ipcMain.handle(C().ipcChannels.WORKSPACE_EXPORT_NOVEL, async (event, data: unknown) => {
    const novelId = requireNovelId(data)
    assertNovelWindowAccess(windowManager, event, novelId)
    if (novelExportInFlight.has(novelId)) throw new Error('该小说正在导出中，请等待本次导出完成后再试')
    novelExportInFlight.add(novelId)
    try {
      const root = await getWorkspaceRoot()
      if (!root) throw new Error('工作空间未初始化')
      const novel = await getNovelRecord(root, novelId, getAppConfigPath())
      if (!novel) throw new Error('小说不存在')
      const save = await showSaveDialogFor(event, {
        title: '导出小说',
        // 导出包文件名=展示书名（消毒非法字符；空/纯非法回退随机目录 ID，恒非空）
        defaultPath: `${sanitizeFileName(novel.name, novel.id)}${C().transfer.archiveExtension}`,
        filters: [{ name: C().transfer.novelFilterName, extensions: [zipExtension()] }]
      })
      if (save.canceled || !save.filePath) return { canceled: true }
      // 进度节流：逐文件事件对 12k 目录是渲染层洪峰；按时间窗合并（窗口收口补发最终值）
      let lastSent = 0
      let lastPayload = { done: 0, total: 1 }
      const sendProgress = (done: number, total: number, force = false): void => {
        if (force && done === lastPayload.done && total === lastPayload.total) return
        lastPayload = { done, total }
        const now = Date.now()
        if (!force && now - lastSent < C().transfer.exportProgressThrottleMs) return
        lastSent = now
        if (!event.sender.isDestroyed()) event.sender.send(C().ipcChannels.WORKSPACE_EXPORT_PROGRESS, { novelId, ...lastPayload })
      }
      const result = await exportNovelArchive(
        novel.path, save.filePath,
        { name: novel.name, createdAt: novel.createdAt, ...(novel.author ? { author: novel.author } : {}) },
        resolveAppVersion(),
        (done, total) => sendProgress(done, total),
      )
      sendProgress(result.fileCount, result.fileCount, true)
      return { canceled: false, success: true, path: save.filePath, fileCount: result.fileCount, totalBytes: result.totalBytes, skippedFiles: result.skippedFiles }
    } finally {
      novelExportInFlight.delete(novelId)
    }
  })

  // 小说导入：zip 包解出小说目录（目录名=新随机 ID，书名落展示字段、允许重名）并注册进小说记录
  ipcMain.handle(C().ipcChannels.WORKSPACE_IMPORT_NOVEL, async event => {
    const root = await getWorkspaceRoot()
    if (!root) throw new Error('工作空间未初始化')
    const pick = await showOpenDialogFor(event, {
      title: '导入小说',
      properties: ['openFile'],
      filters: [{ name: C().transfer.novelFilterName, extensions: [zipExtension()] }]
    })
    if (pick.canceled || pick.filePaths.length === 0) return { canceled: true }
    const imported = await importNovelArchive(pick.filePaths[0], root)
    // createdAt 优先沿用原包记录（manifest 携带）；缺失/非法（非字符串、空串、Date.parse
    // 不可解析）回退导入时刻：listNovels 排序依赖 createdAt localeCompare，垃圾串不得入记录
    const rawCreatedAt = imported.manifest.novel?.createdAt
    const createdAt = typeof rawCreatedAt === 'string' && rawCreatedAt.trim().length > 0 && !Number.isNaN(Date.parse(rawCreatedAt))
      ? rawCreatedAt
      : new Date().toISOString()
    // author 与建书路径同口径经 validateAuthorName 校验（trim/拒 \0/限 authorNameMaxLength）：
    // 恶意包注入的 NUL/超长串不得透传列表页渲染；非法回退空串=不设字段，走全局默认作者名回退
    //（与本通道 manifest 元信息「非法回退缺省」姿态一致，见 transfer.resolveImportBaseName，
    // 不因元信息脏拒绝整包导入）
    let author = ''
    try {
      author = validateAuthorName(imported.manifest.novel?.author)
    } catch (err) {
      console.warn('[workspace] 导入清单作者名非法，回退全局默认作者名:', { novelDir: imported.novelDir, err })
    }
    const novel: NovelItem = {
      id: imported.id,
      name: imported.name,
      path: imported.novelDir,
      createdAt,
      lastOpenedAt: null,
      // chapterCount 为记录占位：listNovels 每次按正文目录真实统计，此处值不进展示口径
      chapterCount: 0,
      ...(author ? { author } : {})
    }
    try {
      await upsertNovelRecord(novel, getAppConfigPath())
    } catch (err) {
      console.error('[workspace] 小说导入注册失败，清理已解包目录:', { novelDir: imported.novelDir, err })
      await rm(imported.novelDir, { recursive: true, force: true }).catch(() => undefined)
      throw err
    }
    windowManager.broadcastNovelsChanged()
    console.log(`[workspace] 小说导入注册完成 id=${novel.id} name=${novel.name} renamedFrom=${imported.renamedFrom ?? '-'}`)
    return { canceled: false, success: true, novel, renamedFrom: imported.renamedFrom }
  })
}
