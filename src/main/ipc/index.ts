// IPC 处理器统一注册入口，模块清单见下方 modules
import { writeLog } from '../logger.js'
import type { WindowManager } from '../window-manager.js'
import { registerWorkspaceIpc } from './workspace.js'
import { registerEditorIpc } from './editor.js'
import { registerAgentIpc } from './agent.js'
import { registerStatusIpc } from './status.js'
import { registerPipelineIpc } from './pipeline.js'
import { registerSettingsIpc } from './settings.js'
import { registerSkillsIpc } from './skills.js'
import { registerLoggingIpc } from './logging.js'
import { registerGlobalAssistantIpc } from './global-assistant.js'
import { registerImageIpc } from './image.js'
import { registerUsageIpc } from './usage.js'
import { registerRenameIpc } from './rename.js'
import { registerCustomAgentsIpc } from './custom-agents.js'
import { registerMcpServerIpc } from './mcp-server.js'
import { registerAppInfoIpc } from './app-info.js'
import { registerSnipIpc } from './snip.js'

export function registerAllIpcHandlers(windowManager: WindowManager): void {
  const modules: { name: string; fn: () => void }[] = [
    { name: 'workspace', fn: () => registerWorkspaceIpc(windowManager) },
    { name: 'editor', fn: () => registerEditorIpc(windowManager) },
    { name: 'agent', fn: () => registerAgentIpc(windowManager) },
    { name: 'status', fn: () => registerStatusIpc(windowManager) },
    { name: 'settings', fn: () => registerSettingsIpc(windowManager) },
    { name: 'pipeline', fn: () => registerPipelineIpc(windowManager) },
    { name: 'skills', fn: () => registerSkillsIpc(windowManager) },
    { name: 'logging', fn: () => registerLoggingIpc() },
    { name: 'global-assistant', fn: () => registerGlobalAssistantIpc(windowManager) },
    { name: 'image', fn: () => registerImageIpc(windowManager) },
    { name: 'usage', fn: () => registerUsageIpc(windowManager) },
    { name: 'rename', fn: () => registerRenameIpc(windowManager) },
    { name: 'custom-agents', fn: () => registerCustomAgentsIpc(windowManager) },
    { name: 'mcp-server', fn: () => registerMcpServerIpc(windowManager) },
    { name: 'app-info', fn: () => registerAppInfoIpc() },
    { name: 'snip', fn: () => registerSnipIpc(windowManager) },
  ]
  for (const mod of modules) {
    try {
      mod.fn()
    } catch (e) {
      // 整块能力不可用级故障：除 console.error（依赖钩子落盘）外显式 writeLog，
      // 留痕不依赖 console 钩子的安装时序与存活状态
      console.error(`[IPC] ${mod.name} 模块注册失败，该模块 IPC 能力不可用:`, e)
      writeLog('error', 'main', `IPC 模块 ${mod.name} 注册失败，该模块能力不可用: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`)
    }
  }
}
