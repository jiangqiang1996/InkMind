/**
 * MCP 配置生效集成测试（official-direct）：设置页保存口径 → settings.yaml 落盘 →
 * supervisor 热重载 → 官方 dsh-mcp-client 插件把服务器工具直注真实 tools registry。
 *
 * 需求：配置 MCP 之后功能正常。验证面（真实文件系统 + 真实子进程，无 child_process mock）：
 *   M1 设置页保存（SETTINGS_GLOBAL_SAVE 写 mcp JSON 文本）→ settings.yaml inkmind-mcp 段落盘
 *      → supervisor 热重载挂载（mountedServerCount 变化）→ registry 出现 mcp__<server>__<tool>。
 *   M2 工具真实可见可调用：registry get(mcp__everything__echo) 存在，schemas 含入参 schema。
 *   M3 配置删除再保存 → 热卸载（mountedServerCount 归 0、registry 工具注销，无需重启）。
 *   M4 故障隔离：非法命令服务器连接失败只影响自身（failOnStartupError=false），
 *      合法服务器照常挂载可用。
 *   M5 保存入口校验：被 parseMcpConfig 剔除的条目点名拒绝落盘（stdio 型须含非空 command）。
 *
 * MCP 服务器：@modelcontextprotocol/server-everything（官方参考实现，devDependency，本地 node 拉起）。
 * 仅 mock 外部边界（electron / workspace 根）；网络无关（stdio 本地子进程）。
 * 旧网关链路（mcp.json / manager.call / catalog）已由官方直注替代，相应断言全部移除。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import YAML from 'yaml'
import { rmWithRetry } from '../helpers/cleanup'

const require = createRequire(import.meta.url)
// 官方参考 MCP 服务器入口（devDependency；缺失即本测试环境未安装，显式失败给出线索）
const SERVER_EVERYTHING_ENTRY = require.resolve('@modelcontextprotocol/server-everything/dist/index.js')

// IPC 通道捕获：electron mock（与 agent-flow/real-file-write 同款）
const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn)) },
  app: { getPath: vi.fn(() => 'C:/inkmind-fake-userdata'), getVersion: vi.fn(() => '0.1.0') },
  safeStorage: { isEncryptionAvailable: vi.fn(() => false) },
}))

const mockRoot = vi.hoisted(() => ({ current: '' }))
vi.mock('../../src/main/fs/workspace-init', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/fs/workspace-init')>()
  return { ...actual, getWorkspaceRoot: vi.fn(async () => mockRoot.current) }
})

import { Context } from '@deepseek-ai/cordis'
import * as dshPrompt from '@deepseek-ai/dsh-system-prompt'
import * as dshTools from '@deepseek-ai/dsh-tools'
import * as dshSessionDataPersisted from '@deepseek-ai/dsh-session-data-persisted'
import * as dshSessionProjection from '@deepseek-ai/dsh-session-projection'
import * as dshToolRegistryNative from '@deepseek-ai/dsh-tool-registry-native'
import { registerSettingsIpc } from '../../src/main/ipc/settings.js'
import { attachMcpSupervisor, disposeMcpSupervisor, mountedServerCount } from '../../src/main/mcp/mcp-supervisor.js'
import { C } from '../../src/shared/app-config.js'

const IPC = C().ipcChannels
const MCP_NAMESPACE = C().mcp.settingsNamespace

/** tools registry 服务句柄（ToolRuntime：get/schemas 列表 API） */
interface ToolsRegistry {
  get(name: string): unknown
  getAll(): Array<{ name: string; description?: string; parameters?: unknown }>
}

let root: string
let ctx: Context
const ev = { sender: {} }

function tools(): ToolsRegistry {
  const svc = ctx.get('tools' as never) as ToolsRegistry | undefined
  if (!svc) throw new Error('tools 服务未就绪')
  return svc
}

/** registry 中全部 MCP 公开工具名（mcp__<server>__<tool>） */
function mcpToolNames(): string[] {
  return tools().getAll().map(s => s.name).filter(n => n.startsWith('mcp__'))
}

/** 指向本地 server-everything 的服务器条目（node 直接拉起，跨平台无需 npx 拉包） */
function everythingServerEntry(): Record<string, unknown> {
  return { command: process.execPath, args: [SERVER_EVERYTHING_ENTRY] }
}

/** 经设置页保存通道写 mcp JSON 文本（与 UI 同口径：落 settings.yaml + 事件热重载） */
async function saveMcpConfig(servers: Record<string, unknown>): Promise<unknown> {
  const save = handlers.get(IPC.SETTINGS_GLOBAL_SAVE)!
  return save(ev, { mcp: JSON.stringify({ servers }, null, 2) })
}

/** 轮询等待 registry 工具满足断言（真实子进程握手为异步，避免固定等待） */
async function waitForTools(predicate: (names: string[]) => boolean, timeoutMs = 60_000): Promise<void> {
  await vi.waitFor(() => expect(predicate(mcpToolNames())).toBe(true), { timeout: timeoutMs, interval: 200 })
}

