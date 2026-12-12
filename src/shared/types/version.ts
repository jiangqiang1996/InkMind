import type { FileChangeSummary } from './index.js'

export interface VersionListItem {
  versionId: string
  timestamp: string
  filePath: string
  source: 'ai' | 'user' | 'rollback'
  operation: 'replace' | 'append' | 'rollback'
  agentId?: string
  taskId?: string
  addedLines: number
  removedLines: number
  isCurrent: boolean
}

export interface VersionListRequest {
  filePath?: string
  /** 服务端来源筛选：避免前端跨页扫描过滤（大历史下数十次串行 IPC） */
  source?: VersionListItem['source']
  limit?: number
  cursor?: string
}

/** 变更文件统计（全量索引内存计算）：版本面板左栏文件列表数据源 */
export interface VersionFileStat {
  filePath: string
  count: number
  latestTimestamp: string
}

export interface VersionListResponse {
  items: VersionListItem[]
  /** 命中来源筛选的全部文件统计（忽略 filePath 过滤，便于左栏切换文件），按最近变更倒序 */
  files: VersionFileStat[]
  nextCursor?: string
}

export interface VersionDiffResponse {
  filePath: string
  beforeContent: string
  afterContent: string
  baseVersionId?: string
  versionId: string
  addedLines: number
  removedLines: number
  /** 恢复操作的预览：当前磁盘 → 此次写入前内容。 */
  currentContent: string
  currentExists: boolean
}

export type RollbackVersionResponse =
  | { success: true; filePath: string; content: string; fileChange: FileChangeSummary }
  | { success: false; reason: 'working-tree-changed'; currentContent: string; targetContent: string; baseContent: string }
