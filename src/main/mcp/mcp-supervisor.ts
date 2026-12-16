// MCP supervisor（official-direct 唯一模式）：把 .inkmind/settings.yaml 的 inkmind-mcp
// namespace 配置 fan-out 成「一台服务器 = 一个 @deepseek-ai/dsh-mcp-client 插件实例」。
// 官方插件负责连接/重连（指数退避+熔断）/工具世代原子交换/图片结果/稳定命名
// mcp__<server>__<tool>；本模块只做配置 diff 与 fiber 生命周期（挂载/重建/卸载），
// 以及订阅 settings 变更事件触发热重载（与旧 reloadFromDisk 语义一致）。
//
// 故障隔离：单服务器挂载失败只留痕不影响其余；failOnStartupError=false 使握手失败
// 不阻塞运行时引导（工具缺席、下次重载自动补齐）。
import type { Context, Fiber } from '@deepseek-ai/cordis'
import * as dshMcpClient from '@deepseek-ai/dsh-mcp-client'
import type { Config as DshMcpConfig } from '@deepseek-ai/dsh-mcp-client'
import { C } from '../../shared/app-config.js'
import { currentMcpServers, type McpServerConfig } from './mcp-config.js'
import { onSettingsUpdated, mcpNamespace } from '../settings/runtime-settings.js'
import { writeLog } from '../logger.js'
import { describeErrorDetail } from '../../shared/error-text.js'

interface MountedMcpFiber {
  fiber: Fiber
  fingerprint: string
  ctx: Context
  /** 卸载失败后保持 true；所有权条目继续留在 fibers，后续 sync 优先重试卸载。 */
  pendingUnmount: boolean
}

const fibers = new Map<string, MountedMcpFiber>()
let hostCtx: Context | null = null
let unsubscribe: (() => void) | null = null
/** 并发同步串行化链：仿 dsh-runtime reloadChain，避免两次重叠 sync 在 has/set 之间挂起致双挂载泄漏 */
let syncChain: Promise<void> = Promise.resolve()
/** 代际计数：attach/dispose 各开新一代，旧代 dispose 不得拆除新代订阅与 fiber（工作空间迁移窗口） */
let supervisorGeneration = 0


/** serverName 形态守卫（上限 = mcp.namespaceMaxLength，外部契约 dsh-mcp-client 要求 [A-Za-z0-9_-]{1,32}）：
 *  非法字符替换为下划线并截断；归一空结果回退 mcp.fallbackNamespace */
export function mcpServerNamespace(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, C().mcp.namespaceMaxLength) || C().mcp.fallbackNamespace
}

/** 单服务器 → 官方插件配置（stdio / streamable-http 两种传输；返回导入的 Config 类型，schema 漂移编译期可见） */
function toPluginConfig(serverName: string, config: McpServerConfig): DshMcpConfig {
  const tunables = C().mcp
  const reconnect = {
    enabled: true,
    initialDelayMs: tunables.reconnectInitialDelayMs,
    maxDelayMs: tunables.reconnectMaxDelayMs,
    maxAttempts: tunables.reconnectMaxAttempts,
  }
  const base = {
    serverName,
    toolCallTimeoutMs: tunables.callTimeoutMs,
    closeTimeoutMs: tunables.shutdownTimeoutMs,
    expandTemplates: true,
    toolLoading: 'eager' as const,
    catalogDescriptionMaxLength: 160,
    failOnStartupError: false,
    reconnect,
  }
  // McpServerEntry 的 url/command 类型上可选（normalizeEntry 已保证对应传输必填，此处按类型契约兜底）
  if (config.transport === 'streamable-http') {
    if (!config.url) throw new Error(`MCP 服务器 ${serverName} 缺少 url`)
    return { ...base, transport: 'streamable-http', url: config.url, headers: config.headers ?? {} }
  }
  if (!config.command) throw new Error(`MCP 服务器 ${serverName} 缺少 command`)
  return {
    ...base,
    transport: 'stdio',
    command: config.command,
    args: config.args ?? [],
    env: config.env ?? {},
    // 库 zod schema 的 cwd 缺省为 ''（继承主进程 cwd）：显式补齐以匹配 Config 必填契约，行为与此前省略等价
    cwd: config.cwd ?? '',
  }
}

