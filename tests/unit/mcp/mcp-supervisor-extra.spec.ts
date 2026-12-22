/**
 * mcp-supervisor 单测（配置 diff 与 fiber 生命周期，mock 宿主 ctx 与官方插件）：
 * - 传输归一（stdio / streamable-http、缺 url/command 的类型契约兜底）；
 * - 命名冲突折叠、disabled 条目不挂载、指纹变化触发卸载重建；
 * - 旧代作废（宿主 ctx 换代）、卸载失败/挂载失败留痕、单服务器失败不影响其余；
 * - settings 热重载订阅（namespace 过滤、失败留痕）与代际守卫（过期 dispose、dispose 期间新代 attach）。
 * - 卸载失败即「保留所有权 + 标记 pendingUnmount」：条目继续占用命名空间阻止替代挂载，
 *   后续 sync 优先重试卸载（世代校验修复后的所有权契约）。
 *
 * 真实 @deepseek-ai/dsh-mcp-client 的连接语义由官方插件负责（不在本模块职责内）：
 * 本套件以假 ctx 捕获 plugin(fiber) 生命周期，断言 supervisor 交付给插件的配置与卸载时机。
 * 诊断性留痕走 writeLog（文件日志），逐用例经 logger 桩断言；console.* 断言只覆盖仍保留的控制台提示。
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'

const h = vi.hoisted(() => ({
  currentServers: vi.fn(),
  onSettingsUpdated: vi.fn(),
  namespace: 'test-mcp-ns',
  builtinNamespace: 'test-builtin-tool-ns',
  writeLog: vi.fn(),
}))

vi.mock('../../../src/main/mcp/mcp-config.js', () => ({ currentMcpServers: h.currentServers }))
vi.mock('../../../src/main/settings/runtime-settings.js', () => ({
  onSettingsUpdated: h.onSettingsUpdated,
  mcpNamespace: () => h.namespace,
  builtinToolsNamespace: () => h.builtinNamespace,
}))
vi.mock('../../../src/main/logger.js', () => ({ writeLog: h.writeLog }))
vi.mock('@deepseek-ai/dsh-mcp-client', () => ({ default: {} }))

import {
  attachMcpSupervisor,
  disposeMcpSupervisor,
  mcpSupervisorGeneration,
  mountedServerCount,
  syncMcpMounts,
} from '../../../src/main/mcp/mcp-supervisor.js'
import { mcpServerNamespace } from '../../../src/shared/tool-catalog.js'
import { C } from '../../../src/shared/app-config.js'
import type { McpServerConfig } from '../../../src/main/mcp/mcp-config.js'

interface FakeFiber {
  update: Mock
  dispose: Mock
  state: string
}

/** 本文件创建过的全部假 fiber：卸载失败后 supervisor 保留所有权（模块级 fibers 不随用例清空），
 *  用例间必须先把 dispose 复位为可 resolve 形态，否则残留条目会占住命名空间、阻止后续用例挂载 */
const allFibers: FakeFiber[] = []

/** 假宿主 ctx：捕获 plugin 挂载的 fiber（supervisor 只消费 plugin 与 fiber.update/dispose） */
function makeCtx(): { ctx: Context; plugin: Mock; fibers: FakeFiber[] } {
  const fibers: FakeFiber[] = []
  const plugin = vi.fn(() => {
    const fiber: FakeFiber = { update: vi.fn(async () => undefined), dispose: vi.fn(async () => undefined), state: 'active' }
    fibers.push(fiber)
    allFibers.push(fiber)
    return fiber
  })
  return { ctx: { plugin } as unknown as Context, plugin, fibers }
}

/** 交付给官方插件的配置（第 index 次挂载） */
function pluginConfig(index: number): Record<string, unknown> {
  return pluginCalls()[index]?.[1] as Record<string, unknown>
}

let pluginCallsRef: Mock | null = null
function pluginCalls(): Array<[unknown, unknown]> {
  if (!pluginCallsRef) throw new Error('ctx 尚未创建')
  return pluginCallsRef.mock.calls as Array<[unknown, unknown]>
}

/** 挂载一个假 ctx（登记 plugin 调用） */
function mountCtx(): { ctx: Context; plugin: Mock; fibers: FakeFiber[] } {
  const made = makeCtx()
  pluginCallsRef = made.plugin
  return made
}

