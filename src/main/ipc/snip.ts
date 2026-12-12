// 截图贴图 IPC 接线：参数形态校验 + 调用 SnipManager；业务状态与窗口生命周期全在 manager 内。
// 授权：SNIP_START/SNIP_CONFIRM 走全局门禁；已存在会话的渲染/取消与贴图关闭/保存频道在
// 截图贴图频道在专用窗口（snip/pin）不可被业务门禁误伤，避免全屏选择层或置顶贴图被锁死。

import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { C } from '../../shared/app-config.js'
import type { SnipRect } from '../../shared/types/snip.js'
import type { WindowManager } from '../window-manager.js'
import { SnipManager } from '../snip/snip-manager.js'
import { requireRecord } from './validation.js'

let manager: SnipManager | null = null

function activeManager(): SnipManager {
  if (!manager) throw new Error(C().snip.ui.sessionUnavailable)
  return manager
}

function requireRect(value: unknown): SnipRect {
  const input = requireRecord(value, C().snip.ui.invalidRect)
  const fields = ['x', 'y', 'width', 'height'] as const
  for (const field of fields) {
    if (typeof input[field] !== 'number' || !Number.isFinite(input[field])) {
      throw new Error(C().snip.ui.invalidRect)
    }
  }
  return {
    x: input.x as number,
    y: input.y as number,
    width: input.width as number,
    height: input.height as number,
  }
}

function requirePosition(data: unknown): { x: number; y: number } {
  const input = requireRecord(data, C().snip.ui.invalidPosition)
  if (typeof input.x !== 'number' || !Number.isFinite(input.x) ||
    typeof input.y !== 'number' || !Number.isFinite(input.y)) {
    throw new Error(C().snip.ui.invalidPosition)
  }
  return { x: input.x, y: input.y }
}

export function registerSnipIpc(windowManager: WindowManager): void {
  const channels = C().ipcChannels
  const instance = new SnipManager({
    showListWindow: () => windowManager.showListWindow(),
    onAllPrimaryWindowsClosed: handler => windowManager.onAllPrimaryWindowsClosed(handler),
  })
  manager = instance
  instance.install()

  ipcMain.handle(channels.SNIP_START, () => activeManager().startCapture())
  ipcMain.handle(channels.SNIP_SESSION_GET, event => activeManager().getSession(event.sender))
  ipcMain.handle(channels.SNIP_READY, event => activeManager().readyOverlay(event.sender))
  ipcMain.handle(channels.SNIP_CONFIRM, (event, data) => {
    const payload = requireRecord(data, C().snip.ui.invalidRect)
    return activeManager().confirmSelection(event.sender, requireRect(payload.rect))
  })
  ipcMain.handle(channels.SNIP_CANCEL, event => activeManager().cancelSelection(event.sender))

  ipcMain.handle(channels.PIN_STATE_GET, (event: IpcMainInvokeEvent) => activeManager().getPinState(event.sender))
  ipcMain.handle(channels.PIN_READY, (event: IpcMainInvokeEvent) => activeManager().readyPin(event.sender))
  ipcMain.handle(channels.PIN_FOCUS, (event: IpcMainInvokeEvent) => activeManager().focusPin(event.sender))
  ipcMain.handle(channels.PIN_MOVE, (event: IpcMainInvokeEvent, data) => {
    const position = requirePosition(data)
    return activeManager().movePin(event.sender, position.x, position.y)
  })
  ipcMain.handle(channels.PIN_MENU, (event: IpcMainInvokeEvent) => activeManager().showPinMenu(event.sender))
  ipcMain.handle(channels.PIN_CLOSE, (event: IpcMainInvokeEvent) => activeManager().closePin(event.sender))
}

/** 退出清理（before-quit 链调用）：幂等；未安装时 no-op。 */
export function shutdownSnipFeature(): void {
  manager?.shutdown()
  manager = null
}
