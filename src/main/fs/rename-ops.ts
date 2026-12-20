import { sha256Hex } from './content-hash.js'
import { randomUUID } from 'node:crypto'
import { lstat, open, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { C } from '../../shared/app-config.js'
import { normalizePathForCompare } from '../../shared/rel-path.js'
import type { FileChangeSummary, FileTreeNodeData } from '../../shared/types/index.js'
import type { RenameApplyResponse, RenameFileResult, RenameHit, RenameScanResponse, RenameSkippedFile } from '../../shared/types/rename.js'
import { isVersionRepoPath } from '../agent/version-paths.js'
import { loadVersionRepository } from '../agent/version-repository-loader.js'
import { readTree, resolveEntryAbsPath } from './file-ops.js'
import { StatusStore } from './status-store.js'
import { writeLog } from '../logger.js'

export interface RenameScope {
  cwd: string
  novelId: string
  senderId: number
}

interface SnapshotHit extends RenameHit { from: number; to: number }
interface Snapshot extends RenameScope {
  oldName: string
  hits: SnapshotHit[]
  expiresAt: number
  truncated: boolean
}

/** 扫描车道扩展：fileFilter 在树枚举后按能力矩阵裁剪候选文件（AI 车道只扫「可读且可写」文件） */
interface RenameScanOptions {
  fileFilter?: (filePath: string) => boolean
}

function requireName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > C().rename.maxNameLength || /[\0\r\n]/.test(value)) {
    throw new Error(C().rename.messages.invalidInput)
  }
  return value
}

function requireRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(C().rename.messages.invalidInput)
  return value as Record<string, unknown>
}

/** 展示文案归一（file-ops.normalizeEntryOpError 同口径）：原生 fs 错误（ENOENT/EACCES/EBUSY/EPERM…）
 *  的英文消息且带绝对路径，不得经 results/reason 直达渲染层——有 errno 即不采信原文，
 *  优先取 entryOpErrors 真源文案，无对应键则退回调用方给定的场景中文兜底；
 *  本模块自抛的中文错误（unsafePath/oversize 等）无 code，原样保留其具体原因 */
function detail(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback
  const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined
  if (!code) return error.message
  return C().uiMessages.entryOpErrors[code] ?? fallback
}

function collectFiles(nodes: FileTreeNodeData[], files: string[]): void {
  for (const node of nodes) {
    if (node.type === 'directory') collectFiles(node.children ?? [], files)
    else if (node.text === true && isVersionRepoPath(node.path)) files.push(node.path)
  }
}

/** 树过滤负责正常作用域；逐段检查负责扫描后被替换为链接的路径。
 *  条目路径守卫先行（resolveEntryAbsPath 内的 canonical 守卫统一归一为「路径越界」），
 *  逐段 lstat 兜住守卫放行后仍被换成链接的竞态。 */
async function requireRegularFile(cwd: string, filePath: string): Promise<string> {
  const { absPath } = resolveEntryAbsPath(cwd, filePath)
  const segments = filePath.split('/')
  let current = cwd
  for (const [index, part] of segments.entries()) {
    current = join(current, part)
    const stat = await lstat(current)
    if (stat.isSymbolicLink() || (index === segments.length - 1 ? !stat.isFile() : !stat.isDirectory())) {
      throw new Error(C().rename.messages.unsafePath)
    }
  }
  // 文件系统身份比较：win32/macOS 大小写不敏感（subst/网络盘 realpath 大小写可与 resolve 结果不同），
  // 严格相等会误判 unsafePath 拒改合法文件；统一走 shared/rel-path 的平台归一。
  const real = await realpath(absPath)
  const expected = resolve(absPath)
  if (normalizePathForCompare(real) !== normalizePathForCompare(expected)) {
    throw new Error(C().rename.messages.unsafePath)
  }
  return absPath
}

/** 有界读取且严格 UTF-8 解码，二进制伪装成 .txt 也不参加替换。 */
async function readText(cwd: string, filePath: string): Promise<{ content: string; bytes: number }> {
  const absPath = await requireRegularFile(cwd, filePath)
  const handle = await open(absPath, 'r')
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) throw new Error(C().rename.messages.unsafePath)
    await requireRegularFile(cwd, filePath)
    const openedPath = await lstat(absPath)
    if (openedPath.isSymbolicLink() || openedPath.dev !== stat.dev || openedPath.ino !== stat.ino) throw new Error(C().rename.messages.unsafePath)
    if (stat.size > C().search.maxFileSize) throw new Error(C().rename.messages.oversize)
    const buffer = Buffer.alloc(stat.size + 1)
    let bytes = 0
    while (bytes < buffer.length) {
      const result = await handle.read(buffer, bytes, buffer.length - bytes, bytes)
      if (!result.bytesRead) break
      bytes += result.bytesRead
    }
    // 读取中增长不属于稳定快照；拒绝而非截断文本后继续改名。
    if (bytes > stat.size) throw new Error(C().rename.messages.drifted)
    await requireRegularFile(cwd, filePath)
    const currentPath = await lstat(absPath)
    if (currentPath.isSymbolicLink() || currentPath.dev !== stat.dev || currentPath.ino !== stat.ino) throw new Error(C().rename.messages.unsafePath)
    let content: string
    try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, bytes)) } catch {
      throw new Error(C().rename.messages.nonText)
    }
    if (content.includes('\0')) throw new Error(C().rename.messages.nonText)
    return { content, bytes }
  } finally {
    await handle.close()
  }
}