/** 已登记的热重载监听者（onSettingsUpdated 注册顺序） */
const listeners: Array<(ns: string) => void> = []
const unsubscribed: Array<(ns: string) => void> = []

function fireSettingsUpdated(namespace: string): void {
  for (const listener of [...listeners]) listener(namespace)
}

function stdioConfig(command = 'node'): McpServerConfig {
  return { transport: 'stdio', command }
}

let warnSpy: Mock
let errorSpy: Mock
let logSpy: Mock

beforeEach(() => {
  vi.restoreAllMocks()
  listeners.length = 0
  unsubscribed.length = 0
  h.currentServers.mockReset()
  h.currentServers.mockResolvedValue({})
  h.onSettingsUpdated.mockReset()
  h.onSettingsUpdated.mockImplementation((listener: (ns: string) => void) => {
    listeners.push(listener)
    return () => { unsubscribed.push(listener) }
  })
  h.writeLog.mockReset()
  gatedIn = false
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {}) as unknown as Mock
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {}) as unknown as Mock
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {}) as unknown as Mock
})

afterEach(async () => {
  // 卸载失败时 supervisor 保留所有权（模块级 fibers 不随用例清空）：先复位本文件全部假 fiber 的
  // dispose，再走正常 dispose，避免残留 pendingUnmount 条目占住命名空间、污染后续用例挂载
  for (const fiber of allFibers.splice(0)) fiber.dispose.mockReset()
  await disposeMcpSupervisor()
  vi.restoreAllMocks()
})

function warnTexts(): string[] {
  return warnSpy.mock.calls.map(call => String(call[0]))
}

/** writeLog（文件日志）条目文本：诊断性留痕改走 writeLog 后与控制台提示分流断言 */
function logTexts(): string[] {
  return h.writeLog.mock.calls.map(call => `${String(call[0])} ${String(call[2])}`)
}

describe('mcpServerNamespace 命名守卫', () => {
  it('非法字符替换为下划线、截断 32、空名回退出厂兜底名', () => {
    expect(mcpServerNamespace('my.server v2')).toBe('my_server_v2')
    expect(mcpServerNamespace('a'.repeat(40))).toHaveLength(32)
    expect(mcpServerNamespace('中文服务器')).toBe('_____')
    expect(mcpServerNamespace('')).toBe(C().mcp.fallbackNamespace)
  })
})

/** currentMcpServers 受控门：第一次调用挂起（ctlGated() 变为 true），后续立即放行 */
let gatedIn = false
function ctlGated(): boolean {
  return gatedIn
}
function gateFirstServers(gatePromise: Promise<void>, served: () => Record<string, McpServerConfig> = () => ({})): void {
  let first = true
  gatedIn = false
  h.currentServers.mockImplementation(async () => {
    if (first) {
      first = false
      gatedIn = true
      await gatePromise
    }
    return served()
  })
}

