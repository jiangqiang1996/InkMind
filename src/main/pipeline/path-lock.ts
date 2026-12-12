// 写目标串行锁（并发池的第二道防线）
//
// 并发池按依赖边放行单元，但两个单元可能声明同一写目标（作者手误，或「摘要与正文」这类
// 同卷不同章之外的交集）。声明式写入经版本仓库 CAS 重试仍可能互相覆盖，故按路径串行：
// 同一路径的临界区一次只进一个单元。
//
// 目录与文件共用同一把锁：`章纲/`（目录型产物）与 `章纲/0001-开端.md` 指向同一棵子树，
// 只按精确字符串建键会让两者并行写同一目录。锁键因此按路径前缀判冲突——
// 祖先目录与后代路径互斥，兄弟文件仍可并行（不会把整本书的章节写入串行化）。
//
// 调用方负责把锁键限定到具体小说（引擎传 join(cwd, 相对路径)）：不同小说的同名相对路径
// 本可并行，裸相对路径会让它们互相排队。
import { filesystemPathKey } from '../fs/workspace-path-guard.js'

interface LockEntry {
  keys: string[]
  release: () => void
}

const active = new Set<LockEntry>()
const waiters = new Set<() => void>()

/** 路径锁键（POSIX 归一 + 文件系统身份大小写归一 + 去尾斜杠）。
 *  大小写归一走单源 filesystemPathKey（平台感知）：无条件 toLowerCase 会在大小写敏感文件系统
 *  （Linux）上把两个不同文件折成同一把锁键——保守方向只损失并行度，但归一口径必须单源。 */
function normalizeLockKey(path: string): string {
  return filesystemPathKey(path.replace(/\\/g, '/')).replace(/\/+$/, '')
}

/** 两个锁键是否指向同一产物或同一子树（任一为另一的目录前缀） */
function lockKeysConflict(a: string, b: string): boolean {
  if (a === b) return true
  const shorter = a.length < b.length ? a : b
  const longer = a.length < b.length ? b : a
  return longer.startsWith(`${shorter}/`)
}

/** 声明式写路径冲突判定（编译器与运行期锁共用同一口径） */
export function writePathsConflict(a: string, b: string): boolean {
  return lockKeysConflict(normalizeLockKey(a), normalizeLockKey(b))
}

function conflictsWithActive(keys: readonly string[]): boolean {
  for (const entry of active) {
    for (const held of entry.keys) {
      for (const key of keys) {
        if (lockKeysConflict(held, key)) return true
      }
    }
  }
  return false
}

function wakeWaiters(): void {
  const pending = [...waiters]
  waiters.clear()
  for (const retry of pending) retry()
}

function abortError(): Error {
  return new Error('任务已中止')
}

/** 等到全部锁键都可占用后登记持锁；signal 中止时移除等待者并拒绝，不启动任务。 */
function acquire(keys: readonly string[], signal?: AbortSignal): Promise<() => void> {
  return new Promise((resolve, reject) => {
    let settled = false
    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort)
      waiters.delete(attempt)
    }
    const onAbort = (): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(abortError())
    }
    const attempt = (): void => {
      if (settled) return
      if (signal?.aborted) {
        onAbort()
        return
      }
      if (conflictsWithActive(keys)) {
        waiters.add(attempt)
        return
      }
      let released = false
      const entry: LockEntry = {
        keys: [...keys],
        release: () => {
          if (released) return
          released = true
          active.delete(entry)
          wakeWaiters()
        },
      }
      settled = true
      cleanup()
      active.add(entry)
      resolve(entry.release)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    attempt()
  })
}

/** 同一写路径（或祖先目录与后代）的临界区串行执行；不同路径互不阻塞。 */
export function withPathLock<T>(paths: readonly string[], task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const keys = [...new Set(paths.map(normalizeLockKey))].sort()
  if (keys.length === 0) {
    if (signal?.aborted) return Promise.reject(abortError())
    return task()
  }
  // 多路径一次性取齐：等齐前序持有者再进临界区（避免「按序逐个加锁」时两单元交叉持锁互相等待）
  return acquire(keys, signal).then(async release => {
    try {
      if (signal?.aborted) throw abortError()
      return await task()
    } finally {
      release()
    }
  })
}