/** 快照只在主进程持有；前端不能提供路径、偏移或基线内容。 */
export class RenameOperations {
  private readonly snapshots = new Map<string, Snapshot>()

  async scan(scope: RenameScope, data: unknown, options?: RenameScanOptions): Promise<RenameScanResponse> {
    try {
      const oldName = requireName(requireRecord(data).oldName)
      const config = C().rename
      if ([config.snapshotTtlMs, config.maxSnapshots, config.maxHits, config.maxFiles, config.maxTotalBytes, config.maxNameLength, C().search.maxFileSize].some(value => !Number.isSafeInteger(value) || value <= 0)) {
        throw new Error(config.messages.configInvalid)
      }
      const cwd = await realpath(scope.cwd)
      const files: string[] = []
      collectFiles(await readTree(cwd, { skipWordCount: true }), files)
      const candidates = options?.fileFilter ? files.filter(options.fileFilter) : files
      // 锁定文件不参与扫描：apply 阶段会跳过锁定命中，扫描先报命中会让用户看到虚高的替换数。
      // 台账读取失败按未锁定处理（apply 仍会二次执法），不让状态文件损坏阻断改名入口。
      const status = await StatusStore.loadForRead(cwd).catch(() => null)
      const hits: SnapshotHit[] = []
      const skipped: RenameSkippedFile[] = []
      let truncated = candidates.length > config.maxFiles
      let totalBytes = 0
      scanFiles: for (const filePath of candidates.slice(0, config.maxFiles)) {
        if (status?.isLocked(filePath)) {
          skipped.push({ filePath, reason: config.messages.lockedScan })
          continue
        }
        let content: string
        try {
          const file = await readText(cwd, filePath)
          totalBytes += file.bytes
          if (totalBytes > config.maxTotalBytes) { truncated = true; break }
          content = file.content
        } catch (error) {
          skipped.push({ filePath, reason: detail(error, config.messages.readFailed) })
          truncated = true
          continue
        }
        let from = content.indexOf(oldName)
        if (from < 0) continue
        const contentHash = sha256Hex(content)
        let line = 1
        let lineStart = 0
        let cursor = 0
        while (from >= 0) {
          // 多读一个命中作哨兵：恰好达到上限但已扫描完毕不误判截断。
          if (hits.length === config.maxHits) { truncated = true; break scanFiles }
          for (; cursor < from; cursor++) {
            if (content[cursor] === '\n') { line++; lineStart = cursor + 1 }
          }
          const to = from + oldName.length
          hits.push({ id: sha256Hex(JSON.stringify([filePath, contentHash, from, oldName])), filePath, hash: contentHash,
            from, to, line, column: from - lineStart + 1,
            context: content.slice(Math.max(lineStart, from - C().search.previewRadius), Math.min(content.length, to + C().search.previewRadius)) })
          from = content.indexOf(oldName, to)
        }
      }
      const now = Date.now()
      for (const [id, snapshot] of this.snapshots) if (snapshot.expiresAt <= now) this.snapshots.delete(id)
      while (this.snapshots.size >= config.maxSnapshots) this.snapshots.delete(this.snapshots.keys().next().value!)
      const scanId = randomUUID()
      const expiresAt = now + config.snapshotTtlMs
      this.snapshots.set(scanId, { ...scope, cwd, oldName, hits, expiresAt, truncated })
      return { success: true, scanId, expiresAt, truncated, skipped,
        hits: hits.map(({ from: _from, to: _to, ...hit }) => hit) }
    } catch (error) {
      return { success: false, reason: detail(error, C().rename.messages.invalidInput) }
    }
  }