describe('配置 diff 与挂载', () => {
  it('未 attach 时 sync 为 no-op（不读配置不挂载）', async () => {
    const { plugin } = mountCtx()
    h.currentServers.mockResolvedValue({ s1: stdioConfig() })

    await syncMcpMounts()

    expect(h.currentServers).not.toHaveBeenCalled()
    expect(plugin).not.toHaveBeenCalled()
    expect(mountedServerCount()).toBe(0)
  })

  it('stdio 条目归一为官方插件配置（缺省 args/env/cwd 补齐）并留痕挂载清单', async () => {
    const { ctx, plugin } = mountCtx()
    h.currentServers.mockResolvedValue({ s1: { transport: 'stdio', command: 'node', args: ['a.js'] } })

    await attachMcpSupervisor(ctx)

    expect(plugin).toHaveBeenCalledTimes(1)
    expect(pluginConfig(0)).toEqual({
      serverName: 's1',
      transport: 'stdio',
      command: 'node',
      args: ['a.js'],
      env: {},
      cwd: '',
      toolCallTimeoutMs: C().mcp.callTimeoutMs,
      failOnStartupError: false,
      closeTimeoutMs: C().mcp.shutdownTimeoutMs,
      expandTemplates: true,
      toolLoading: 'eager',
      catalogDescriptionMaxLength: 160,
      reconnect: {
        enabled: true,
        initialDelayMs: C().mcp.reconnectInitialDelayMs,
        maxDelayMs: C().mcp.reconnectMaxDelayMs,
        maxAttempts: C().mcp.reconnectMaxAttempts,
      },
    })
    expect(mountedServerCount()).toBe(1)
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('official-direct 已挂载服务器: s1'))
  })

  it('streamable-http 条目携带 url 与 headers（缺省空对象）', async () => {
    const { ctx } = mountCtx()
    h.currentServers.mockResolvedValue({
      web: { transport: 'streamable-http', url: 'https://api.example.com/mcp' },
      remote: { transport: 'streamable-http', url: 'https://r.example.com/mcp', headers: { Authorization: 'Bearer t' } },
    })

    await attachMcpSupervisor(ctx)

    expect(pluginConfig(0)).toMatchObject({ transport: 'streamable-http', url: 'https://api.example.com/mcp', headers: {} })
    expect(pluginConfig(1)).toMatchObject({ headers: { Authorization: 'Bearer t' } })
    expect(mountedServerCount()).toBe(2)
  })

  it('disabled 条目不挂载（diff 只认启用服务器）', async () => {
    const { ctx, plugin } = mountCtx()
    h.currentServers.mockResolvedValue({ s1: { ...stdioConfig(), disabled: true } })

    await attachMcpSupervisor(ctx)

    expect(plugin).not.toHaveBeenCalled()
    expect(mountedServerCount()).toBe(0)
  })

  it('缺 url / 缺 command 的类型契约兜底：该服务器挂载失败留痕，其余照常', async () => {
    const { ctx, plugin } = mountCtx()
    h.currentServers.mockResolvedValue({
      noUrl: { transport: 'streamable-http' } as McpServerConfig,
      noCommand: { transport: 'stdio' } as McpServerConfig,
      ok: stdioConfig('node'),
    })

    await attachMcpSupervisor(ctx)

    const failures = errorSpy.mock.calls.map(call => `${String(call[0])}${String((call[1] as Error | undefined)?.message ?? '')}`)
    expect(failures.some(text => text.includes('服务器 noUrl 挂载失败') && text.includes('缺少 url'))).toBe(true)
    expect(failures.some(text => text.includes('服务器 noCommand 挂载失败') && text.includes('缺少 command'))).toBe(true)
    expect(plugin).toHaveBeenCalledTimes(1)
    expect(mountedServerCount()).toBe(1)
  })

  it('清洗后同名的服务器只挂载先配置者并留痕', async () => {
    const { ctx, plugin } = mountCtx()
    h.currentServers.mockResolvedValue({ 'a b': stdioConfig('first'), a_b: stdioConfig('second') })

    await attachMcpSupervisor(ctx)

    expect(plugin).toHaveBeenCalledTimes(1)
    expect(pluginConfig(0)).toMatchObject({ serverName: 'a_b', command: 'first' })
    expect(warnTexts().some(text => text.includes('服务器名 a_b 清洗后与已配置服务器冲突，跳过'))).toBe(true)
  })

  it('配置指纹变化触发卸载重建（新配置生效）', async () => {
    const { ctx, plugin, fibers } = mountCtx()
    h.currentServers.mockResolvedValue({ s1: stdioConfig('node') })
    await attachMcpSupervisor(ctx)

    h.currentServers.mockResolvedValue({ s1: stdioConfig('node-v2') })
    await syncMcpMounts()

    expect(fibers[0]!.dispose).toHaveBeenCalledTimes(1)
    expect(plugin).toHaveBeenCalledTimes(2)
    expect(pluginConfig(1)).toMatchObject({ command: 'node-v2' })
    expect(mountedServerCount()).toBe(1)
  })

  it('配置删除触发卸载；卸载失败保留所有权并标记重试，后续 sync 优先重试', async () => {
    const { ctx, fibers } = mountCtx()
    h.currentServers.mockResolvedValue({ s1: stdioConfig() })
    await attachMcpSupervisor(ctx)
    fibers[0]!.dispose.mockRejectedValue(new Error('子进程拒绝退出'))

    h.currentServers.mockResolvedValue({})
    await syncMcpMounts()

    // 卸载失败不丢弃所有权：条目继续占住命名空间（阻断同名替代挂载，防孤儿 fiber 重复注册工具）
    expect(warnTexts().some(text => text.includes('服务器 s1 卸载失败（保留所有权并等待重试）'))).toBe(true)
    expect(logTexts().some(text => text.includes('fiber_unmount_failed') && text.includes('server=s1') && text.includes('reason=config-changed'))).toBe(true)
    expect(mountedServerCount()).toBe(1)

    // 卸载恢复后重试成功：pendingUnmount 条目被清出挂载表
    fibers[0]!.dispose.mockResolvedValue(undefined)
    await syncMcpMounts()
    expect(mountedServerCount()).toBe(0)
    expect(logTexts().some(text => text.includes('fiber_unmounted') && text.includes('reason=retry-unmount'))).toBe(true)
  })

  it('宿主 ctx 换代：旧代 fiber 卸载失败时保留所有权并阻止替代挂载', async () => {
    const first = mountCtx()
    h.currentServers.mockResolvedValue({ s1: stdioConfig() })
    await attachMcpSupervisor(first.ctx)
    first.fibers[0]!.dispose.mockRejectedValue(new Error('旧代 fiber 已随运行时拆除'))

    const second = mountCtx()
    await attachMcpSupervisor(second.ctx)

    // 旧代所有权未释放 → 新代不得挂载同名实例（否则孤儿 fiber 与新实例重复注册 mcp__ 工具）
    expect(warnTexts().some(text => text.includes('服务器 s1 卸载失败（保留所有权并等待重试）'))).toBe(true)
    expect(logTexts().some(text => text.includes('fiber_unmount_failed') && text.includes('reason=context-changed'))).toBe(true)
    expect(second.plugin).not.toHaveBeenCalled()
    expect(mountedServerCount()).toBe(1)

    // 旧代卸载恢复后重试成功，新代补挂同名实例
    first.fibers[0]!.dispose.mockResolvedValue(undefined)
    await syncMcpMounts()
    expect(second.plugin).toHaveBeenCalledTimes(1)
    expect(mountedServerCount()).toBe(1)
  })

  it('settings 事件热重载：仅 mcp 与内置服务两个 namespace 触发，失败留痕不抛出', async () => {
    const { ctx, plugin } = mountCtx()
    await attachMcpSupervisor(ctx)
    expect(listeners).toHaveLength(1)

    h.currentServers.mockResolvedValue({ s1: stdioConfig() })
    fireSettingsUpdated('other-ns')
    await Promise.resolve()
    expect(plugin).not.toHaveBeenCalled()

    // 内置工具段（inkmind-builtin-tools）不再驱动 MCP 重挂：它与 MCP 是两条互不重叠的通道
    // （内置工具走 src/main/tools/builtin-tools 自己的订阅）
    fireSettingsUpdated(h.builtinNamespace)
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(mountedServerCount()).toBe(0)

    fireSettingsUpdated(h.namespace)
    await vi.waitFor(() => expect(mountedServerCount()).toBe(1))

    h.currentServers.mockRejectedValue(new Error('配置读取失败'))
    fireSettingsUpdated(h.namespace)
    await vi.waitFor(() => expect(logTexts().some(text => text.includes('config_hot_reload_failed') && text.includes('配置读取失败'))).toBe(true))
  })

  it('attach 首次挂载失败留痕（引导不因 MCP 缺席中断）', async () => {
    const { ctx } = mountCtx()
    h.currentServers.mockRejectedValue(new Error('配置读取失败'))

    await expect(attachMcpSupervisor(ctx)).resolves.toBeUndefined()

    expect(logTexts().some(text => text.includes('initial_mount_failed') && text.includes('配置读取失败'))).toBe(true)
  })

  it('重复 attach 先退订旧订阅（防泄漏）并推进代际', async () => {
    const first = mountCtx()
    await attachMcpSupervisor(first.ctx)
    const generation = mcpSupervisorGeneration()

    const second = mountCtx()
    await attachMcpSupervisor(second.ctx)

    expect(unsubscribed).toEqual([listeners[0]])
    expect(mcpSupervisorGeneration()).toBeGreaterThan(generation)
  })

  it('退订旧订阅抛错：留痕后继续挂载新代（不得因退订故障中断 attach）', async () => {
    const first = mountCtx()
    // 首次 attach 登记的退订函数抛错（settings 桥在 dispose 窗口被拆除的形态）
    h.onSettingsUpdated.mockImplementationOnce((listener: (ns: string) => void) => {
      listeners.push(listener)
      return () => { throw new Error('退订通道已关闭') }
    })
    await attachMcpSupervisor(first.ctx)
    const before = logTexts().length

    const second = mountCtx()
    await attachMcpSupervisor(second.ctx)

    const logged = logTexts().slice(before)
    expect(logged.some(text => text.includes('attach_unsubscribe_failed') && text.includes('退订通道已关闭'))).toBe(true)
    // 新代订阅已登记且宿主 ctx 已切换：配置变更仍能驱动挂载
    expect(listeners).toHaveLength(2)
    h.currentServers.mockResolvedValue({ s1: stdioConfig() })
    fireSettingsUpdated(h.namespace)
    await vi.waitFor(() => expect(second.plugin).toHaveBeenCalledTimes(1))
  })
})

