// 工作空间级窗口管理器登记（轻量模块）：
// 后台对话/流水线需要按 novelId 登记 cwd，配置/列表写入需要广播渲染层；
// 这里只持有引用，不导入任何能力清单，避免外部驱动模式启动时加载内部工具集。
import type { WindowManager } from '../window-manager.js'
import { attachBroadcastWindowManager } from '../mcp-server/broadcast.js'

let managerRef: WindowManager | null = null

export function attachWorkspaceWindowManager(manager: WindowManager): void {
  managerRef = manager
  attachBroadcastWindowManager(manager)
}

export function detachWorkspaceWindowManager(): void {
  managerRef = null
  attachBroadcastWindowManager(null)
}

/** 当前登记（未登记为 null；调用方按「后台 cwd 不可用」拒绝） */
export function getWorkspaceWindowManager(): WindowManager | null {
  return managerRef
}
