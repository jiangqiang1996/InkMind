// 02-editor 文件系统 IPC 处理器
import { ipcMain, BrowserWindow, app } from 'electron'
import { statSync } from 'node:fs'
import { join, basename, extname, posix } from 'node:path'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { readFile as fsReadFile, writeFile as fsWriteFile, readdir, stat as fsStat, rename as fsRename, rm as fsRm, mkdtemp } from 'node:fs/promises'
import { C, compiledRegex } from '../../shared/app-config.js'
import type { WindowManager } from '../window-manager.js'
import { readTree, readFile, writeFile, createEntry, renameEntry, deleteEntry, moveEntry, copyEntry, importExternalEntries, resolveEntryAbsPath } from '../fs/file-ops.js'
import { searchInFiles, replaceInFiles } from '../fs/search-ops.js'
import { readOutline, assertOutlineFresh } from '../fs/outline-store.js'
import { readCharacterGraph } from '../fs/character-graph-store.js'
import { getCatalogChildren, getAllCatalogDescriptions } from '../../shared/design-catalog.js'
import { resolveProjectWritingParams, saveProjectWritingParams } from '../settings/writing-params.js'
import { projectKindOfEvent as resolveEventProjectKind } from './project-kind-of.js'
import type { WorkKind } from '../../shared/work-kind.js'
import { isVersionRepoPath } from '../agent/version-paths.js'
import { isScriptPath, parseScript, parseScriptUnitNumber, scriptDisplayTitle, type ScriptLinkRef } from '../../shared/script-format.js'
import { scriptToHtml, scriptToText, scriptsToHtml, scriptsToText, type ScriptExportUnit } from '../../shared/script-export.js'
import { scriptLineageRefStatus, type ScriptLineageRefStatus } from '../../shared/script-lineage.js'
import { hashString } from '../../shared/hash.js'
import { loadVersionRepository } from '../agent/version-repository-loader.js'
import { StatusStore, lockKey as statusLockKey } from '../fs/status-store.js'
import type { LockSnapshot, LockStatusEntry } from '../../shared/types/status.js'
import { getWorkspaceRoot, getAppConfigPath } from '../fs/workspace-init.js'
import { getNovelRecord } from '../fs/novel-ops.js'
import { sanitizeFileName } from '../fs/transfer.js'
import { collectBookChapters, writeBookTxt } from '../fs/book-export.js'
import { listScriptFiles } from '../fs/dir-listing.js'
import { showSaveDialogFor } from './workspace.js'
import type { FileTreeNodeData } from '../../shared/types/index.js'
import { requireRecord, requireString, requireLiteralString, requireRelativePath as validateRelativePath } from './validation.js'
import type { SearchInFilesInput, ReplaceInFilesInput, ReplaceExclude, SearchMatchOptions, SearchFileRevision } from '../../shared/types/search.js'
import { isImageFileName } from '../../shared/text-files.js'
import { writeLog } from '../logger.js'
import { sendRendererEvent } from '../renderer-events.js'
import { writeTextAtomically } from '../fs/json-ops.js'
import { assertCanonicalWorkspacePath } from '../fs/workspace-path-guard.js'
import { canUseVirtualCwd } from '../fs/path-fence.js'

import { describeError } from '../../shared/error-text.js'

/** 剧本 IPC 读盘上限：与编辑器读文件同口径 limits.readMaxBytes，避免超限文件拖垮主进程 */
async function readScriptTextCapped(absPath: string, tooLargeMessage: string): Promise<string> {
  const info = statSync(absPath)
  if (info.size > C().limits.readMaxBytes) throw new Error(tooLargeMessage)
  return fsReadFile(absPath, 'utf-8')
}
// 校验小说工作空间相对路径：单一来源 validation.ts requireRelativePath，editor 口径——
// '.' 段合法（'.' 单独作为根路径 = 工作空间根，IDEA 同构树允许根级新建/移动/粘贴）、
// 段内冒号拒绝（NTFS 备用数据流 'a.txt:stream'：与写入车道的路径校验、
// dsh-tools validatePath 同口径——否则写路径经 isVersionRepoPath 判 false 走纯落盘旁路写入 ADS，
// 绕开版本历史与文件树可见性）、按段校验前去除结尾斜杠（目录路径惯例，如 'dest/'，返回值保留原样以兼容下游）
const EDITOR_PATH_RULES = { allowDot: true, rejectColon: true, stripTrailingSlash: true } as const
function requireRelativePath(value: unknown, message: string): string {
  return validateRelativePath(value, message, EDITOR_PATH_RULES)
}

/** 与 file-ops 写盘口径一致的规范相对路径（折叠 ./ 段与冗余分隔符，根归一为空串） */
function canonicalRelativePath(raw: string): string {
  const normalized = posix.normalize(raw.replace(/\\/g, '/')).replace(/^\.\//, '').replace(/\/+$/, '')
  return normalized === '.' ? '' : normalized
}

/** 读入口的路径结构守卫（与 READ_IMAGE/写/删/移入口同口径）：经 file-ops.resolveEntryAbsPath
 *  单一来源做归一 + 拒绝 .inkmind + 拒绝越界。返回的绝对路径本入口不使用——内容读取仍走
 *  file-ops.readFile（文本白名单与 ENOENT 中文归一的单一来源） */
function assertReadableEntryPath(cwd: string, entryPath: string): void {
  resolveEntryAbsPath(cwd, entryPath)
}

function requireEntryType(value: unknown): 'file' | 'directory' {
  if (value !== 'file' && value !== 'directory') throw new Error('文件条目类型无效')
  return value
}

/**
 * 写前比较基准（expectedContent）的形状守卫：**允许空串**（空文件是合法的磁盘事实——
 * 用 requireLiteralString 会把「空文件的基准」判成非法，空文件的自动保存全被拒）。
 * 只拒绝非字符串 / 超读盘上限 / 含 NUL。
 */
function requireExpectedContent(value: unknown): string {
  if (typeof value !== 'string' || value.length > C().limits.readMaxBytes || value.includes('\0')) {
    throw new Error('磁盘比较基准无效')
  }
  return value
}
function requireOutlineStamp(input: Record<string, unknown>, message: string): { mtimeMs: number; hash: string } {
  const { mtimeMs, hash } = input
  if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs) || typeof hash !== 'string' || hash === '') {
    throw new Error(message)
  }
  return { mtimeMs, hash }
}

