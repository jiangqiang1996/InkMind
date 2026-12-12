import { ipcMain } from 'electron'
import { C } from '../../shared/app-config.js'
import type { RenameFailure } from '../../shared/types/rename.js'
import { renameOperations as operations, type RenameScope } from '../fs/rename-ops.js'
import type { WindowManager } from '../window-manager.js'
import { sendRendererEvent } from '../renderer-events.js'

export function registerRenameIpc(windowManager: WindowManager): void {
  const scopeFor = (event: Electron.IpcMainInvokeEvent): RenameScope | undefined => {
    const cwd = windowManager.getNovelCwdByEvent(event)
    const novelId = windowManager.getNovelIdByWebContents(event.sender)
    if (!cwd || !novelId || event.sender.isDestroyed()) return undefined
    return { cwd, novelId, senderId: event.sender.id }
  }
  // 非 Error 抛出值（字符串/对象等）不携带可用中文语境：回退通用失败文案（真源 rename.messages.genericFailure），
  // 不再误报「未授权」——unauthorized 仅属于无参 failure()（scope 缺失 = 窗口未授权）分支，与无关异常语义脱钩
  const failure = (error?: unknown): RenameFailure => {
    if (error instanceof Error) return { success: false, reason: error.message }
    return { success: false, reason: error === undefined ? C().rename.messages.unauthorized : C().rename.messages.genericFailure }
  }

  ipcMain.handle(C().ipcChannels.RENAME_SCAN, async (event, data: unknown) => {
    try {
      const scope = scopeFor(event)
      return scope ? await operations.scan(scope, data) : failure()
    } catch (error) { return failure(error) }
  })
  ipcMain.handle(C().ipcChannels.RENAME_APPLY, async (event, data: unknown) => {
    try {
      const scope = scopeFor(event)
      if (!scope) return failure()
      return await operations.apply(scope, data, () => {
        const current = scopeFor(event)
        return current?.cwd === scope.cwd && current.novelId === scope.novelId && current.senderId === scope.senderId
      }, change => {
        const receiver = windowManager.getWebContents(scope.novelId)
        if (!receiver || receiver.isDestroyed()) throw new Error(C().rename.messages.notificationFailed)
        sendRendererEvent(receiver, C().ipcChannels.AGENT_FILE_CHANGE, change)
      })
    } catch (error) { return failure(error) }
  })
}
