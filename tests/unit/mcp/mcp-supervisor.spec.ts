/**
 * mcp-supervisor 单测：official-direct 挂载生命周期（真实 @deepseek-ai/cordis Context +
 * 真实 @deepseek-ai/dsh-tools registry，工具经官方 dsh-mcp-client 插件直注）。
 *
 * 组装方式与生产一致：Context 上先挂 dsh-system-prompt / dsh-tools（ToolRuntime inject
 * systemPrompt，二者构成 tools 服务底座），再 attachMcpSupervisor(ctx)。配置经
 * runtime-settings 直写临时工作空间 settings.yaml（settings 桥未 attach → 文件直写通道，
 * 写完同步触发 onSettingsUpdated 监听者 = supervisor 热重载路径）。
 *
 * stdio 服务器用官方参考实现 @modelcontextprotocol/server-everything（devDependency）：
 * node 直接拉起本地入口（command=process.execPath，跨平台无需 npx 拉包）。
 * 断言面：mountedServerCount()、registry 中 mcp__<server>__<tool> 工具名（ctx.get('tools')）、
 * 配置删除后 diff 卸载、disabled 不挂载、dispose 清空。
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

const mockGetWorkspaceRoot = vi.hoisted(() => vi.fn())
vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot,
  getAppConfigDir: vi.fn(() => '/fake/config'),
}))

import { Context } from '@deepseek-ai/cordis'
import * as dshPrompt from '@deepseek-ai/dsh-system-prompt'
import * as dshTools from '@deepseek-ai/dsh-tools'
import * as dshSessionDataPersisted from '@deepseek-ai/dsh-session-data-persisted'
import * as dshSessionProjection from '@deepseek-ai/dsh-session-projection'
import * as dshToolRegistryNative from '@deepseek-ai/dsh-tool-registry-native'
import * as dshAgent from '@deepseek-ai/dsh-agent'
import { saveMcpServers, type McpServerEntry } from '../../../src/main/settings/runtime-settings.js'
import {
  syncMcpMounts,
  attachMcpSupervisor,
  disposeMcpSupervisor,
  mountedServerCount,
} from '../../../src/main/mcp/mcp-supervisor.js'
import { mcpServerNamespace } from '../../../src/shared/tool-catalog.js'

const require = createRequire(import.meta.url)
// 官方参考 MCP 服务器入口（devDependency；缺失即本测试环境未安装，require.resolve 显式失败给出线索）
const SERVER_EVERYTHING_ENTRY = require.resolve('@modelcontextprotocol/server-everything/dist/index.js')

/** tools registry 服务句柄（ToolRuntime：get/schemas 列表 API） */
interface ToolsRegistry {
  get(name: string): unknown
  getAll(): Array<{ name: string }>
}

let root: string
let ctx: Context
let logSpy: Mock

/** everything 服务器的 stdio 条目（node 直接拉起本地入口） */
function everythingEntry(): McpServerEntry {
  return { command: process.execPath, args: [SERVER_EVERYTHING_ENTRY] }
}

function tools(): ToolsRegistry {
  const svc = ctx.get('tools' as never) as ToolsRegistry | undefined
  if (!svc) throw new Error('tools 服务未就绪（dsh-tools 未挂载成功）')
  return svc
}

/** registry 中全部 MCP 公开工具名（mcp__<server>__<tool> 前缀过滤） */
function mcpToolNames(): string[] {
  return tools().getAll().map(s => s.name).filter(n => n.startsWith('mcp__'))
}

/** 定时等待（disabled 稳定性断言用） */
function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, ms)
  return promise
}

/** 等待真实子进程握手 + 工具注册满足断言（异步收敛，避免固定等待） */
async function waitForTools(predicate: (names: string[]) => boolean, timeoutMs = 60_000): Promise<void> {
  await vi.waitFor(() => expect(predicate(mcpToolNames())).toBe(true), { timeout: timeoutMs, interval: 200 })
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-mcp-sup-'))
  await mkdir(join(root, '.inkmind'), { recursive: true })
  mockGetWorkspaceRoot.mockResolvedValue(root)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {}) as unknown as Mock
  // 真实 cordis 组装：systemPrompt → tools（ToolRuntime inject systemPrompt）
  ctx = new Context()
  const mount = (plugin: unknown, config?: unknown) => {
    const resolved = (plugin as { default?: unknown } | null)?.default ?? plugin
    return ctx.plugin(resolved as never, config as never)
  }
  mount(dshSessionDataPersisted)
  mount(dshSessionProjection)
  mount(dshPrompt, { includeHarnessIdentity: false })
  mount(dshTools)
  mount(dshToolRegistryNative)
  mount(dshAgent)
  await vi.waitFor(() => expect(ctx.get('tools' as never)).toBeTruthy(), { timeout: 15_000 })
}, 30_000)