/** 假宿主 ctx：每次挂载的 fiber.update 挂在可控门上（驱动「握手期间换代」） */
function gatingCtx(): {
  ctx: Context
  plugin: Mock
  fibers: FakeFiber[]
  openAll: () => void
} {
  const fibers: FakeFiber[] = []
  const gates: Array<() => void> = []
  const plugin = vi.fn(() => {
    const { promise, resolve } = Promise.withResolvers<void>()
    const fiber: FakeFiber = { update: vi.fn(() => promise), dispose: vi.fn(async () => undefined), state: 'active' }
    gates.push(resolve)
    fibers.push(fiber)
    allFibers.push(fiber)
    return fiber
  })
  pluginCallsRef = plugin
  return {
    ctx: { plugin } as unknown as Context,
    plugin,
    fibers,
    openAll: () => { for (const open of gates.splice(0)) open() },
  }
}

describe('sync 代际守卫', () => {
  it('排队期间换代：旧代 sync 出队即中止，不读配置也不碰新代挂载表', async () => {
    const first = mountCtx()
    await attachMcpSupervisor(first.ctx)

    // 本次 sync 在链上排队（尚未出队）；期间换代 attach 推进代号
    const stale = syncMcpMounts()
    h.currentServers.mockClear()
    const second = mountCtx()
    const attaching = attachMcpSupervisor(second.ctx)
    await stale
    await attaching

    expect(logTexts().some(text => text.includes('sync_dequeued_stale_generation'))).toBe(true)
    // 旧代那轮 sync 未参与配置读取，挂载全部归属新代
    expect(first.plugin).not.toHaveBeenCalled()
    expect(mountedServerCount()).toBe(0)
  })

  it('读配置期间换代：中止本轮 sync 并留痕，挂载由新代接管', async () => {
    const first = mountCtx()
    h.currentServers.mockResolvedValue({})
    await attachMcpSupervisor(first.ctx)

    // 本轮 sync 出队后停在读配置上；期间换代 attach 推进代号
    const gate = Promise.withResolvers<void>()
    gateFirstServers(gate.promise, () => ({ s1: stdioConfig() }))
    const syncing = syncMcpMounts()
    await vi.waitFor(() => expect(ctlGated()).toBe(true))
    const second = mountCtx()
    const attaching = attachMcpSupervisor(second.ctx)
    gate.resolve()
    await Promise.all([syncing, attaching])

    expect(logTexts().some(text => text.includes('sync_abort_after_config_read'))).toBe(true)
    // 被中止的那轮不参与挂载：挂载表只含新代按当前配置挂的实例
    expect(first.plugin).not.toHaveBeenCalled()
    expect(second.plugin).toHaveBeenCalledTimes(1)
    expect(mountedServerCount()).toBe(1)
  })

  it('挂载失败且期间换代：挂载循环在下一条目处中止，不再挂载其余服务器', async () => {
    const first = mountCtx()
    h.currentServers.mockResolvedValue({})
    await attachMcpSupervisor(first.ctx)
    const second = mountCtx()
    await attachMcpSupervisor(second.ctx)

    // s1 握手期间换代 attach（同步推进代号），随后握手失败
    // → 挂载循环进入 s2 时代号已失配即中止，s2 不由本轮挂载
    let successor: { ctx: Context; plugin: Mock } | null = null
    h.currentServers.mockResolvedValue({ s1: stdioConfig(), s2: stdioConfig('other') })
    second.plugin.mockImplementationOnce(() => {
      const fiber: FakeFiber = {
        update: vi.fn(async () => {
          successor = mountCtx()
          void attachMcpSupervisor(successor.ctx)
          throw new Error('握手失败')
        }),
        dispose: vi.fn(async () => undefined),
        state: 'active',
      }
      second.fibers.push(fiber)
      allFibers.push(fiber)
      return fiber
    })

    await syncMcpMounts()
    await vi.waitFor(() => expect(mountedServerCount()).toBe(2))

    // s1 挂载失败已留痕；本轮循环在 s2 处因代号失配中止（s2 未由 second 代挂载）
    expect(logTexts().some(text => text.includes('fiber_mount_failed') && text.includes('server=s1'))).toBe(true)
    expect(second.plugin).toHaveBeenCalledTimes(1)
    // 新代按当前配置补齐两台：挂载表最终只有新代实例
    expect(successor!.plugin).toHaveBeenCalledTimes(2)
    expect(mountedServerCount()).toBe(2)
  })

  it('宿主 ctx 换代卸载期间换代：中止本轮 sync 并留痕', async () => {
    const first = mountCtx()
    h.currentServers.mockResolvedValue({ s1: stdioConfig() })
    await attachMcpSupervisor(first.ctx)

    const disposeGate = Promise.withResolvers<void>()
    first.fibers[0]!.dispose.mockImplementation(() => disposeGate.promise)
    const second = mountCtx()
    const attaching = attachMcpSupervisor(second.ctx)
    await vi.waitFor(() => expect(first.fibers[0]!.dispose).toHaveBeenCalled())
    const third = mountCtx()
    const reattaching = attachMcpSupervisor(third.ctx)
    disposeGate.resolve()
    await Promise.all([attaching, reattaching])

    expect(logTexts().some(text => text.includes('sync_abort_after_context_dispose'))).toBe(true)
    // 旧代 ctx 未在本轮补挂，最终挂载表只含最新一代的实例
    expect(first.plugin).toHaveBeenCalledTimes(1)
    expect(third.plugin).toHaveBeenCalledTimes(1)
    expect(mountedServerCount()).toBe(1)
  })

  it('配置变更卸载期间换代：中止本轮 sync 并留痕（替代挂载交给新代）', async () => {
    const first = mountCtx()
    h.currentServers.mockResolvedValue({ s1: stdioConfig() })
    await attachMcpSupervisor(first.ctx)

    const disposeGate = Promise.withResolvers<void>()
    first.fibers[0]!.dispose.mockImplementation(() => disposeGate.promise)
    h.currentServers.mockResolvedValue({ s1: stdioConfig('node-v2') })
    const syncing = syncMcpMounts()
    await vi.waitFor(() => expect(first.fibers[0]!.dispose).toHaveBeenCalled())

    const second = mountCtx()
    const attaching = attachMcpSupervisor(second.ctx)
    disposeGate.resolve()
    await Promise.all([syncing, attaching])

    expect(logTexts().some(text => text.includes('sync_abort_after_config_dispose'))).toBe(true)
    // 旧代那轮未补挂 v2 配置（该轮已中止），挂载由新代按当前配置接管
    expect(first.plugin).toHaveBeenCalledTimes(1)
    expect(mountedServerCount()).toBe(1)
  })

  it('挂载握手期间换代：登记旧代所有权后立即撤销，替代实例由新代补挂', async () => {
    const base = mountCtx()
    h.currentServers.mockResolvedValue({})
    await attachMcpSupervisor(base.ctx)

    // 新代挂载 s1 时 fiber.update 挂起，期间再换代 attach
    h.currentServers.mockResolvedValue({ s1: stdioConfig() })
    const second = gatingCtx()
    const attaching = attachMcpSupervisor(second.ctx)
    await vi.waitFor(() => expect(second.plugin).toHaveBeenCalledTimes(1))

    const third = mountCtx()
    const reattaching = attachMcpSupervisor(third.ctx)
    second.openAll()
    await Promise.all([attaching, reattaching])

    // 握手窗口的 fiber 不得留在挂载表里冒充新代所有权（登记后立即撤销）
    expect(logTexts().some(text => text.includes('reason=stale-generation'))).toBe(true)
    await vi.waitFor(() => expect(mountedServerCount()).toBe(1))
    expect(third.plugin).toHaveBeenCalledTimes(1)
  })
})