/** 卸载单个 fiber。成功后才移除所有权；失败保留条目与重试状态，阻止同名替代实例立即挂载。 */
async function disposeMountedFiber(serverName: string, mounted: MountedMcpFiber, reason: string): Promise<boolean> {
  mounted.pendingUnmount = true
  try {
    await mounted.fiber.dispose()
    if (fibers.get(serverName) === mounted) fibers.delete(serverName)
    writeLog('info', 'mcp', `fiber_unmounted server=${serverName} reason=${reason}`)
    return true
  } catch (error) {
    writeLog('error', 'mcp', `fiber_unmount_failed server=${serverName} reason=${reason} detail=${describeErrorDetail(error)}`)
    console.warn(`[mcp] 服务器 ${serverName} 卸载失败（保留所有权并等待重试）:`, error)
    return false
  }
}

/** 读配置并按指纹 diff 挂载/重建/卸载官方插件实例（每服务器一个；实际同步体，见 syncMcpMounts 串行化）。 */
async function syncMcpMountsInner(expectedGeneration: number): Promise<void> {
  // 排队期间可能已有新代 attach；真正出队后先复核，再读取 fibers/hostCtx。
  if (expectedGeneration !== supervisorGeneration) {
    writeLog('warn', 'mcp', `sync_dequeued_stale_generation expected=${expectedGeneration} current=${supervisorGeneration}`)
    return
  }
  const ctx = hostCtx
  if (!ctx) return

  // 旧代条目作废：宿主 ctx 换代时旧 ctx 的 fiber 已随 dsh-runtime 无条件 ctx.fiber.dispose()
  // 被连带拆除，map 残留会让新代 sync 判「已挂载」跳过挂载。卸载失败时保留条目，由后续 sync 重试。
  for (const [serverName, mounted] of [...fibers]) {
    if (mounted.ctx === ctx && !mounted.pendingUnmount) continue
    await disposeMountedFiber(serverName, mounted, mounted.ctx === ctx ? 'retry-unmount' : 'context-changed')
    if (expectedGeneration !== supervisorGeneration) {
      writeLog('warn', 'mcp', `sync_abort_after_context_dispose expected=${expectedGeneration} current=${supervisorGeneration}`)
      return
    }
  }

  const servers = await currentMcpServers()
  if (expectedGeneration !== supervisorGeneration) {
    writeLog('warn', 'mcp', `sync_abort_after_config_read expected=${expectedGeneration} current=${supervisorGeneration}`)
    return
  }
  // 命名空间折叠：非法字符清洗后同名冲突时先配置者胜出并留痕（确定性：按配置键序首个生效）
  const wanted = new Map<string, { fingerprint: string; config: McpServerConfig }>()
  for (const [name, config] of Object.entries(servers)) {
    if (config.disabled) continue
    const namespace = mcpServerNamespace(name)
    if (wanted.has(namespace)) {
      writeLog('warn', 'mcp', `server_namespace_collision server=${name} namespace=${namespace}`)
      console.warn(`[mcp] 服务器名 ${name} 清洗后与已配置服务器冲突，跳过`)
    } else wanted.set(namespace, { fingerprint: JSON.stringify(config), config })
  }

  // 移除已删除/禁用/配置变化的服务器。只有卸载成功才删除所有权；失败条目继续占用命名空间，
  // 后续 sync 会因 pendingUnmount 重试，替代实例不会与孤儿 fiber 重复注册工具。
  for (const [serverName, mounted] of [...fibers]) {
    if (mounted.pendingUnmount) continue
    if (wanted.get(serverName)?.fingerprint === mounted.fingerprint) continue
    await disposeMountedFiber(serverName, mounted, 'config-changed')
    if (expectedGeneration !== supervisorGeneration) {
      writeLog('warn', 'mcp', `sync_abort_after_config_dispose expected=${expectedGeneration} current=${supervisorGeneration}`)
      return
    }
  }

  // 新增或补齐未挂载的服务器；单个失败不影响其余
  for (const [serverName, entry] of wanted) {
    if (expectedGeneration !== supervisorGeneration) return
    // pendingUnmount 条目仍占据 fibers.has，必须先卸载成功；失败时本轮明确跳过替代挂载。
    if (fibers.has(serverName)) continue
    try {
      const config = toPluginConfig(serverName, entry.config)
      const fiber = ctx.plugin(dshMcpClient, config)
      // cordis fiber apply 在 update tick 执行：热重载路径创建的 fiber 须显式 update 才完成工具注册
      await fiber.update(config)
      if (expectedGeneration !== supervisorGeneration) {
        // 迁移/重挂发生在握手期间：先登记旧代所有权再撤销，卸载失败仍由新代 sync 重试。
        const staleMounted: MountedMcpFiber = { fiber, fingerprint: entry.fingerprint, ctx, pendingUnmount: false }
        fibers.set(serverName, staleMounted)
        await disposeMountedFiber(serverName, staleMounted, 'stale-generation')
        return
      }
      fibers.set(serverName, { fiber, fingerprint: entry.fingerprint, ctx, pendingUnmount: false })
    } catch (err) {
      writeLog('error', 'mcp', `fiber_mount_failed server=${serverName} detail=${describeErrorDetail(err)}`)
      console.error(`[mcp] 服务器 ${serverName} 挂载失败（其余服务器不受影响）:`, err)
    }
  }
  // 装配时序留痕：fiber 状态用于排障
  console.log(`[mcp] fiber 状态: ${[...fibers.values()].map(m => String(m.fiber.state)).join(',') || '（空）'}`)
  if (fibers.size > 0) {
    console.log(`[mcp] official-direct 已挂载服务器: ${[...fibers.keys()].join(', ')}`)
  }
}