afterEach(async () => {
  await disposeMcpSupervisor()
  await ctx.fiber.dispose().catch(() => undefined)
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true }).catch(() => undefined)
}, 30_000)

describe('mcpServerNamespace 命名守卫', () => {
  it('非法字符替换为下划线、超长截断 32、空名回退 server', () => {
    expect(mcpServerNamespace('my.server v2')).toBe('my_server_v2')
    expect(mcpServerNamespace('中文服务器')).toBe('_____')
    expect(mcpServerNamespace('a'.repeat(40))).toHaveLength(32)
    expect(mcpServerNamespace('')).toBe('server')
    expect(mcpServerNamespace('ok-name_1')).toBe('ok-name_1')
  })
})

describe('attachMcpSupervisor 首次挂载', () => {
  it('stdio 服务器挂载：mountedServerCount=1，registry 出现 mcp__everything__<tool> 工具', async () => {
    await saveMcpServers({ everything: everythingEntry() })
    attachMcpSupervisor(ctx)
    // 首次挂载为异步 fire-and-forget：等 sync 完成（挂载数收敛）再断言工具注册
    await vi.waitFor(() => expect(mountedServerCount()).toBe(1), { timeout: 15_000 })
    // 真实子进程握手完成后官方插件把工具直注 registry（公开名 mcp__<server>__<tool>）
    await waitForTools(names => names.includes('mcp__everything__echo') && names.includes('mcp__everything__get-sum'))
    expect(tools().get('mcp__everything__echo')).toBeTruthy()
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('official-direct 已挂载服务器: everything'))
  }, 90_000)

  it('未 attach 时 syncMcpMounts 为 no-op（hostCtx 缺省早退）', async () => {
    await saveMcpServers({ everything: everythingEntry() })
    await syncMcpMounts()
    expect(mountedServerCount()).toBe(0)
    expect(mcpToolNames()).toEqual([])
  })

  it('disabled 条目不挂载（diff 只认启用服务器）', async () => {
    await saveMcpServers({ everything: { ...everythingEntry(), disabled: true } })
    attachMcpSupervisor(ctx)
    // 首次挂载为异步 fire-and-forget：给 sync 一轮 IO 时间后断言稳定为 0
    await sleep(1500)
    expect(mountedServerCount()).toBe(0)
    expect(mcpToolNames()).toEqual([])
  }, 30_000)
})

describe('settings 事件热重载', () => {
  it('配置删除后 syncMcpMounts 卸载：mountedServerCount 归 0，registry 工具注销', async () => {
    await saveMcpServers({ everything: everythingEntry() })
    attachMcpSupervisor(ctx)
    await waitForTools(names => names.includes('mcp__everything__echo'))
    expect(mountedServerCount()).toBe(1)

    // 直写通道保存空配置 → runtime-settings 触发监听者 → supervisor diff 卸载
    await saveMcpServers({})
    await vi.waitFor(() => expect(mountedServerCount()).toBe(0), { timeout: 30_000 })
    await waitForTools(names => names.length === 0)
  }, 120_000)

  it('新增 disabled 服务器不动已挂载集合（指纹 diff 只认启用条目）', async () => {
    await saveMcpServers({ everything: everythingEntry() })
    attachMcpSupervisor(ctx)
    await waitForTools(names => names.includes('mcp__everything__echo'))

    await saveMcpServers({ everything: everythingEntry(), extra: { ...everythingEntry(), disabled: true } })
    await sleep(1000)
    expect(mountedServerCount()).toBe(1)
    // everything 保持挂载（工具仍在），disabled 的 extra 未占坑
    expect(mcpToolNames()).toContain('mcp__everything__echo')
    expect(mcpToolNames().some(n => n.startsWith('mcp__extra__'))).toBe(false)
  }, 120_000)
})

describe('disposeMcpSupervisor', () => {
  it('卸载全部挂载并解除订阅：后续配置变更不再触发挂载', async () => {
    await saveMcpServers({ everything: everythingEntry() })
    attachMcpSupervisor(ctx)
    await waitForTools(names => names.includes('mcp__everything__echo'))

    await disposeMcpSupervisor()
    expect(mountedServerCount()).toBe(0)
    await waitForTools(names => names.length === 0)

    // 订阅已解除：再写配置不产生新挂载
    await saveMcpServers({ everything: everythingEntry() })
    await syncMcpMounts()
    expect(mountedServerCount()).toBe(0)
  }, 120_000)

  it('未挂载时 dispose 幂等（无 fiber 可卸，静默完成）', async () => {
    await expect(disposeMcpSupervisor()).resolves.toBeUndefined()
    await expect(disposeMcpSupervisor()).resolves.toBeUndefined()
    expect(mountedServerCount()).toBe(0)
  })
})