/** 读 settings.yaml 的 inkmind-mcp 段（不存在返回 undefined） */
async function readMcpSection(): Promise<Record<string, unknown> | undefined> {
  const path = join(root, '.inkmind', C().paths.settingsFile)
  if (!existsSync(path)) return undefined
  const doc = YAML.parse(await readFile(path, 'utf8')) as Record<string, Record<string, unknown>>
  return doc[MCP_NAMESPACE]
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-mcp-int-'))
  mockRoot.current = root
  await mkdir(join(root, '.inkmind'), { recursive: true })
  handlers.clear()
  registerSettingsIpc({} as never)
  // 真实 cordis 组装（与 dsh-runtime 引导同底座）：systemPrompt → tools，再 attach supervisor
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
  await vi.waitFor(() => expect(ctx.get('tools' as never)).toBeTruthy(), { timeout: 15_000 })
  attachMcpSupervisor(ctx)
}, 60_000)

afterEach(async () => {
  await disposeMcpSupervisor()
  await ctx.fiber.dispose().catch(() => undefined)
  await rmWithRetry(root)
}, 60_000)

describe('MCP 配置生效（official-direct）', () => {
  it('M1+M2: 设置页保存 → settings.yaml 落盘 → 热重载挂载 → registry 工具可见', async () => {
    await saveMcpConfig({ everything: everythingServerEntry() })

    // 落盘为独立信息源：settings.yaml inkmind-mcp 段真实写入工作空间 .inkmind/
    const settingsPath = join(root, '.inkmind', C().paths.settingsFile)
    await expect.poll(() => existsSync(settingsPath)).toBe(true)
    const section = await readMcpSection()
    const servers = section?.servers as Record<string, Record<string, unknown>>
    expect(servers.everything).toBeDefined()
    expect(servers.everything.command).toBe(process.execPath)

    // supervisor 热重载：挂载数变化 + 官方插件把工具直注 registry（mcp__<server>__<tool>）
    await vi.waitFor(() => expect(mountedServerCount()).toBe(1), { timeout: 30_000 })
    await waitForTools(names => names.includes('mcp__everything__echo') && names.includes('mcp__everything__get-sum'))

    // 工具定义携带入参 schema（模型据此装配调用）
    const echo = tools().getAll().find(s => s.name === 'mcp__everything__echo')!
    expect(echo.parameters).toBeTruthy()
    expect(tools().get('mcp__everything__echo')).toBeTruthy()
  }, 120_000)

  it('M3: 删除配置再保存——服务器热卸载、registry 工具注销（无需重启）', async () => {
    await saveMcpConfig({ everything: everythingServerEntry() })
    await waitForTools(names => names.includes('mcp__everything__echo'))
    expect(mountedServerCount()).toBe(1)

    // 空 servers 保存 = 删除全部配置：settings 事件 → supervisor diff → fiber dispose
    await saveMcpConfig({})
    await vi.waitFor(() => expect(mountedServerCount()).toBe(0), { timeout: 30_000 })
    await waitForTools(names => names.length === 0)
    expect(tools().get('mcp__everything__echo')).toBeUndefined()
    const section = await readMcpSection()
    expect(section?.servers).toEqual({})
  }, 120_000)

  it('M4: 非法命令服务器故障隔离——自身连接失败，合法服务器照常挂载', async () => {
    await saveMcpConfig({
      broken: { command: 'nonexistent-mcp-binary-xyz', args: [] },
      everything: everythingServerEntry(),
    })

    // 两台都登记挂载（fiber 建立成功；broken 的握手失败由官方插件 failOnStartupError=false 治理）
    await vi.waitFor(() => expect(mountedServerCount()).toBe(2), { timeout: 30_000 })
    // 合法服务器不受非法邻居影响：registry 出现 everything 工具
    await waitForTools(names => names.includes('mcp__everything__echo'))
    // 非法服务器不产出任何工具（连接失败 → 无工具世代，不污染 registry）
    expect(mcpToolNames().some(n => n.startsWith('mcp__broken__'))).toBe(false)
  }, 120_000)

  it('M5: 保存入口校验——被解析器剔除的条目点名拒绝且不落盘', async () => {
    const save = handlers.get(IPC.SETTINGS_GLOBAL_SAVE)!
    await expect(save(ev, { mcp: '{"servers":{"bad":{"args":[]}}}' }))
      .rejects.toThrow('MCP 服务器 bad 配置无效：stdio 型须含非空 command 字段，streamable-http 型须含 http(s) url 字段')
    // 校验先于落盘：settings.yaml 无 inkmind-mcp 段
    expect(await readMcpSection()).toBeUndefined()
    expect(mountedServerCount()).toBe(0)
  }, 60_000)
})