/** 同步入口：串到模块级 promise 链上，重叠调用（启动 + settings 事件 + 手工保存）绝不交错。 */
export function syncMcpMounts(): Promise<void> {
  const expectedGeneration = supervisorGeneration
  // 同一函数引用挂在兑现/拒绝两槽：上代 sync 无论成败都不阻断本轮排队（syncChain 自身已被 catch 归一）
  const runInner = (): Promise<void> => syncMcpMountsInner(expectedGeneration)
  const next = syncChain.then(runInner, runInner)
  syncChain = next.catch(() => undefined)
  return next
}

/** dsh-runtime 引导成功后 attach：登记宿主 ctx + 订阅 settings 热重载 + 首次挂载（返回首次挂载 promise 供引导等待）。
 *  防重入：重复 attach 先退订旧订阅再登记，避免覆盖 unsubscribe 泄漏旧订阅 */
export function attachMcpSupervisor(ctx: Context): Promise<void> {
  try {
    unsubscribe?.()
  } catch (error) {
    writeLog('warn', 'mcp', `attach_unsubscribe_failed detail=${describeErrorDetail(error)}`)
  }
  unsubscribe = null
  supervisorGeneration++
  hostCtx = ctx
  unsubscribe = onSettingsUpdated((ns) => {
    // 只有用户 MCP 配置段驱动重挂；内置工具（降得快/朱雀）走 src/main/tools/builtin-tools 自己的订阅
    if (ns !== mcpNamespace()) return
    void syncMcpMounts().catch((err: unknown) => writeLog('error', 'mcp', `config_hot_reload_failed detail=${describeErrorDetail(err)}`))
  })
  return syncMcpMounts().catch((err: unknown) => {
    writeLog('error', 'mcp', `initial_mount_failed detail=${describeErrorDetail(err)}`)
  })
}

/** 当前代际号（attach 同步递增）：引导方捕获后随 dispose 回传，识别「dispose 调用方自身已过期」。 */
export function mcpSupervisorGeneration(): number {
  return supervisorGeneration
}

/** 卸载全部挂载并解除 settings 订阅（运行时 dispose 路径）。
 *  expectedGeneration 给定且与调用时当前代不符 = 调用方自身已过期。
 *  串行任务真正出队后再次校验，且该校验必须先于读取 fibers/hostCtx 或修改任何共享态。
 *  卸载失败保留所有权和 pendingUnmount，后续 sync/dispose 可重试，避免孤儿 fiber 与重复工具。 */
export function disposeMcpSupervisor(expectedGeneration?: number): Promise<void> {
  if (expectedGeneration !== undefined && expectedGeneration !== supervisorGeneration) {
    writeLog('warn', 'mcp', `dispose_stale_caller expected=${expectedGeneration} current=${supervisorGeneration}`)
    return Promise.resolve()
  }
  const targetGeneration = supervisorGeneration
  const disposeInner = async (): Promise<void> => {
    // 关键竞态守卫：排队期间可发生新代 attach。必须先复核，再读取 mounted/fibers/hostCtx。
    if (targetGeneration !== supervisorGeneration) {
      writeLog('warn', 'mcp', `dispose_dequeued_stale_generation expected=${targetGeneration} current=${supervisorGeneration}`)
      return
    }
    const mounted = [...fibers.entries()]
    await Promise.all(mounted.map(([serverName, item]) => disposeMountedFiber(serverName, item, 'supervisor-dispose')))
    if (targetGeneration !== supervisorGeneration) {
      writeLog('warn', 'mcp', `dispose_abort_after_unmount expected=${targetGeneration} current=${supervisorGeneration}`)
      return
    }
    unsubscribe?.()
    unsubscribe = null
    hostCtx = null
  }
  const next = syncChain.then(disposeInner, disposeInner)
  syncChain = next.catch(() => undefined)
  return next
}

/** 当前已挂载服务器数（测试/诊断用）。 */
export function mountedServerCount(): number {
  return fibers.size
}