describe('dispose 失败与串行链恢复', () => {
  it('退订回调抛错：dispose 上抛但串行链已归一，后续 sync 仍可正常挂载', async () => {
    // 退订函数抛错（settings 桥在 dispose 窗口内被拆除的形态）：
    // dispose 的 promise 向调用方上抛，串行链不得被毒化——后续 sync 仍能挂载
    h.onSettingsUpdated.mockImplementation((listener: (ns: string) => void) => {
      listeners.push(listener)
      return () => { throw new Error('退订通道已关闭') }
    })
    const { ctx } = mountCtx()
    h.currentServers.mockResolvedValue({ s1: stdioConfig() })
    await attachMcpSupervisor(ctx)

    await expect(disposeMcpSupervisor()).rejects.toThrow('退订通道已关闭')

    // 链已归一：补一次新 attach 后热重载可正常挂载
    h.onSettingsUpdated.mockImplementation((listener: (ns: string) => void) => {
      listeners.push(listener)
      return () => { unsubscribed.push(listener) }
    })
    const second = mountCtx()
    await attachMcpSupervisor(second.ctx)
    h.currentServers.mockResolvedValue({ s1: stdioConfig(), s2: stdioConfig() })
    fireSettingsUpdated(h.namespace)
    await vi.waitFor(() => expect(second.plugin).toHaveBeenCalledTimes(2))
  })
})