// ── 全局查找/替换入参校验（手写守卫惯例：中文错误，失败即抛） ──
// 搜索/替换入参四处上限真源 validation.editor*（掩码串长/替换路径/排除命中/可见限额），使用点直读 C()

function optionalBoolean(value: unknown, message: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new Error(message)
  return value
}

function requireMatchOptions(input: Record<string, unknown>, message: string): SearchMatchOptions {
  const options: SearchMatchOptions = {}
  const regex = optionalBoolean(input.regex, message)
  const caseSensitive = optionalBoolean(input.caseSensitive, message)
  const wholeWord = optionalBoolean(input.wholeWord, message)
  if (regex !== undefined) options.regex = regex
  if (caseSensitive !== undefined) options.caseSensitive = caseSensitive
  if (wholeWord !== undefined) options.wholeWord = wholeWord
  return options
}

function requireSearchRevision(value: unknown, message: string): SearchFileRevision {
  const record = requireRecord(value, message)
  const revision = requireRecord(record.revision, message)
  const { mtimeMs, size, contentHash } = revision
  if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs)) throw new Error(message)
  if (typeof size !== 'number' || !Number.isInteger(size) || size < 0) throw new Error(message)
  if (typeof contentHash !== 'string' || !compiledRegex(C().validation.contentHashPattern).test(contentHash)) throw new Error(message)
  return { mtimeMs, size, contentHash }
}

function optionalMask(input: Record<string, unknown>, message: string): string | undefined {
  if (input.mask === undefined) return undefined
  if (typeof input.mask !== 'string' || input.mask.length > C().validation.editorMaskMaxLength) throw new Error(message)
  return input.mask
}

function requireSearchInput(input: Record<string, unknown>): SearchInFilesInput {
  const message = '搜索参数无效'
  // 字面匹配语义：不得 trim（含首尾空格的短语是合法查询），纯空白查询（找连续空格）合法
  const query = requireLiteralString(input.query, message, C().validation.queryMaxLength)
  const mode = input.mode
  if (mode !== 'find' && mode !== 'replace') throw new Error(message)
  const result: SearchInFilesInput = { query, mode, ...requireMatchOptions(input, message) }
  const mask = optionalMask(input, message)
  if (mask !== undefined) result.mask = mask
  if (mode === 'replace') {
    // replacement 与对话类字符串同口径设上限：无界的替换串会在 expandReplacement/splice 中被
    // 按命中数放大写入（2000 命中 × 超长模板 = 内存与磁盘放大）
    if (typeof input.replacement !== 'string' || input.replacement.length > C().validation.chatTextMaxLength) throw new Error(message)
    result.replacement = input.replacement
  }
  return result
}

function requireReplaceInput(input: Record<string, unknown>): ReplaceInFilesInput {
  const message = '替换参数无效'
  const query = requireLiteralString(input.query, message, C().validation.queryMaxLength)
  if (typeof input.replacement !== 'string' || input.replacement.length > C().validation.chatTextMaxLength) throw new Error(message)
  if (!Array.isArray(input.paths) || input.paths.length > C().validation.editorReplacePathsMax) throw new Error(message)
  const paths = input.paths.map(path => requireRelativePath(path, message))
  let excludes: ReplaceExclude[] | undefined
  if (input.excludes !== undefined) {
    if (!Array.isArray(input.excludes) || input.excludes.length > C().validation.editorReplaceExcludesMax) throw new Error(message)
    excludes = input.excludes.map((item): ReplaceExclude => {
      const record = requireRecord(item, message)
      const index = record.index
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) throw new Error(message)
      return { path: requireRelativePath(record.path, message), index }
    })
  }
  let visibleLimits: Array<{ path: string; limit: number }> | undefined
  if (input.visibleLimits !== undefined) {
    if (!Array.isArray(input.visibleLimits) || input.visibleLimits.length > C().validation.editorVisibleLimitsMax) throw new Error(message)
    visibleLimits = input.visibleLimits.map((item): { path: string; limit: number } => {
      const record = requireRecord(item, message)
      const limit = record.limit
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 0) throw new Error(message)
      return { path: requireRelativePath(record.path, message), limit }
    })
  }
  let revisions: Array<{ path: string; revision: SearchFileRevision }> | undefined
  if (input.revisions !== undefined) {
    if (!Array.isArray(input.revisions) || input.revisions.length > C().validation.editorReplacePathsMax) throw new Error(message)
    revisions = input.revisions.map((item) => {
      const record = requireRecord(item, message)
      return { path: requireRelativePath(record.path, message), revision: requireSearchRevision(item, message) }
    })
  }
  const result: ReplaceInFilesInput = { query, replacement: input.replacement, paths, ...requireMatchOptions(input, message) }
  const mask = optionalMask(input, message)
  if (mask !== undefined) result.mask = mask
  if (excludes) result.excludes = excludes
  if (visibleLimits) result.visibleLimits = visibleLimits
  if (revisions) result.revisions = revisions
  return result
}

/**
 * 解析目标小说 ID：Electron IPC 调用必然携带 sender，以 sender 窗口归属唯一裁决；
 * sender 未登记（窗口已关）返回 null，由调用方统一抛「小说窗口未打开」。
 */
function resolveNovelId(windowManager: WindowManager, event: Electron.IpcMainInvokeEvent): string | null {
  return windowManager.getNovelIdByWebContents(event.sender)
}

/** 将锁定台账合并到文件树节点：目录锁定对后代继承（effective），lockDirect 保留「自身直接锁定」
 *  供右键菜单区分「解锁自身」与「父目录已锁定」。
 *  台账按归一键（status-store.lockKey）建索引后查找：执法面按归一键裁决，展示面若按精确键
 *  合并，Windows 上台账键与节点路径大小写拼写不一致时徽章消失而写执法仍生效。 */
