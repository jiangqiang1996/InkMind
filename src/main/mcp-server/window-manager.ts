// 对外 MCP 服务与窗口管理器的接线（与工具集注册解耦）：
// 外部驱动模式不需要加载内部能力清单，但同样需要后台 cwd 登记、列表广播与导入置备广播。
import type { WindowManager } from '../window-manager.js'
import { attachWorkspaceWindowManager, detachWorkspaceWindowManager } from '../workspace-tools/window-manager.js'
import { attachImportStagingWindowManager, detachImportStagingWindowManager } from '../agent/import-staging.js'

export function attachMcpServerWindowManager(manager: WindowManager): void {
  attachWorkspaceWindowManager(manager)
  attachImportStagingWindowManager(manager)
}

export function detachMcpServerWindowManager(): void {
  detachWorkspaceWindowManager()
  detachImportStagingWindowManager()
}
