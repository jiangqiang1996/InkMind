// 文件锁定状态（锁定/未锁定 二态模型，schemaVersion 3）
//
// 锁定是「只读」承诺的实现层：文件条目锁定 = 该文件禁止修改；目录条目锁定 =
// 目录及其全部后代禁止修改、禁止新建、禁止删除与移动。目录锁定采用**继承**语义——
// 后代条目不必逐条落盘，查询时向上折叠祖先目录条目，解锁父目录即整体释放
// （后代自身若另有直接锁定条目，仍保持锁定）。
//
// 锁定台账落 `<小说>/.inkmind/status.json`（`.inkmind` 是模型写入黑名单，
// 模型无法自行解锁）。

export type LockStatus = 'locked' | 'unlocked'

/** 条目类型：文件与目录共用一张台账，按类型分表存放 */
export type LockKind = 'file' | 'directory'

export interface LockStatusEntry {
  status: LockStatus
  updatedAt: string
}

export interface StatusFile {
  schemaVersion: 3
  files: Record<string, LockStatusEntry>
  directories: Record<string, LockStatusEntry>
}

/** 全量锁定台账快照（树水合与测试断言共用；null 原型由 StatusStore 保证） */
export interface LockSnapshot {
  files: Record<string, LockStatusEntry>
  directories: Record<string, LockStatusEntry>
}

export interface StatusSetRequest {
  path: string
  kind: LockKind
  status: LockStatus
}

export interface StatusSetResponse {
  path: string
  kind: LockKind
  status: LockStatus
  updatedAt: string
}