function mergeStatusIntoTree(
  nodes: FileTreeNodeData[],
  locks: LockSnapshot,
  inherited = false,
  files?: Map<string, LockStatusEntry>,
  directories?: Map<string, LockStatusEntry>,
): void {
  const fileLocks = files ?? lockEntryIndex(locks.files)
  const dirLocks = directories ?? lockEntryIndex(locks.directories)
  for (const node of nodes) {
    const direct = (node.type === 'directory' ? dirLocks : fileLocks).get(statusLockKey(node.path))
    const directLocked = direct?.status === 'locked'
    const locked = inherited || directLocked
    if (locked) {
      node.status = 'locked'
      node.lockDirect = directLocked
    } else if (direct?.status === 'unlocked') {
      node.status = 'unlocked'
      node.lockDirect = false
    }
    if (node.children) mergeStatusIntoTree(node.children, locks, locked, fileLocks, dirLocks)
  }
}

/** 锁台账的归一键索引（递归合并全程复用，不为每层节点重建） */
function lockEntryIndex(entries: Record<string, LockStatusEntry>): Map<string, LockStatusEntry> {
  const index = new Map<string, LockStatusEntry>()
  for (const [path, entry] of Object.entries(entries)) index.set(statusLockKey(path), entry)
  return index
}

/** 重命名/移动成功后登记版本历史路径台账：git 提交元数据不可改写，
 *  无台账时历史条目停留旧路径——「恢复此版本」把内容写回已不存在的旧路径（复活重复文件）。
 *  登记失败只留痕不回滚磁盘操作（磁盘重命名已完成，回滚危害大于台账缺失）；
 *  novelId 解析不到（窗口已关）跳过 */
async function recordEntryPathChange(windowManager: WindowManager, event: Electron.IpcMainInvokeEvent, cwd: string, oldPath: string, newPath: string): Promise<void> {
  // 全函数体入 try：调用方在返回成功后等待登记（失败只留痕不回滚磁盘操作），任何同步抛错
  // （getNovelIdByWebContents 对未注册 sender 抛错等）都在函数内收口
  try {
    const novelId = windowManager.getNovelIdByWebContents(event.sender)
    if (!novelId) return
    const { getVersionRepository } = await loadVersionRepository()
    await getVersionRepository(cwd, novelId).recordRename(oldPath, newPath)
  } catch (error) {
    writeLog('warn', 'editor', `路径重命名台账登记失败（磁盘重命名已完成）: ${oldPath} -> ${newPath} ${describeError(error)}`)
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    // setTimeout 透传参数直接调用 reject：不额外创建嵌套回调（覆盖统计与执行语义都更直白）
    const timer = setTimeout(reject, ms, new Error(message))
    promise.then(
      value => { clearTimeout(timer); resolve(value) },
      error => { clearTimeout(timer); reject(error) },
    )
  })
}

/** 隐藏窗口打印剧本 PDF：先把 HTML 落到独立临时目录再 loadFile，避开 data: URL 长度/编码上限；
 *  各阶段设上限，窗口在 finally 销毁并清理临时目录，失败不留下悬挂打印任务。
 *  防御：ELECTRON_RUN_AS_NODE 若残留在主进程环境，Chromium 拉起的打印合成器 utility 子进程会继承它，
 *  以 Node CLI 解析器拒绝 --type=utility 参数而崩溃（exit 9），printToPDF 永不返回（真实 Electron 实测）。
 *  dsh 子进程的 Node 语义由 electron-subprocess-runtime 在 spawn 窗口内限定；这里打印期间临时摘除、结束恢复。 */
async function renderScriptPdf(html: string): Promise<Buffer> {
  const savedRunAsNode = process.env.ELECTRON_RUN_AS_NODE
  if (savedRunAsNode !== undefined) delete process.env.ELECTRON_RUN_AS_NODE
  try {
    return await printScriptHtml(html)
  } finally {
    if (savedRunAsNode !== undefined) process.env.ELECTRON_RUN_AS_NODE = savedRunAsNode
  }
}

async function printScriptHtml(html: string): Promise<Buffer> {
  const startedAt = Date.now()
  const htmlBytes = Buffer.byteLength(html, 'utf8')
  // 打印耗时随页数增长：10MB 级全剧实测可超 60s（本机实测约 74s），固定 60s 会把合法导出判成超时。
  // 基础超时 + 每 MB 追加，小文件不变，大文件留足余量；真挂起仍由上限收口。
  const timeoutMs = Math.max(
    C().scriptExport.pdfTimeoutMs,
    Math.ceil(htmlBytes / 1_000_000) * C().scriptExport.pdfTimeoutPerMbMs,
  )
  const tempDir = await mkdtemp(join(tmpdir(), 'inkmind-script-pdf-'))
  const htmlPath = join(tempDir, 'script.html')
  try {
    await fsWriteFile(htmlPath, html, 'utf-8')
    writeLog('info', 'editor', `剧本 PDF 打印开始: htmlBytes=${htmlBytes} timeoutMs=${timeoutMs}`)
    const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true } })
    // 打印合成器 utility 子进程崩溃时 printToPDF 永不返回：监听子进程退出，立即以中文原因失败而不是等满超时
    let crashListener: ((event: Electron.Event, details: Electron.Details) => void) | undefined
    let rejectCrash: ((error: Error) => void) | undefined
    const crashed = new Promise<never>((_resolve, reject) => { rejectCrash = reject })
    try {
      win.webContents.setBackgroundThrottling(false)
      crashListener = (_event, details) => {
        if (details.type !== 'Utility' || details.reason === 'clean-exit') return
        rejectCrash?.(new Error(`打印服务异常退出（${details.reason}，exitCode=${details.exitCode}），PDF 生成失败`))
      }
      app.on('child-process-gone', crashListener)
      await withTimeout(win.loadFile(htmlPath), timeoutMs, '加载剧本版式超时')
      // 字体等待只作尽力而为：系统字体无网络加载，超时/失败不阻塞打印（PDF 仍可生成）
      await withTimeout(
        win.webContents.executeJavaScript('document.fonts && document.fonts.ready ? document.fonts.ready.then(() => true) : true'),
        C().scriptExport.pdfFontsTimeoutMs,
        '等待剧本字体就绪超时',
      ).catch(() => undefined)
      const printedAt = Date.now()
      const pdf = await withTimeout(
        Promise.race([
          win.webContents.printToPDF({
            printBackground: true,
            pageSize: 'A4',
            margins: { top: 0.6, bottom: 0.6, left: 0.5, right: 0.5 },
          }),
          crashed,
        ]),
        timeoutMs,
        '生成剧本 PDF 超时',
      )
      writeLog('info', 'editor', `剧本 PDF 已生成: bytes=${pdf.length} htmlBytes=${htmlBytes} 加载=${printedAt - startedAt}ms 打印=${Date.now() - printedAt}ms`)
      return pdf
    } finally {
      if (crashListener) app.removeListener('child-process-gone', crashListener)
      if (!win.isDestroyed()) win.destroy()
    }
  } finally {
    try {
      await fsRm(tempDir, { recursive: true, force: true })
    } catch {
      // 临时目录清理失败不掀翻打印结果（其余清理交由系统临时目录策略）
    }
  }
}

