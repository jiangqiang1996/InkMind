// 工作空间绑定服务的统一收口（恢复出厂设置前调用）。
//
// 为什么必须收口：常驻 dsh 运行时与对外 MCP 服务都绑定
// 当前工作空间根（DSH_HOME、settings.yaml 意图、插件数据目录）。恢复出厂会清空这些配置，
// 但已启动的监听与内存态不会自行退出——会出现「配置已删、端口仍在服务」的假关闭，
// 对话也会继续使用已被清除的供应商与密钥，直到进程重启。
//
// 动态导入：这些模块属于后台能力，不进入启动热路径。
import { writeLog } from './logger.js'
import { describeError } from '../shared/error-text.js'
import { loadDshRuntime } from './agent/dsh-runtime-loader.js'

/** 收口全部绑定当前工作空间根的后台服务（尽力而为：单项失败留痕后继续）。 */
export async function releaseWorkspaceBoundServices(reason: string): Promise<void> {
  try {
    const runtime = await loadDshRuntime()
    await runtime.releaseDshRuntimeForWorkspaceChange()
  } catch (error) {
    writeLog('warn', 'main', `[${reason}] 常驻运行时释放失败（继续清盘）: ${describeError(error)}`)
  }
  const { stopModelGateway } = await import('./agent/model-gateway.js')
  await stopModelGateway().catch(error => {
    writeLog('warn', 'main', `[${reason}] 模型网关停止失败（继续清盘）: ${describeError(error)}`)
  })
  const { stopMcpServer } = await import('./mcp-server/index.js')
  await stopMcpServer().catch(error => {
    writeLog('warn', 'main', `[${reason}] 对外 MCP 服务停止失败（继续清盘）: ${describeError(error)}`)
  })
  // 外部 MCP 服务器的 stdio 子进程同样绑定旧配置：只停 HTTP 端口会留下孤儿进程
  const { disposeMcpSupervisor } = await import('./mcp/mcp-supervisor.js')
  await disposeMcpSupervisor().catch(error => {
    writeLog('warn', 'main', `[${reason}] 外部 MCP 子进程收口失败（继续清盘）: ${describeError(error)}`)
  })
}