  async apply(scope: RenameScope, data: unknown, isAuthorized: () => boolean, notify: (change: FileChangeSummary) => void): Promise<RenameApplyResponse> {
    try {
      const input = requireRecord(data)
      const newName = requireName(input.newName)
      const cwd = await realpath(scope.cwd)
      const snapshot = typeof input.scanId === 'string' ? this.snapshots.get(input.scanId) : undefined
      const messages = C().rename.messages
      if (!snapshot || snapshot.expiresAt <= Date.now()) {
        if (typeof input.scanId === 'string') this.snapshots.delete(input.scanId)
        throw new Error(messages.invalidSnapshot)
      }
      if (snapshot.cwd !== cwd || snapshot.novelId !== scope.novelId || snapshot.senderId !== scope.senderId || !isAuthorized()) throw new Error(messages.unauthorized)
      if (snapshot.truncated) throw new Error(messages.truncated)
      if (input.confirmed !== true) throw new Error(messages.unconfirmed)
      const shown = new Set(snapshot.hits.map(hit => hit.id))
      if (input.excludedHitIds !== undefined && (!Array.isArray(input.excludedHitIds) || input.excludedHitIds.length > shown.size || input.excludedHitIds.some(id => typeof id !== 'string' || !shown.has(id)))) {
        throw new Error(messages.invalidSelection)
      }
      const excluded = new Set(input.excludedHitIds as string[] | undefined)
      // 同步消费发生在任何写入 await 之前；并发 apply 也只有一个获准。
      this.snapshots.delete(input.scanId as string)
      const byFile = new Map<string, SnapshotHit[]>()
      for (const hit of snapshot.hits) {
        const group = byFile.get(hit.filePath)
        if (group) group.push(hit)
        else byFile.set(hit.filePath, [hit])
      }
      const { getVersionRepository } = await loadVersionRepository()
      const repository = getVersionRepository(cwd, scope.novelId)
      // 已知历史不可用时先拒绝，避免 write() 的先落盘后记录语义造成可预防的部分成功。
      if (snapshot.oldName !== newName && snapshot.hits.some(hit => !excluded.has(hit.id))) {
        try { await repository.initialize() } catch (error) {
          throw new Error(`${messages.historyUnavailable}：${detail(error, messages.writeFailed)}`)
        }
      }
      const results: RenameFileResult[] = []
      let count = 0
      let replacements = 0
      for (const [filePath, fileHits] of byFile) {
        const kept = fileHits.filter(hit => !excluded.has(hit.id))
        let reason: string | undefined
        let content: string | undefined
        if (!kept.length) reason = messages.excluded
        else if (newName === snapshot.oldName) reason = messages.unchanged
        else if (!isAuthorized() || await realpath(scope.cwd).catch(() => '') !== cwd) reason = messages.unauthorized
        else {
          try {
            if ((await StatusStore.loadForRead(cwd)).isLocked(filePath)) reason = messages.locked
            else {
              content = (await readText(cwd, filePath)).content
              if (sha256Hex(content) !== fileHits[0].hash) reason = messages.drifted
            }
          } catch (error) { reason = detail(error, messages.unsafePath) }
        }
        if (reason !== undefined || content === undefined) {
          results.push({ filePath, status: 'skipped', reason: reason ?? messages.unsafePath })
          continue
        }
        const parts: string[] = []
        let cursor = 0
        for (const hit of kept) {
          parts.push(content.slice(cursor, hit.from), newName)
          cursor = hit.to
        }
        parts.push(content.slice(cursor))
        const next = parts.join('')
        let change: FileChangeSummary | undefined
        try {
          await requireRegularFile(cwd, filePath)
          if (!isAuthorized()) throw new Error(messages.unauthorized)
          change = await repository.write({ filePath, content: next, expectedContent: content, source: 'user' })
        } catch (error) {
          const message = detail(error, messages.writeFailed)
          if (message.startsWith(C().uiMessages.writeOkHistoryFailed)) {
            count++; replacements += kept.length
            results.push({ filePath, status: 'writtenWithoutHistory', replacements: kept.length, reason: `${messages.historyFailed}：${message}` })
          } else {
            let failure = message
            try {
              if ((await StatusStore.loadForRead(cwd)).isLocked(filePath)) failure = messages.locked
              else if (sha256Hex((await readText(cwd, filePath)).content) !== fileHits[0].hash) failure = messages.drifted
            } catch { /* 保留写入守卫的原始失败原因。 */ }
            results.push({ filePath, status: 'skipped', reason: failure })
          }
          continue
        }
        count++; replacements += kept.length
        let warning: string | undefined
        if (change) {
          try { notify(change) } catch { warning = messages.notificationFailed }
        }
        results.push({ filePath, status: 'written', replacements: kept.length, versionId: change?.versionId, ...(warning ? { reason: warning } : {}) })
      }
      // 批量改写跨文件用户数据变更：单条可检索总结日志（何时改了哪些文件、跳过多少）
      writeLog('info', 'main', `[rename] apply 完成 scanId=${String(input.scanId)} count=${count} replacements=${replacements} skipped=${results.filter(item => item.status === 'skipped').length}`)
      return { success: true, count, replacements, results }
    } catch (error) {
      return { success: false, reason: detail(error, C().rename.messages.invalidInput) }
    }
  }
}

/** 全应用单一实例：宿主改名确认对话框（ipc/rename.ts）独占 apply；AI 工具车道（agent/rename-tools.ts）
 *  只注册 scan，与宿主共享同一快照表，scanId 跨车道可解析；scope.senderId 绑定隔离两车道的相互重放 */
export const renameOperations = new RenameOperations()