export function registerEditorIpc(windowManager: WindowManager): void {
  ipcMain.handle(C().ipcChannels.EDITOR_READ_TREE, async event => {
    const novelId = resolveNovelId(windowManager, event)
    const cwd = novelId ? windowManager.getNovelCwd(novelId) : null
    if (!cwd) throw new Error('小说窗口未打开')
    const tree = await readTree(cwd, { projectKind: await projectKindOfEvent(event, cwd) })
    const statusStore = await StatusStore.loadForRead(cwd)
    mergeStatusIntoTree(tree, statusStore.getAllEntries())
    return { tree }
  })

  // EP-02-read-file：读取文件内容
  ipcMain.handle(C().ipcChannels.EDITOR_READ_FILE, async (event, filePath: unknown) => {
    const cwd = windowManager.getNovelCwdByEvent(event)
    if (!cwd) throw new Error('小说窗口未打开')
    const entryPath = requireRelativePath(filePath, '文件路径无效')
    // .inkmind 结构拒绝（READ_IMAGE/写/删/移入口同口径）：safeStorage 不可用时
    // .inkmind/local/auth.json 内 API Key 为明文，读入口此前是本组唯一缺口
    assertReadableEntryPath(cwd, entryPath)
    return { content: await readFile(cwd, entryPath) }
  })

  // EP-02-read-image：编辑区图片预览（base64 通道；大小上限 imageGeneration.maxFileSizeBytes，
  // 仅 isImageFileName 白名单扩展名放行，路径守卫与读/删/移入口同口径拒绝越界与 .inkmind）
  ipcMain.handle(C().ipcChannels.EDITOR_READ_IMAGE, async (event, data: unknown) => {
    const cwd = windowManager.getNovelCwdByEvent(event)
    if (!cwd) throw new Error('小说窗口未打开')
    const input = requireRecord(data, '图片预览参数无效')
    const entryPath = requireRelativePath(input.path, '图片路径无效')
    if (!isImageFileName(basename(entryPath))) return { success: false as const, reason: '仅支持预览图片文件' }
    let absPath: string
    try {
      // 读取前按真实路径复核（拒绝 .inkmind 与符号链接逃逸，缩窄枚举→读取窗口内的 TOCTOU）
      absPath = canUseVirtualCwd(cwd)
        ? resolveEntryAbsPath(cwd, entryPath).absPath
        : assertCanonicalWorkspacePath(cwd, entryPath, { kind: 'file', allowMissing: true, blockConfig: true }).absPath
    } catch (err) {
      return { success: false as const, reason: err instanceof Error && err.message ? err.message : '图片路径无效' }
    }
    try {
      // 异步 stat（fs/promises）：慢盘上 statSync 会阻塞主进程事件循环，异步 handler 内禁用同步 IO
      const stat = await fsStat(absPath)
      if (!stat.isFile()) return { success: false as const, reason: C().uiMessages.imagePreviewNotFile }
      if (stat.size > C().imageGeneration.maxFileSizeBytes) return { success: false as const, reason: '图片超过预览大小上限' }
      const buffer = await fsReadFile(absPath)
      // mediaType 反查映射表（真源 imageGeneration.mediaTypes）；.jpeg 与 .jpg 同归 image/jpeg
      const ext = extname(entryPath).toLowerCase()
      const mediaType = Object.entries(C().imageGeneration.mediaTypes)
        .find(([, mapped]) => mapped === ext || (ext === '.jpeg' && mapped === '.jpg'))?.[0] ?? 'application/octet-stream'
      return { success: true as const, base64: buffer.toString('base64'), mediaType, bytes: buffer.byteLength }
    } catch (err) {
      console.error('[editor] 图片读取失败:', err)
      // 按 errno 给出可执行原因：权限/占用/是目录与「文件不存在」是不同故障，统一报「不存在」
      // 会让用户去磁盘里找一个其实还在的文件
      const code = (err as NodeJS.ErrnoException).code
      const reason = code === 'ENOENT'
        ? C().uiMessages.imagePreviewMissing
        : (code && C().uiMessages.entryOpErrors[code]) || C().uiMessages.imagePreviewFailed
      return { success: false as const, reason }
    }
  })

  // EP-02-write-file：写入文件内容（实时保存 R9）
  ipcMain.handle(C().ipcChannels.EDITOR_WRITE_FILE, async (event, data: unknown) => {
    const cwd = windowManager.getNovelCwdByEvent(event)
    if (!cwd) throw new Error('小说窗口未打开')
    const input = requireRecord(data, '写入文件参数无效')
    const filePath = requireRelativePath(input.filePath, '文件路径无效')
    if (typeof input.content !== 'string') throw new Error('文件内容无效')
    // CAS 比较基准（可选）：渲染层「最后已知在磁盘上」的内容——写前核对磁盘仍是那份，
    // 不是就拒写（writeConflictDetected），交分叉横幅处理，避免旧缓冲静默覆盖外部新内容。
    // 长度上限取读盘上限（limits.readMaxBytes）：基准就是一份文件内容，与读路径同口径。
    const expectedContent = input.expectedContent === undefined
      ? undefined
      : requireExpectedContent(input.expectedContent)
    const novelId = windowManager.getNovelIdByWebContents(event.sender)
    if (!novelId) throw new Error('小说窗口未打开')
    // 版本仓库管辖正文/Markdown/JSON 档案文本（requireVersionPath 口径，versionRepositoryExtensions）：
    // 其余工作区文件（如 资料库/ 下 .csv/.png）走纯落盘旁路，否则保存必抛「版本历史仅支持…」而文件无法保存。
    // 切键后杂项 .json（非档案目录）也开始入版本历史——有意行为变化（JSON 化设计 §5.6-1）
    if (isVersionRepoPath(filePath)) {
      const { getVersionRepository } = await loadVersionRepository()
      const fileChange = await getVersionRepository(cwd, novelId).write({ filePath, content: input.content, expectedContent, source: 'user' })
      if (fileChange) {
        if (!sendRendererEvent(windowManager.getWebContents(novelId), C().ipcChannels.AGENT_FILE_CHANGE, fileChange)) {
          console.error('[editor] 用户版本事件发送失败:', { novelId, filePath })
        }
      }
    } else {
      await writeFile(cwd, filePath, input.content, expectedContent)
      console.log(`[editor] 非版本文本保存（纯落盘，无历史提交）: ${filePath}`)
    }
    return { success: true }
  })

  // EP-02-export-book：整书导出为单 txt（书名 / 章节名 / 正文，空行分隔，无其它标记）。
  // 书级操作（与文件级条目动词分离）：章节枚举与装配在 fs/book-export，对话框挂发起窗口，
  // 空书在弹对话框前拦下——弹出保存框再报错会让用户以为选择的位置有问题
  ipcMain.handle(C().ipcChannels.EDITOR_EXPORT_BOOK, async (event) => {
    const cwd = windowManager.getNovelCwdByEvent(event)
    if (!cwd) throw new Error('小说窗口未打开')
    const novelId = windowManager.getNovelIdByWebContents(event.sender)
    if (!novelId) throw new Error('小说窗口未打开')
    const root = await getWorkspaceRoot()
    if (!root) throw new Error('工作空间未初始化')
    // 书名取小说记录展示名（单一真源）：导出内容首行与默认文件名同源，渲染层不参与
    const novel = await getNovelRecord(root, novelId, getAppConfigPath())
    if (!novel) throw new Error('小说不存在')
    const chapters = await collectBookChapters(cwd)
    if (chapters.length === 0) throw new Error(C().bookExport.emptyBook)
    const { dialogTitle, fileExtension, filterName } = C().bookExport
    const save = await showSaveDialogFor(event, {
      title: dialogTitle,
      defaultPath: `${sanitizeFileName(novel.name, novelId)}.${fileExtension}`,
      filters: [{ name: filterName, extensions: [fileExtension] }]
    })
    if (save.canceled || !save.filePath) return { canceled: true }
    await writeBookTxt(save.filePath, novel.name, chapters)
    return { canceled: false as const, success: true, path: save.filePath, chapterCount: chapters.length }
  })

  // EP-02-export-script：导出单集/单幕剧本或全剧（TXT / 可打印 HTML / PDF，标题页与场次版式共用 shared/script-export）
  // all=true 枚举顶层 剧本/ 下全部 .script 按集号排序合并为一个文件；path 单集导出保持原有行为
  ipcMain.handle(C().ipcChannels.EDITOR_EXPORT_SCRIPT, async (event, data: unknown) => {
    const cwd = windowManager.getNovelCwdByEvent(event)
    if (!cwd) throw new Error('小说窗口未打开')
    const novelId = windowManager.getNovelIdByWebContents(event.sender)
    if (!novelId) throw new Error('小说窗口未打开')
    const input = requireRecord(data, '导出剧本参数无效')
    const format = input.format
    if (format !== 'txt' && format !== 'html' && format !== 'pdf') throw new Error('导出格式无效')
    const all = input.all === true
    const singlePath = input.path === undefined ? null : requireRelativePath(input.path, '剧本路径无效')
    if (all === (singlePath !== null)) throw new Error('导出剧本参数无效：path 与 all 只能二选一')
    if (singlePath !== null && !isScriptPath(singlePath)) throw new Error(`只能导出 ${C().dirNames.screenplayBody}/ 下的 .script 文件`)
    const root = await getWorkspaceRoot()
    if (!root) throw new Error('工作空间未初始化')
    const novel = await getNovelRecord(root, novelId, getAppConfigPath())
    if (!novel) throw new Error('小说不存在')
    const author = novel.author?.trim() || ''
    // 全剧：枚举 剧本/ 下全部 .script（含分组子目录）按集号自然序；单集：只导这一个文件
    const relPaths = all
      ? [...new Set(await listScriptFiles(cwd, C().dirNames.screenplayBody))]
        .filter(isScriptPath)
        .sort((a, b) => {
          const na = parseScriptUnitNumber(basename(a)) ?? Number.MAX_SAFE_INTEGER
          const nb = parseScriptUnitNumber(basename(b)) ?? Number.MAX_SAFE_INTEGER
          return na === nb ? a.localeCompare(b, 'zh-Hans-CN') : na - nb
        })
      : [singlePath as string]
    if (relPaths.length === 0) throw new Error('剧本目录为空，没有可导出的集')
    const units: ScriptExportUnit[] = []
    for (const relPath of relPaths) {
      const content = await readScriptTextCapped(resolveEntryAbsPath(cwd, relPath).absPath, '剧本文件过大，无法导出')
      const doc = parseScript(content, { fileName: basename(relPath) })
      if (doc.scenes.length === 0) {
        if (!all) throw new Error('剧本没有任何场次，无法导出')
        continue
      }
      units.push({ doc, title: scriptDisplayTitle(doc, basename(relPath)) })
    }
    if (units.length === 0) throw new Error('剧本没有任何场次，无法导出')
    const base = all
      ? sanitizeFileName(`${novel.name}-全剧`, novelId)
      : sanitizeFileName(basename(singlePath as string, extname(singlePath as string)), novelId)
    const formats = {
      txt: { extension: 'txt', name: '剧本文本' },
      html: { extension: 'html', name: '剧本网页' },
      pdf: { extension: 'pdf', name: '剧本 PDF' },
    } as const
    const target = formats[format]
    const save = await showSaveDialogFor(event, {
      title: all ? '导出全剧' : '导出剧本',
      defaultPath: `${base}.${target.extension}`,
      filters: [{ name: target.name, extensions: [target.extension] }],
    })
    if (save.canceled || !save.filePath) return { canceled: true }
    if (format === 'txt') {
      await writeTextAtomically(save.filePath, all
        ? scriptsToText(units, { title: novel.name, author })
        : scriptToText(units[0].doc, { title: units[0].doc.header.title, author }))
    } else if (format === 'html') {
      await writeTextAtomically(save.filePath, all
        ? scriptsToHtml(units, { title: novel.name, author })
        : scriptToHtml(units[0].doc, { title: units[0].doc.header.title, author }))
    } else {
      const html = all
        ? scriptsToHtml(units, { title: novel.name, author })
        : scriptToHtml(units[0].doc, { title: units[0].doc.header.title, author })
      try {
        const pdf = await renderScriptPdf(html)
        // 二进制 PDF 同样走临时文件 + rename：生成/落盘中失败不截断既有导出文件
        const tempPdf = `${save.filePath}.tmp-${randomUUID()}`
        try {
          await fsWriteFile(tempPdf, pdf)
          await fsRename(tempPdf, save.filePath)
        } catch (error) {
          await fsRm(tempPdf, { force: true }).catch(() => undefined)
          throw error
        }
      } catch (error) {
        writeLog('error', 'editor', `剧本 PDF 导出失败: ${describeError(error)}`)
        throw error
      }
    }
    return { canceled: false as const, success: true, path: save.filePath, format, episodeCount: units.length }
  })

  // EP-02-script-lineage：剧本〔改编自〕/〔已小说化〕血缘状态（源文件是否存在/是否已变化）
  ipcMain.handle(C().ipcChannels.EDITOR_SCRIPT_LINEAGE, async (event, data: unknown) => {
    const cwd = windowManager.getNovelCwdByEvent(event)
    if (!cwd) throw new Error('小说窗口未打开')
    const input = requireRecord(data, '读取剧本血缘参数无效')
    const scriptPath = requireRelativePath(input.path, '剧本路径无效')
    if (!isScriptPath(scriptPath)) throw new Error(`只能检查 ${C().dirNames.screenplayBody}/ 下的 .script 文件`)
    if (typeof input.content === 'string' && Buffer.byteLength(input.content, 'utf8') > C().limits.readMaxBytes) {
      throw new Error('剧本内容过大，无法检查血缘')
    }
    const content = typeof input.content === 'string'
      ? input.content
      : await readScriptTextCapped(resolveEntryAbsPath(cwd, scriptPath).absPath, '剧本内容过大，无法检查血缘')
    const doc = parseScript(content, { fileName: basename(scriptPath) })
    const statusOf = async (ref: ScriptLinkRef): Promise<ScriptLineageRefStatus> => {
      try {
        const target = resolveEntryAbsPath(cwd, ref.path.replace(/\\/g, '/'))
        const current = await readScriptTextCapped(target.absPath, '血缘来源文件过大')
        return scriptLineageRefStatus(ref, hashString(current))
      } catch {
        return scriptLineageRefStatus(ref, null)
      }
    }
    return {
      sources: await Promise.all(doc.header.sources.map(statusOf)),
      novelized: await Promise.all(doc.header.novelized.map(statusOf)),
    }
  })

  // EP-02-create-entry：新建文件/目录（IDEA 同构：任意层级与名称，无扩展名收敛）
  ipcMain.handle(C().ipcChannels.EDITOR_CREATE_ENTRY, async (event, data: unknown) => {
    const cwd = windowManager.getNovelCwdByEvent(event)
    if (!cwd) throw new Error('小说窗口未打开')
    const input = requireRecord(data, '创建条目参数无效')
    const parentPath = requireRelativePath(input.parentPath, '父目录路径无效')
    const name = requireString(input.name, '条目名称无效')
    const type = requireEntryType(input.type)
    await createEntry(cwd, parentPath, name, type)
    return { success: true }
  })

  // OUTLINE_READ：大纲图格式文件（.mind 思维导图 / .tl 时间轴）读取内容与版本戳（回写 CAS 基准）
  // 画布编辑器与源码编辑器两条编辑面共用同一读写通道
  ipcMain.handle(C().ipcChannels.OUTLINE_READ, async (event, data: unknown) => {
    const cwd = windowManager.getNovelCwdByEvent(event)
    if (!cwd) throw new Error('小说窗口未打开')
    const input = requireRecord(data, '读取大纲参数无效')
    const filePath = requireRelativePath(input.filePath, '文件路径无效')
    assertReadableEntryPath(cwd, filePath)
    return readOutline(cwd, filePath)
  })

  // OUTLINE_APPLY：全量写回大纲文件（CAS：mtime + sha256 不一致即 STALE_OUTLINE）；命中走版本仓库落快照
  ipcMain.handle(C().ipcChannels.OUTLINE_APPLY, async (event, data: unknown) => {
    const cwd = windowManager.getNovelCwdByEvent(event)
    if (!cwd) throw new Error('小说窗口未打开')
    const novelId = windowManager.getNovelIdByWebContents(event.sender)
    if (!novelId) throw new Error('小说窗口未打开')
    const input = requireRecord(data, '写入大纲参数无效')
    const filePath = requireRelativePath(input.filePath, '文件路径无效')
    if (typeof input.content !== 'string') throw new Error('文件内容无效')
    const expected = requireOutlineStamp(input, '文件版本戳无效')
    const current = await readOutline(cwd, filePath)
    assertOutlineFresh(current, expected)
    if (isVersionRepoPath(filePath)) {
      // 版本戳比对与真正写入之间仍有窗口：把读入内容作为写车道 CAS 基准，
      // 由写锁内的「磁盘此刻仍是读入那份」复核兜住（与 EDITOR_WRITE_FILE 同口径）
      const { getVersionRepository } = await loadVersionRepository()
      const fileChange = await getVersionRepository(cwd, novelId).write({ filePath, content: input.content, expectedContent: current.content, source: 'user' })
      if (fileChange) {
        if (!sendRendererEvent(windowManager.getWebContents(novelId), C().ipcChannels.AGENT_FILE_CHANGE, fileChange)) {
          console.error('[editor] 大纲版本事件发送失败:', { novelId, filePath })
        }
      }
    } else {
      await writeFile(cwd, filePath, input.content, current.content)
    }
    return { success: true }
  })

  // CHARACTER_GRAPH_READ：角色关系图读取（.rel 所在目录的角色卡扫描 + front matter 解析聚合）。
  // 纯读入口：回写走既有 OUTLINE_APPLY 单文件 CAS，不另立写入通道
  ipcMain.handle(C().ipcChannels.CHARACTER_GRAPH_READ, async (event, data: unknown) => {
    const cwd = windowManager.getNovelCwdByEvent(event)
    if (!cwd) throw new Error('小说窗口未打开')
    const input = requireRecord(data, '读取角色关系图参数无效')
    const graphPath = requireRelativePath(input.graphPath, '文件路径无效')
    assertReadableEntryPath(cwd, graphPath)
    return readCharacterGraph(cwd, graphPath)
  })

  // EP-02-rename-entry：重命名
  ipcMain.handle(C().ipcChannels.EDITOR_RENAME_ENTRY, async (event, data: unknown) => {
    const cwd = windowManager.getNovelCwdByEvent(event)
    if (!cwd) throw new Error('小说窗口未打开')
    const input = requireRecord(data, '重命名参数无效')
    const oldPath = requireRelativePath(input.oldPath, '旧路径无效')
    const newName = requireString(input.newName, '新名称无效')
    const { finalName } = await renameEntry(cwd, oldPath, newName)
    // 透出最终磁盘文件名：validateEntryName trim 后的权威名称，渲染端以 finalName 拼接新路径
    const canonicalOld = canonicalRelativePath(oldPath)
    const oldDir = canonicalOld.includes('/') ? canonicalOld.slice(0, canonicalOld.lastIndexOf('/')) : ''
    const canonicalNew = oldDir ? `${oldDir}/${finalName}` : finalName
    await recordEntryPathChange(windowManager, event, cwd, canonicalOld, canonicalNew)
    return { success: true, finalName }
  })

  // EP-02-delete-entry：删除
  ipcMain.handle(C().ipcChannels.EDITOR_DELETE_ENTRY, async (event, data: unknown) => {
    const cwd = windowManager.getNovelCwdByEvent(event)
    if (!cwd) throw new Error('小说窗口未打开')
    const input = requireRecord(data, '删除条目参数无效')
    await deleteEntry(cwd, requireRelativePath(input.path, '路径无效'))
    return { success: true }
  })

  // EP-02-move-entry：移动（目标可为工作空间根 '.'）
  ipcMain.handle(C().ipcChannels.EDITOR_MOVE_ENTRY, async (event, data: unknown) => {
    const cwd = windowManager.getNovelCwdByEvent(event)
    if (!cwd) throw new Error('小说窗口未打开')
    const input = requireRecord(data, '移动条目参数无效')
    const srcPath = requireRelativePath(input.srcPath, '源路径无效')
    const destDirPath = requireRelativePath(input.destDirPath, '目标目录路径无效')
    const canonicalSrc = canonicalRelativePath(srcPath)
    const canonicalDestDir = canonicalRelativePath(destDirPath)
    await moveEntry(cwd, srcPath, destDirPath)
    const finalPath = canonicalDestDir ? `${canonicalDestDir}/${basename(canonicalSrc)}` : basename(canonicalSrc)
    await recordEntryPathChange(windowManager, event, cwd, canonicalSrc, finalPath)
    return { success: true, finalPath }
  })

  // EP-02-copy-entry：复制文件/目录到目标目录（粘贴-复制语义，同名冲突自动派生副本名）
  ipcMain.handle(C().ipcChannels.EDITOR_COPY_ENTRY, async (event, data: unknown) => {
    const cwd = windowManager.getNovelCwdByEvent(event)
    if (!cwd) throw new Error('小说窗口未打开')
    const input = requireRecord(data, '复制条目参数无效')
    const srcPath = requireRelativePath(input.srcPath, '源路径无效')
    const destDirPath = requireRelativePath(input.destDirPath, '目标目录路径无效')
    const { finalPath } = await copyEntry(cwd, srcPath, destDirPath)
    return { success: true, finalPath }
  })

  // EP-02-import-external：把系统外部文件/文件夹导入目标目录（左侧树粘贴/拖入，绝对路径由渲染层
  // 通过 Electron webUtils 取回后传入；路径围栏、符号链接拒绝、同名副本与写锁均在主进程裁决）
  ipcMain.handle(C().ipcChannels.EDITOR_IMPORT_EXTERNAL, async (event, data: unknown) => {
    const cwd = windowManager.getNovelCwdByEvent(event)
    if (!cwd) throw new Error('小说窗口未打开')
    const input = requireRecord(data, '导入外部文件参数无效')
    const destDirPath = requireRelativePath(input.destDirPath, '目标目录路径无效')
    if (!Array.isArray(input.sourcePaths)) throw new Error('外部路径列表无效')
    if (input.sourcePaths.length > 200) throw new Error('一次最多导入 200 个外部条目')
    const sourcePaths = input.sourcePaths.map((item, index) => {
      if (typeof item !== 'string' || item.trim() === '') throw new Error(`第 ${index + 1} 个外部路径无效`)
      return item
    })
    const result = await importExternalEntries(cwd, destDirPath, sourcePaths)
    return { success: true, ...result }
  })

  // EP-02-resolve-abs-path：相对路径 → 工作空间绝对路径（文件树「复制路径」子菜单；
  // 渲染层只持有相对路径，绝对路径由主进程按窗口 cwd 解析，守卫与写/删/移入口同口径）
  ipcMain.handle(C().ipcChannels.EDITOR_RESOLVE_ABS_PATH, async (event, data: unknown) => {
    const cwd = windowManager.getNovelCwdByEvent(event)
    if (!cwd) throw new Error('小说窗口未打开')
    const input = requireRecord(data, '路径解析参数无效')
    const entryPath = requireRelativePath(input.path, '路径无效')
    return resolveEntryAbsPath(cwd, entryPath)
  })

  // 在工作空间中查找（IDEA Find in Files）：作用域由 search-ops 当场 readTree 展平，
  // 渲染端不传文件清单——左侧树不可见文件结构上搜不到。
  // 同一窗口只保留最新一次扫描：新请求先中止旧扫描（旧响应由渲染层序号丢弃，但 I/O 不再白跑）
  const searchControllers = new WeakMap<Electron.WebContents, AbortController>()
  ipcMain.handle(C().ipcChannels.EDITOR_SEARCH_IN_FILES, async (event, data: unknown) => {
    const cwd = windowManager.getNovelCwdByEvent(event)
    if (!cwd) throw new Error('小说窗口未打开')
    const input = requireRecord(data, '搜索参数无效')
    const parsed = requireSearchInput(input)
    const sender = event.sender
    searchControllers.get(sender)?.abort()
    const controller = new AbortController()
    searchControllers.set(sender, controller)
    try {
      return await searchInFiles(cwd, parsed, controller.signal)
    } finally {
      if (searchControllers.get(sender) === controller) searchControllers.delete(sender)
    }
  })

  // 在工作空间中替换（IDEA Replace in Files）：paths 为 UI 勾选结果，
  // search-ops 内与当前作用域求交集，交集外路径 skipped（防御纵深）
  ipcMain.handle(C().ipcChannels.EDITOR_REPLACE_IN_FILES, async (event, data: unknown) => {
    const cwd = windowManager.getNovelCwdByEvent(event)
    if (!cwd) throw new Error('小说窗口未打开')
    const input = requireRecord(data, '替换参数无效')
    const novelId = windowManager.getNovelIdByWebContents(event.sender)
    if (!novelId) throw new Error('小说窗口未打开')
    return replaceInFiles(cwd, requireReplaceInput(input), async (filePath, content, expectedContent) => {
      // 与 EDITOR_WRITE_FILE 同口径分流：版本仓库管辖正文/Markdown/JSON 档案文本；
      // 搜索作用域含 .csv/.yaml/.log/.jsonc 等非版本文件，无条件走版本仓库会让这些文件
      // 「搜索能命中、替换永远失败」——非版本路径退回纯落盘（锁定与路径守卫仍由 writeFile 承担）
      if (!isVersionRepoPath(filePath)) {
        await writeFile(cwd, filePath, content, expectedContent)
        return
      }
      const { getVersionRepository } = await loadVersionRepository()
      const fileChange = await getVersionRepository(cwd, novelId).write({ filePath, content, expectedContent, source: 'user' })
      if (fileChange) {
        if (!sendRendererEvent(windowManager.getWebContents(novelId), C().ipcChannels.AGENT_FILE_CHANGE, fileChange)) {
          console.error('[editor] 用户替换版本事件发送失败:', { novelId, filePath })
        }
      }
    })
  })

  // 09-catalog：获取父目录下的预设子目录建议（右键新建目录候选项）
  const projectKindOfEvent = (event: { sender?: unknown } | null | undefined, cwd: string): Promise<WorkKind> =>
    resolveEventProjectKind(windowManager, event, cwd)

  ipcMain.handle(C().ipcChannels.EDITOR_CATALOG_CHILDREN, async (event, data: unknown) => {
    const cwd = windowManager.getNovelCwdByEvent(event)
    if (!cwd) throw new Error('小说窗口未打开')
    const input = requireRecord(data, '目录清单参数无效')
    const parentPath = requireRelativePath(input.parentPath, '父目录路径无效')
    const projectKind = await projectKindOfEvent(event, cwd)
    const options = getCatalogChildren(parentPath, projectKind)
    // 已存在的同名兄弟目录从快捷方式中隐藏：createEntry 对重名一律拒绝，留着即死入口；
    // 父目录自身不存在（被删除）时 readdir 失败 → 空集 → 全部预设可选（写入侧 mkdir 自愈）
    const parentAbs = canUseVirtualCwd(cwd)
      ? join(cwd, parentPath)
      : assertCanonicalWorkspacePath(cwd, parentPath === '' ? '.' : parentPath, {
          allowRoot: true,
          allowMissing: true,
          blockConfig: true,
        }).absPath
    let existing: Set<string>
    try {
      existing = new Set((await readdir(parentAbs, { withFileTypes: true })).map(entry => entry.name))
    } catch (error) {
      // 父目录缺失（被删除）或路径被同名文件占据是预期降级：全部预设可选（写入侧 mkdir 自愈）；
      // 其余 errno（EACCES/EIO 等）留痕后再降级，不把真实故障静默降成「无可选目录」
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        writeLog('warn', 'editor', `目录建议读取失败（按无可选目录降级）: ${parentPath} ${describeError(error)}`)
      }
      existing = new Set()
    }
    return { options: options.filter(option => !existing.has(option.name)) }
  })

  // 09-catalog：获取全部清单目录路径→描述映射（目录树 tooltip）
  ipcMain.handle(C().ipcChannels.EDITOR_CATALOG_DESCRIPTIONS, async (event) => {
    const cwd = windowManager.getNovelCwdByEvent(event)
    if (!cwd) throw new Error('小说窗口未打开')
    return getAllCatalogDescriptions(await projectKindOfEvent(event, cwd))
  })

  // 项目写作参数（工作台「项目写作参数」弹窗）：读取生效值与来源 / 保存项目覆盖
  ipcMain.handle(C().ipcChannels.EDITOR_PROJECT_WRITING_PARAMS_GET, async (event) => {
    const cwd = windowManager.getNovelCwdByEvent(event)
    if (!cwd) throw new Error('小说窗口未打开')
    return resolveProjectWritingParams(cwd, await projectKindOfEvent(event, cwd))
  })

  ipcMain.handle(C().ipcChannels.EDITOR_PROJECT_WRITING_PARAMS_SAVE, async (event, data: unknown) => {
    const cwd = windowManager.getNovelCwdByEvent(event)
    if (!cwd) throw new Error('小说窗口未打开')
    const input = requireRecord(data, '项目写作参数无效')
    const kind = await projectKindOfEvent(event, cwd)
    const saved = await saveProjectWritingParams(cwd, {
      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision as string } : {}),
      overrides: input.overrides as Record<string, never>,
    }, kind)
    windowManager.broadcastRendererConfigChanged({ kind: 'writingParams' })
    return saved
  })

}