describe('dispose 出队代际守卫', () => {
  it('排队期间换代：dispose 出队即中止，旧代不拆新代订阅与挂载', async () => {
    const gate = Promise.withResolvers<void>()
    gateFirstServers(gate.promise)
    const first = mountCtx()

    // 首次 sync 挂在读配置上 → 排队 dispose → 期间换代 attach
    const firstSync = attachMcpSupervisor(first.ctx)
    const disposing = disposeMcpSupervisor()
    const second = mountCtx()
    const attaching = attachMcpSupervisor(second.ctx)
    gate.resolve()
    await Promise.all([firstSync, disposing, attaching])

    expect(logTexts().some(text => text.includes('dispose_dequeued_stale_generation'))).toBe(true)
    // 新代订阅未被旧代 dispose 拆除：热重载仍生效
    h.currentServers.mockResolvedValue({ s1: stdioConfig() })
    fireSettingsUpdated(h.namespace)
    await vi.waitFor(() => expect(second.plugin).toHaveBeenCalledTimes(1))
  })
})

describe('dispose 代际守卫', () => {
  it('代际过期（旧代 dispose 晚到）不碰共享态与已挂载集合', async () => {
    const { ctx } = mountCtx()
    h.currentServers.mockResolvedValue({ s1: stdioConfig() })
    await attachMcpSupervisor(ctx)
    const stale = mcpSupervisorGeneration() - 1

    await expect(disposeMcpSupervisor(stale)).resolves.toBeUndefined()

    expect(logTexts().some(text => text.includes('dispose_stale_caller') && text.includes(`expected=${stale}`))).toBe(true)
    expect(mountedServerCount()).toBe(1)
  })

  it('正常 dispose：卸载全部 fiber、退订监听者并清空宿主 ctx', async () => {
    const { ctx, fibers } = mountCtx()
    h.currentServers.mockResolvedValue({ s1: stdioConfig(), s2: stdioConfig() })
    await attachMcpSupervisor(ctx)
    expect(fibers).toHaveLength(2)

    await disposeMcpSupervisor()

    expect(fibers.every(fiber => fiber.dispose.mock.calls.length === 1)).toBe(true)
    expect(unsubscribed).toHaveLength(1)
    expect(mountedServerCount()).toBe(0)
    // 宿主 ctx 已清空：后续 sync 为 no-op
    h.currentServers.mockClear()
    await syncMcpMounts()
    expect(h.currentServers).not.toHaveBeenCalled()
  })

  it('单个 fiber 卸载失败留痕且保留其所有权，不影响其余卸载', async () => {
    const { ctx, fibers } = mountCtx()
    h.currentServers.mockResolvedValue({ s1: stdioConfig(), s2: stdioConfig() })
    await attachMcpSupervisor(ctx)
    fibers[0]!.dispose.mockRejectedValue(new Error('子进程拒绝退出'))

    await disposeMcpSupervisor()

    // 卸载失败项保留所有权（占用命名空间等待重试），其余 fiber 正常卸载
    expect(warnTexts().some(text => text.includes('服务器 s1 卸载失败（保留所有权并等待重试）'))).toBe(true)
    expect(fibers[1]!.dispose.mock.calls).toHaveLength(1)
    expect(mountedServerCount()).toBe(1)
  })

  it('dispose 期间新代 attach：保留新代订阅与宿主 ctx，新代挂载存活', async () => {
    const first = mountCtx()
    h.currentServers.mockResolvedValue({ s1: stdioConfig() })
    await attachMcpSupervisor(first.ctx)
    const { promise: gate, resolve: openGate } = Promise.withResolvers<void>()
    first.fibers[0]!.dispose.mockImplementation(() => gate)

    const disposing = disposeMcpSupervisor()
    // 等 disposeInner 真正启动（开始卸载 fiber）后再开新代，模拟「dispose 期间 attach」
    await vi.waitFor(() => expect(first.fibers[0]!.dispose).toHaveBeenCalled())
    const second = mountCtx()
    const attaching = attachMcpSupervisor(second.ctx)
    openGate()
    await disposing
    await attaching

    // 排队期间检测到新代 → 旧代 dispose 提前中止，不得拆除新代订阅与宿主 ctx
    expect(logTexts().some(text => text.includes('dispose_abort_after_unmount'))).toBe(true)
    await vi.waitFor(() => expect(mountedServerCount()).toBe(1))
    // 新代订阅未被旧代 dispose 拆除：再触发热重载仍生效
    h.currentServers.mockResolvedValue({ s1: stdioConfig(), s2: stdioConfig() })
    fireSettingsUpdated(h.namespace)
    await vi.waitFor(() => expect(mountedServerCount()).toBe(2))
  })

  it('fiber.dispose 同步抛出时 dispose 仍 resolve（所有权保留待重试），后续同步可继续', async () => {
    const { ctx, fibers } = mountCtx()
    h.currentServers.mockResolvedValue({ s1: stdioConfig() })
    await attachMcpSupervisor(ctx)
    fibers[0]!.dispose.mockImplementation(() => { throw new Error('fiber 状态损坏') })

    // 卸载失败被就地吞掉并留痕：dispose 不向上抛，调用方（运行时销毁链）不被中断
    await expect(disposeMcpSupervisor()).resolves.toBeUndefined()
    expect(warnTexts().some(text => text.includes('服务器 s1 卸载失败（保留所有权并等待重试）'))).toBe(true)
    expect(mountedServerCount()).toBe(1)
    // 宿主 ctx 与订阅照常清空：后续裸 sync 为 no-op，不会重挂已卸载的服务器
    h.currentServers.mockClear()
    await syncMcpMounts()
    expect(h.currentServers).not.toHaveBeenCalled()
    expect(mountedServerCount()).toBe(1)

    // 重试成功后所有权释放，新一代 ctx 重新挂载同名实例（新 ctx 换代 + 重试卸载同一动作）
    fibers[0]!.dispose.mockResolvedValue(undefined)
    const second = mountCtx()
    await attachMcpSupervisor(second.ctx)
    expect(logTexts().some(text => text.includes('fiber_unmounted') && text.includes('server=s1') && text.includes('reason=context-changed'))).toBe(true)
    expect(second.plugin).toHaveBeenCalledTimes(1)
    expect(mountedServerCount()).toBe(1)
  })
})
