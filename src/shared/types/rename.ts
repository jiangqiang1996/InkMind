export interface RenameScanRequest {
  oldName: string
}

export interface RenameApplyRequest {
  scanId: string
  newName: string
  confirmed: boolean
  /** 缺省表示确认全部展示命中；只允许本快照中已展示的 ID。 */
  excludedHitIds?: string[]
}

export interface RenameHit {
  id: string
  filePath: string
  line: number
  column: number
  context: string
  /** 文件内容哈希（sha256）：主进程 apply 的漂移检测基线（比对落盘前内容），
   *  渲染端不消费（RenameDialog 只用 id/context/line/column/filePath）——保留以维持
   *  scan 快照契约与快照命中一一对应 */
  hash: string
}

export interface RenameSkippedFile {
  filePath: string
  reason: string
}

export interface RenameFailure {
  success: false
  reason: string
}

export type RenameScanResponse = RenameFailure | {
  success: true
  scanId: string
  hits: RenameHit[]
  expiresAt: number
  truncated: boolean
  skipped: RenameSkippedFile[]
}

export type RenameFileResult = RenameSkippedFile & { status: 'skipped' }
  | {
    filePath: string
    status: 'written' | 'writtenWithoutHistory'
    replacements: number
    versionId?: string
    reason?: string
  }

/** 非跨文件事务：每个文件独立 CAS 写入；必须展示 results 中的跳过或部分失败。 */
export type RenameApplyResponse = RenameFailure | {
  success: true
  /** 实际落盘的文件数，含 writtenWithoutHistory。 */
  count: number
  replacements: number
  results: RenameFileResult[]
}
