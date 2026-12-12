// 文件锁定状态 store（锁定/未锁定 二态；文件与目录共用，目录锁定对后代继承）
import { defineStore } from 'pinia'
import { reactive } from 'vue'
import type { LockStatus, LockStatusEntry, LockKind } from '@shared/types/status'
import type { FileTreeNodeData } from '@shared/types'

export const useStatusStore = defineStore('status', () => {
  // null 原型：以文件路径为键，'__proto__'/'constructor' 等病态文件名会命中 Object.prototype 成员
  // 污染存在性判断（与 editor store 的 editorContents 同款防护）
  const entries = reactive<Record<string, LockStatusEntry>>(Object.create(null))
  /** 直接锁定的目录集合（相对路径）：判定后代继承与「父目录已锁定」菜单态 */
  const lockedDirectories = reactive(new Set<string>())

  /** 写入锁定状态：updatedAt 以主进程落盘返回值（status.json 落盘值）为单一事实源，
   *  渲染层本地时钟与落盘值可能漂移（影响展示与排序一致性）。
   *  内部不捕获拒绝：调用方负责 try/catch 与用户提示（useContextMenu.setLockState 等已按此口径） */
  async function setStatus(path: string, kind: LockKind, status: LockStatus) {
    const result = await window.inkmind.status.set({ path, kind, status })
    entries[path] = { status, updatedAt: result.updatedAt }
    if (kind === 'directory') {
      if (status === 'locked') lockedDirectories.add(path)
      else lockedDirectories.delete(path)
    }
  }

  /** 从文件树节点中提取状态信息（树加载后调用）：
   *  整树重建语义——水合后缓存与本次树对齐，清除树中已不存在路径的幽灵条目
   *  （应用外删除的文件不会触发 syncDelete，残留 locked 条目会误锁重建的同名文件）。
   *  树节点的 status 是**生效**状态（祖先目录锁定已向下传播），lockDirect 标记自身直接锁定。 */
  function hydrateFromTree(nodes: FileTreeNodeData[]) {
    const seenPaths = new Set<string>()
    const nextDirectories = new Set<string>()
    // 整树水合共用同一时间戳：避免逐节点重复取当前时间造成同批条目毫秒级漂移
    const hydratedAt = new Date().toISOString()
    const walk = (items: FileTreeNodeData[]) => {
      for (const node of items) {
        seenPaths.add(node.path)
        if (node.status) {
          // 树节点契约不携带状态时间戳（FileTreeNodeData 仅 status 字段），水合时刻为唯一可用值；
          // 精确锁定时间以主进程 status.json 落盘值为准
          entries[node.path] = { status: node.status, updatedAt: hydratedAt }
        } else if (entries[node.path]) {
          // 条目在树中但状态记录已消失（status.json 被外部删除/损坏，主进程视为未锁定）：
          // 清除残留缓存条目，否则 isLocked 跨刷新误报锁定、误拦合法操作
          delete entries[node.path]
        }
        if (node.type === 'directory' && node.lockDirect && node.status === 'locked') nextDirectories.add(node.path)
        if (node.children) walk(node.children)
      }
    }
    walk(nodes)
    for (const path of Object.keys(entries)) {
      if (!seenPaths.has(path)) delete entries[path]
    }
    lockedDirectories.clear()
    for (const path of nextDirectories) lockedDirectories.add(path)
  }

  /** 路径是否锁定（自身条目或任一祖先目录；未记录视为未锁定） */
  function isLocked(filePath: string): boolean {
    if (entries[filePath]?.status === 'locked') return true
    return underLockedDirectory(filePath)
  }

  function underLockedDirectory(filePath: string): boolean {
    for (const directory of lockedDirectories) {
      if (filePath.startsWith(`${directory}/`)) return true
    }
    return false
  }

  async function syncDelete(filePath: string) {
    const result = await window.inkmind.status.syncDelete({ filePath })
    if (result.removed) {
      const prefix = `${filePath}/`
      for (const key of Object.keys(entries)) {
        if (key === filePath || key.startsWith(prefix)) delete entries[key]
      }
      for (const directory of [...lockedDirectories]) {
        if (directory === filePath || directory.startsWith(prefix)) lockedDirectories.delete(directory)
      }
    }
    return result
  }

  /** 重命名/移动共用的状态迁移：主进程落盘成功后把本地缓存条目迁到新路径。
   *  与主进程 syncRename 同口径——精确键与 `oldPath/` 前缀子孙键一并迁移，
   *  目录移动后子孙锁定条目不滞留旧前缀（残留键会被下次 hydrateFromTree 整树重建清除，锁定静默丢失） */
  async function migratePath(
    invoke: () => Promise<{ oldPath: string; newPath: string; migrated: boolean }>,
    oldPath: string,
  ) {
    const result = await invoke()
    if (result.migrated) {
      const prefix = `${oldPath}/`
      for (const key of Object.keys(entries)) {
        if (key !== oldPath && !key.startsWith(prefix)) continue
        const nextKey = key === oldPath ? result.newPath : result.newPath + key.slice(oldPath.length)
        entries[nextKey] = { ...entries[key] }
        delete entries[key]
      }
      for (const directory of [...lockedDirectories]) {
        if (directory !== oldPath && !directory.startsWith(prefix)) continue
        lockedDirectories.delete(directory)
        lockedDirectories.add(directory === oldPath ? result.newPath : result.newPath + directory.slice(oldPath.length))
      }
    }
    return result
  }

  function syncRename(oldPath: string, newPath: string) {
    return migratePath(() => window.inkmind.status.syncRename({ oldPath, newPath }), oldPath)
  }

  function syncMove(oldPath: string, newPath: string) {
    return migratePath(() => window.inkmind.status.syncMove({ oldPath, newPath }), oldPath)
  }

  return {
    entries,
    lockedDirectories,
    setStatus,
    hydrateFromTree,
    isLocked,
    syncDelete,
    syncRename,
    syncMove,
  }
})
