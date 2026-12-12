// 06-status-tracking IPC 处理器（锁定/未锁定 二态模型）
import { ipcMain } from 'electron'
import { requireRecord, requireRelativePath as validateRelativePath } from './validation.js'
import { C } from '../../shared/app-config.js'
import type { WindowManager } from '../window-manager.js'
import { StatusStore } from '../fs/status-store.js'
import type { LockStatus, LockKind } from '../../shared/types/status.js'

const STATUS_VALUES = new Set<LockStatus>(['locked', 'unlocked'])
const KIND_VALUES = new Set<LockKind>(['file', 'directory'])

const statusMutationQueues = new Map<string, Promise<void>>()

// 按 cwd 串行化状态变更：result 向调用方传播业务错误；tail 两臂均归一 undefined 恒 fulfilled，
// 队列延续由 tail 语义保证（前驱失败不阻断后继操作，无需额外 catch）；finally 中自引用比对，
// 仅当队列尾部仍是本次 tail 时删除 Map 条目，避免误删后继操作已替换的新队列
function enqueueStatusMutation<T>(cwd: string, operation: (store: StatusStore) => Promise<T> | T): Promise<T> {
  const previous = statusMutationQueues.get(cwd) ?? Promise.resolve()
  const result = previous.then(async () => operation(await StatusStore.load(cwd)))
  const tail = result.then(() => undefined, () => undefined)
  statusMutationQueues.set(cwd, tail)
  void tail.finally(() => {
    if (statusMutationQueues.get(cwd) === tail) statusMutationQueues.delete(cwd)
  })
  return result
}

// 相对路径校验统一复用 validation.ts requireRelativePath（editor.ts/agent.ts 同一来源）：
// status 口径——'.' 段拒绝、纯空白段（a//b、a/ /b）拒绝、结尾斜杠按空段拒绝
function requireRelativePath(data: unknown, field: string): string {
  const input = requireRecord(data, '状态参数无效')
  return validateRelativePath(input[field], '状态路径无效', { rejectBlankSegments: true })
}

function requireStatus(value: unknown): LockStatus {
  if (typeof value !== 'string' || !STATUS_VALUES.has(value as LockStatus)) throw new Error('状态值无效')
  return value as LockStatus
}

function requireKind(value: unknown): LockKind {
  if (typeof value !== 'string' || !KIND_VALUES.has(value as LockKind)) throw new Error('锁定条目类型无效')
  return value as LockKind
}

export function registerStatusIpc(windowManager: WindowManager): void {
  // EP-102 status:set：设置文件/目录锁定状态（目录条目对全部后代继承）
  ipcMain.handle(C().ipcChannels.STATUS_SET, async (event, data: unknown) => {
    const cwd = windowManager.getNovelCwdByEvent(event)
    if (!cwd) throw new Error('小说窗口未打开')
    const input = requireRecord(data, '状态参数无效')
    const path = requireRelativePath(input, 'path')
    const kind = requireKind(input.kind)
    const status = requireStatus(input.status)
    return enqueueStatusMutation(cwd, async store => {
      const result = store.setStatus(path, kind, status)
      await store.save(cwd)
      return result
    })
  })

  // EP-106 status:sync-delete：文件删除同步状态条目
  ipcMain.handle(C().ipcChannels.STATUS_SYNC_DELETE, async (event, data: unknown) => {
    const cwd = windowManager.getNovelCwdByEvent(event)
    if (!cwd) throw new Error('小说窗口未打开')
    // 纯函数校验在入队前完成（与 STATUS_SET 同构）：非法路径不再占用串行队列槽位、不触发 status.json 磁盘加载
    const filePath = requireRelativePath(data, 'filePath')
    return enqueueStatusMutation(cwd, async store => {
      const result = store.syncDelete(filePath)
      await store.save(cwd)
      return result
    })
  })

  // EP-107/EP-108 status:sync-rename 与 sync-move：入参形态（oldPath/newPath）与编排完全同构，
  // 仅 store 方法不同（两者均迁移精确键 + `oldPath/` 前缀子孙键，目录移动/重命名不丢锁定状态）——共用注册函数消除逐行双写
  const registerPathSync = (channel: string, method: 'syncRename' | 'syncMove') => {
    ipcMain.handle(channel, async (event, data: unknown) => {
      const cwd = windowManager.getNovelCwdByEvent(event)
      if (!cwd) throw new Error('小说窗口未打开')
      const input = requireRecord(data, '同步参数无效')
      const oldPath = requireRelativePath(input, 'oldPath')
      const newPath = requireRelativePath(input, 'newPath')
      return enqueueStatusMutation(cwd, async store => {
        const result = store[method](oldPath, newPath)
        await store.save(cwd)
        return result
      })
    })
  }
  registerPathSync(C().ipcChannels.STATUS_SYNC_RENAME, 'syncRename')
  registerPathSync(C().ipcChannels.STATUS_SYNC_MOVE, 'syncMove')
}