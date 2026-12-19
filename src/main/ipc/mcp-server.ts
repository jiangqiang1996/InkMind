// 对外 MCP 服务 IPC（status / set-enabled / rotate-token）
//
// 令牌明文只由此出口下发给设置面板，MCP 请求侧只做比对，不经渲染层。
//
// 启停语义的单一真源是用户在设置面板的开关（工作空间 settings.yaml 的
// mcpServerNamespace 段）：出厂缺省关闭，未手动开启过就不监听端口、不生成令牌；
// 用户的选择被记住，下次启动按此恢复（启动路径在 main/index.ts 读同一份）。
import { ipcMain, app } from 'electron'
import { C } from '../../shared/app-config.js'
import type { McpServerStatus } from '../../shared/types/plan-features.js'
import type { McpServerMode } from '../../shared/types/mcp.js'
import type { WindowManager } from '../window-manager.js'
import { requireRecord } from './validation.js'
import { writeLog } from '../logger.js'
import { getMcpServerSettings, saveMcpServerSettings } from '../settings/runtime-settings.js'
import { withSettingsFileLock } from '../settings/settings-write-queue.js'

/** 状态出口：把运行实况（mcp-server 模块）、用户启停意图与运行模式（settings.yaml）合成面板契约。
 *  语义分离由面板分别呈现：开关看意图、状态行看实况、模式单选看 settings.yaml。
 *  MCP SDK 只在真正查询/操作 MCP 时加载：ipc 模块在首窗创建前注册，静态导入会把
 *  @modelcontextprotocol/sdk 的模块求值（~0.25s）拖进启动热路径。 */
async function statusSnapshot(): Promise<McpServerStatus> {
  const [{ mcpServerRuntime }, settings] = await Promise.all([
    import('../mcp-server/index.js'),
    getMcpServerSettings(),
  ])
  return {
    ...mcpServerRuntime(),
    enabled: settings.enabled,
    mode: settings.mode,
    requireAuth: settings.requireAuth,
  }
}

function requireMode(value: unknown): McpServerMode {
  if (value === 'internal' || value === 'external') return value
  throw new Error('对外 MCP 服务模式无效（只能是 internal 或 external）')
}

export function registerMcpServerIpc(windowManager: WindowManager): void {
  // 归属校验：令牌明文与启停/轮换都是本机敏感操作，任一被攻陷的渲染窗口（XSS）都不得
  // 读取或轮换接入令牌（与 usage 同款 isKnownRenderer 门）。入口只认已注册窗口，
  // 越权一律 fail-closed 抛中文错误。
  const authorize = (event: Electron.IpcMainInvokeEvent): void => {
    if (!windowManager.isKnownRenderer(event.sender)) throw new Error('窗口未授权访问对外 MCP 服务')
  }
  ipcMain.handle(C().ipcChannels.MCP_SERVER_STATUS, async (event) => {
    authorize(event)
    return statusSnapshot()
  })

  ipcMain.handle(C().ipcChannels.MCP_SERVER_SET_ENABLED, async (event, data: unknown) => {
    authorize(event)
    const input = requireRecord(data, '对外 MCP 服务参数无效')
    if (typeof input.enabled !== 'boolean') throw new Error('对外 MCP 服务开关必须是布尔值')
    const enabled = input.enabled
    const mode = input.mode === undefined ? undefined : requireMode(input.mode)
    if (input.requireAuth !== undefined && typeof input.requireAuth !== 'boolean') {
      throw new Error('对外 MCP 服务认证开关必须是布尔值')
    }
    const requireAuth: boolean | undefined = typeof input.requireAuth === 'boolean' ? input.requireAuth : undefined
    // 先落盘再动作：意图是权威真源，即使随后启停失败也要记住用户的选择（下次启动按此重试）。
    // 启停 / 模式 / 认证开关同段一次写入，且与迁移/恢复出厂共用设置写锁：避免在迁移窗口
    // 把旧根的 settings.yaml 重新写活或按旧根启停服务。
    await withSettingsFileLock(async () => {
      await saveMcpServerSettings({ enabled, ...(mode ? { mode } : {}), ...(requireAuth === undefined ? {} : { requireAuth }) })
      const { syncMcpServerEnabledWithWorkspace } = await import('../mcp-server/index.js')
      await syncMcpServerEnabledWithWorkspace(app.getPath('userData'))
    })
    const status = await statusSnapshot()
    if (enabled) {
      writeLog('info', 'mcp-server', `用户启用对外 MCP 服务（模式=${status.mode}，接入认证=${status.requireAuth ? '令牌' : '免认证'}）：${status.running ? '已运行' : status.error || '未运行'}`)
      return { success: status.running, ...status }
    }
    writeLog('info', 'mcp-server', '用户停用对外 MCP 服务，端口已释放')
    return { success: true, ...status }
  })

  ipcMain.handle(C().ipcChannels.MCP_SERVER_ROTATE_TOKEN, async (event) => {
    authorize(event)
    const { rotateServerToken } = await import('../mcp-server/index.js')
    await rotateServerToken(app.getPath('userData'))
    writeLog('info', 'mcp-server', '用户轮换对外 MCP 服务令牌')
    return { success: true, ...(await statusSnapshot()) }
  })
}