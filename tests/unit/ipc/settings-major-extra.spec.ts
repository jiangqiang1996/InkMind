/**
 * 07-settings 与宿主新增 IPC 通道的补充单元测试（工具绑定 / 作用域只读 / 对外 MCP 服务三频道 /
 * 模型发现边界 / 供应商保存删除的旁路留痕 / 官方目录模型并集 / 工作空间迁移兜底关窗 / 设置导入留痕）。
 *
 * 与既有分工：settings.spec.ts（基础路径）、settings-matrix-extra（模型保存）、
 * settings-scopes-extra（作用域警示）、settings-global-extra（全局/MCP/迁移主路径）已覆盖的
 * 分支不重复；本文件只补其未触达的语句：工具绑定 GET/SAVE、SCOPES_GET、对外 MCP 服务三频道、
 * 发现响应的状态码与体积边界、热重挂失败留痕、目录模型合法性并集、迁移兜底关窗与导入留痕。
 * 依赖模块全部 mock（不落真实磁盘）；常量断言一律经 C() / 模块真源读取。
 *
 * 审阅/提案车道与「代理能力开关 / 联网搜索总开关」已退役：逐代理授权统一走工具绑定表
 * （settings:tool-bindings:get/save，绑定项 × 本次运行注册表求交）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { join } from 'node:path'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import type { WindowManager } from '../../../src/main/window-manager.js'
import { C } from '../../../src/shared/app-config.js'
import { listCatalogProviders } from '../../../src/main/agent/provider-catalog.js'
import { rmWithRetry } from '../../helpers/cleanup'

// handler 返回类型各通道不同：调用点按通道自报结构（测试 seam 的窄化断言）
const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())

const { mockShowOpenDialog } = vi.hoisted(() => ({ mockShowOpenDialog: vi.fn() }))

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    })
  },
  app: { getVersion: vi.fn(() => '0.0.0-test'), getPath: vi.fn(() => '/mock') },
  BrowserWindow: { fromWebContents: vi.fn(() => null), getAllWindows: vi.fn(() => []), getFocusedWindow: vi.fn(() => null) },
  dialog: { showSaveDialog: vi.fn(), showOpenDialog: mockShowOpenDialog, showMessageBox: vi.fn() },
  shell: { openPath: vi.fn(async () => '') }
}))

const { mockGetWorkspaceRoot, mockReadAppConfigStrict, mockMigrateWorkspace } = vi.hoisted(() => ({
  mockGetWorkspaceRoot: vi.fn(),
  mockReadAppConfigStrict: vi.fn(),
  mockMigrateWorkspace: vi.fn()
}))
vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot,
  readAppConfigStrict: mockReadAppConfigStrict,
  readAppConfig: vi.fn(),
  writeAppConfig: vi.fn(),
  migrateWorkspace: mockMigrateWorkspace,
  getAppConfigDir: vi.fn(() => '/mock/cfg')
}))

const { mockReadJson, mockWriteJson, mockWriteTextAtomically } = vi.hoisted(() => ({
  mockReadJson: vi.fn(),
  mockWriteJson: vi.fn(),
  mockWriteTextAtomically: vi.fn()
}))
vi.mock('../../../src/main/fs/json-ops.js', () => ({
  readJson: mockReadJson,
  writeJson: mockWriteJson,
  writeTextAtomically: mockWriteTextAtomically
}))

const { mockSafeStorageHelper } = vi.hoisted(() => ({
  mockSafeStorageHelper: { isAvailable: vi.fn(), encrypt: vi.fn(), decrypt: vi.fn() }
}))
vi.mock('../../../src/main/safe-storage.js', () => ({ SafeStorageHelper: mockSafeStorageHelper }))

/** 工具绑定/作用域真源：仅替换本文件断言所需的读取与落盘入口，其余（defaultScopeFor 等）保持真实 */
const { mockEffectiveToolBindings, mockPersistToolBindings, mockEffectiveScopes, mockPersistScopes, mockEffectiveDirectoryMapping } = vi.hoisted(() => ({
  mockEffectiveToolBindings: vi.fn(),
  mockPersistToolBindings: vi.fn(),
  mockEffectiveScopes: vi.fn(),
  mockPersistScopes: vi.fn(),
  mockEffectiveDirectoryMapping: vi.fn()
}))
vi.mock('../../../src/main/fs/agent-config.js', async importOriginal => {
  const mod = await importOriginal<typeof import('../../../src/main/fs/agent-config.js')>()
  return {
    ...mod,
    effectiveToolBindings: mockEffectiveToolBindings,
    persistToolBindings: mockPersistToolBindings,
    effectiveScopes: mockEffectiveScopes,
    persistScopes: mockPersistScopes,
    effectiveDirectoryMapping: mockEffectiveDirectoryMapping
  }
})

const { mockReloadWebTools, mockRuntimeToolNames, mockRuntimeToolSchemas, mockPeekDshRuntime, mockGetDshRuntime } = vi.hoisted(() => ({
  mockReloadWebTools: vi.fn(),
  mockRuntimeToolNames: vi.fn(),
  mockRuntimeToolSchemas: vi.fn(),
  // 工具绑定表读取前按需引导运行时：默认视为已引导，避免每条设置用例都走引导
  mockPeekDshRuntime: vi.fn((): object | null => ({})),
  mockGetDshRuntime: vi.fn(async (): Promise<object> => ({}))
}))
// runtimeToolNames / runtimeToolSchemas 是工具绑定 GET/SAVE 的注册表两面：
// 不 stub 时返回真实空清单（引导未完成），本文件用例据此显式播种
vi.mock('../../../src/main/agent/dsh-runtime.js', () => ({
  reloadWebTools: mockReloadWebTools,
  runtimeToolNames: mockRuntimeToolNames,
  runtimeToolSchemas: mockRuntimeToolSchemas,
  peekDshRuntime: mockPeekDshRuntime,
  getDshRuntime: mockGetDshRuntime,
  releaseDshRuntimeForWorkspaceChange: vi.fn(async () => {})
}))

const { mockGetMcpServers } = vi.hoisted(() => ({
  mockGetMcpServers: vi.fn()
}))
// 联网搜索总开关已下线：模块不再导出 get/saveWebsearchSettings，
// 工具绑定的 MCP 通配校验只经 getMcpServers 取已配置服务器清单；
// 对外 MCP 服务的启停意图段（IPC 层的启停真源，真模块行为在 runtime-settings 自己的用例里断言）
vi.mock('../../../src/main/settings/runtime-settings.js', () => ({
  // 公开段名单（capabilities 模块求值期消费的常量导出：全量工厂 mock 必须逐一补齐）
  PUBLIC_SETTINGS_SECTION_NAMES: ['writing', 'websearch', 'builtin-tools', 'mcp'] as const,
  onSettingsUpdated: vi.fn(() => () => {}),
  getMcpServers: mockGetMcpServers,
  getMcpServerSettings: mockGetMcpServerSettings,
  saveMcpServerSettings: mockSaveMcpServerSettings
}))

const { mockReadMcpConfigText, mockSaveMcpConfigText, mockParseMcpConfig } = vi.hoisted(() => ({
  mockReadMcpConfigText: vi.fn(),
  mockSaveMcpConfigText: vi.fn(),
  mockParseMcpConfig: vi.fn(() => ({}))
}))
vi.mock('../../../src/main/mcp/mcp-config.js', () => ({
  readMcpConfigText: mockReadMcpConfigText,
  parseMcpConfig: mockParseMcpConfig,
  saveMcpConfigText: mockSaveMcpConfigText,
  mcpConfigPath: vi.fn(async () => '/mock/settings.yaml')
}))

const { mockExportSettingsArchive, mockImportSettingsArchive } = vi.hoisted(() => ({
  mockExportSettingsArchive: vi.fn(),
  mockImportSettingsArchive: vi.fn()
}))
vi.mock('../../../src/main/fs/transfer.js', () => ({
  exportSettingsArchive: mockExportSettingsArchive,
  importSettingsArchive: mockImportSettingsArchive
}))

const { mockListCustomAgents, mockSaveCustomAgent, mockClearCustomAgentModelRefs } = vi.hoisted(() => ({
  mockListCustomAgents: vi.fn(),
  mockSaveCustomAgent: vi.fn(),
  mockClearCustomAgentModelRefs: vi.fn(async (dir: string, shouldClear: (modelId: string) => boolean) => {
    let cleared = 0
    for (const agent of await mockListCustomAgents()) {
      if (!agent?.model?.id || !shouldClear(agent.model.id)) continue
      await mockSaveCustomAgent(dir, { ...agent, modelId: null }, agent.id)
      cleared += 1
    }
    return cleared
  })
}))
vi.mock('../../../src/main/fs/custom-agent-store.js', () => ({
  listCustomAgents: mockListCustomAgents,
  saveCustomAgent: mockSaveCustomAgent,
  clearCustomAgentModelRefs: mockClearCustomAgentModelRefs
}))

const { mockWriteLog, mockReinitFileLogging } = vi.hoisted(() => ({
  mockWriteLog: vi.fn(),
  mockReinitFileLogging: vi.fn()
}))
vi.mock('../../../src/main/logger.js', () => ({
  writeLog: mockWriteLog,
  reinitFileLogging: mockReinitFileLogging,
  resolveLogsDir: vi.fn(async () => '/mock/logs')
}))

const { mockReloadAppConstants } = vi.hoisted(() => ({ mockReloadAppConstants: vi.fn() }))
vi.mock('../../../src/main/app-config.js', () => ({ reloadAppConstants: mockReloadAppConstants }))

vi.mock('../../../src/main/theme.js', () => ({
  applyThemePreference: vi.fn(async () => undefined),
  getCurrentThemeVariant: vi.fn(() => 'light'),
  getCurrentThemePalette: vi.fn(() => 'ink')
}))

vi.mock('../../../src/main/agent/workspace-context.js', () => ({
  readGlobalInstructions: vi.fn(async () => null)
}))

// ── 对外 MCP 服务端（ipc/mcp-server.ts）：生命周期 ────────
// 启停语义的单一收敛口是 syncMcpServerEnabledWithWorkspace（意图真源=settings.yaml），
// 本模块只提供运行实况 mcpServerRuntime 与令牌轮换。
const { mockSyncMcpServerEnabled, mockMcpServerRuntime, mockRotateServerToken, mockGetMcpServerSettings, mockSaveMcpServerSettings } = vi.hoisted(() => ({
  mockSyncMcpServerEnabled: vi.fn(),
  mockMcpServerRuntime: vi.fn(),
  mockRotateServerToken: vi.fn(),
  mockGetMcpServerSettings: vi.fn(),
  mockSaveMcpServerSettings: vi.fn()
}))
vi.mock('../../../src/main/mcp-server/index.js', () => ({
  syncMcpServerEnabledWithWorkspace: mockSyncMcpServerEnabled,
  mcpServerRuntime: mockMcpServerRuntime,
  rotateServerToken: mockRotateServerToken
}))
import { registerSettingsIpc, defaultAgentBindings } from '../../../src/main/ipc/settings.js'
import { readBundledToolBindings } from '../../../src/main/fs/builtin-defaults.js'
import { registerMcpServerIpc } from '../../../src/main/ipc/mcp-server.js'
import { defaultScopeFor } from '../../../src/main/fs/agent-config.js'

const CH = () => C().ipcChannels
const WRITER = C().agents.novelWriterId

const { mockGetWebContents, mockCloseNovelWindow, mockWaitForWindowClosed } = vi.hoisted(() => ({
  mockGetWebContents: vi.fn(),
  mockCloseNovelWindow: vi.fn(),
  mockWaitForWindowClosed: vi.fn()
}))

const mockWindowManager = {
  broadcastRendererConfigChanged: vi.fn(),
  broadcastThemeChange: vi.fn(),
  getWebContents: mockGetWebContents,
  getListWebContents: vi.fn(() => ({ send: vi.fn() })),
  closeNovelWindow: mockCloseNovelWindow,
  waitForWindowClosed: mockWaitForWindowClosed
} as unknown as WindowManager

/** 取注册的 handler：返回类型按通道自报（handlers 表存的是宽签名，调用点收窄到该通道契约） */
function getHandler<T>(channel: string): (...args: unknown[]) => Promise<T> {
  const handler = handlers.get(channel)
  if (!handler) throw new Error(`Handler not found for channel: ${channel}`)
  return handler as (...args: unknown[]) => Promise<T>
}

/** 按路径后缀播种 readJson 返回值（Windows join 的反斜杠归一为 '/'）；未命中返回调用方 fallback */
function stubFiles(files: Record<string, unknown>): void {
  mockReadJson.mockImplementation(async (path: unknown, fallback: unknown) => {
    const normalized = String(path).replace(/\\/g, '/')
    for (const [suffix, value] of Object.entries(files)) {
      if (normalized.endsWith(`/${suffix}`)) return value
    }
    return fallback
  })
}

/** 提取 writeJson 对指定路径后缀的落盘值（调用点按该文件契约自报结构） */
function writtenTo<T>(suffix: string): T | undefined {
  const call = mockWriteJson.mock.calls.find((c: unknown[]) => String(c[0]).replace(/\\/g, '/').endsWith(`/${suffix}`))
  return call ? (call[1] as T) : undefined
}

const modelsSuffix = () => C().paths.modelsFile
const bindingsSuffix = () => C().paths.modelBindingsFile
const authSuffix = () => `${C().paths.localDir}/${C().paths.authFile}`

beforeEach(() => {
  handlers.clear()
  vi.clearAllMocks()
  mockReadJson.mockResolvedValue({})
  mockWriteJson.mockResolvedValue(undefined)
  mockGetWorkspaceRoot.mockResolvedValue('/mock/root')
  mockSafeStorageHelper.isAvailable.mockReturnValue(true)
  mockSafeStorageHelper.encrypt.mockReturnValue('encrypted-key')
  mockSafeStorageHelper.decrypt.mockReturnValue('decrypted-key')
  mockEffectiveToolBindings.mockResolvedValue({})
  mockPersistToolBindings.mockResolvedValue(undefined)
  mockGetMcpServers.mockResolvedValue({})
  mockRuntimeToolNames.mockReturnValue([])
  mockRuntimeToolSchemas.mockReturnValue([])
  mockEffectiveScopes.mockResolvedValue({})
  mockPersistScopes.mockResolvedValue(undefined)
  mockEffectiveDirectoryMapping.mockResolvedValue({})
  mockReloadWebTools.mockResolvedValue(undefined)
  mockListCustomAgents.mockResolvedValue([])
  mockSaveCustomAgent.mockResolvedValue({})
  mockReadAppConfigStrict.mockResolvedValue({ workspaceRoot: '/old-root', novels: [], uiPreferences: {} })
  mockMigrateWorkspace.mockResolvedValue(undefined)
  mockGetWebContents.mockReturnValue(null)
  mockCloseNovelWindow.mockReturnValue(null)
  mockWaitForWindowClosed.mockResolvedValue(undefined)
  mockMcpServerRuntime.mockReturnValue({ running: false, port: 0, endpoint: '', token: 'tk', error: '' })
  mockSyncMcpServerEnabled.mockResolvedValue({ running: false, port: 0, endpoint: '', token: 'tk', error: '' })
  mockGetMcpServerSettings.mockResolvedValue({ enabled: false, mode: 'internal' })
  mockSaveMcpServerSettings.mockResolvedValue(undefined)
  mockRotateServerToken.mockResolvedValue({ running: true, port: 7801, endpoint: 'http://127.0.0.1:7801/mcp', token: 'tk2', error: '' })
  registerSettingsIpc(mockWindowManager)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('settings:toolbindings get/save（逐代理工具绑定：绑定表 × 本次运行注册表求交）', () => {
  type AgentRow = { agentId: string; agentName: string; factoryBindings: string[]; bindings: string[]; allowedTools: string[] | null }
  type ToolRow = { name: string; label: string; group: string; description: string; mcp: boolean; mcpServer?: string }
  type McpRow = { name: string; wildcard: string; tools: string[]; connected: boolean }
  type Response = { tools: ToolRow[]; mcpServers: McpRow[]; groups: unknown; bindingNote: string; bindingNoteShell: string; agents: AgentRow[] }
  const getBindings = () => getHandler<Response>(CH().SETTINGS_TOOLBINDINGS_GET)()
  const saveBindings = (data: unknown) => getHandler<{ success: boolean }>(CH().SETTINGS_TOOLBINDINGS_SAVE)({}, data)

  /** 播种本次运行注册表两面：工具名清单 + 展示用 schema 清单 */
  function seedRegistry(names: string[]): void {
    mockRuntimeToolNames.mockReturnValue(names)
    mockRuntimeToolSchemas.mockReturnValue(names.map(name => ({ name, description: `${name} 说明` })))
  }

  it('GET：工具目录来自本次运行注册表，分组与展示名走 constants 推导；未绑定的绑定项在 allowedTools 里被求交剔除', async () => {
    seedRegistry(['read', 'write', 'pwsh', 'mcp__files__read_dir'])
    mockEffectiveToolBindings.mockResolvedValue({ [WRITER]: ['read', 'write', 'not_registered_tool', 'mcp__files__*'] })
    mockGetMcpServers.mockResolvedValue({ files: { command: 'node' } })

    const result = await getBindings()

    // 工具目录逐项来自注册表：内置工具有中文标签，MCP 工具归 mcp 组并带服务器名
    expect(result.tools).toEqual([
      { name: 'read', label: C().agents.toolLabels.read, group: 'files', description: 'read 说明', mcp: false },
      { name: 'write', label: C().agents.toolLabels.write, group: 'files', description: 'write 说明', mcp: false },
      { name: 'pwsh', label: C().agents.toolLabels.pwsh, group: 'shell', description: 'pwsh 说明', mcp: false },
      { name: 'mcp__files__read_dir', label: 'mcp__files__read_dir', group: 'mcp', description: 'mcp__files__read_dir 说明', mcp: true, mcpServer: 'files' },
    ])
    // MCP 服务器目录行按已配置清单出行，通配项可保存（未连通时工具集为空）
    expect(result.mcpServers).toEqual([
      { name: 'files', wildcard: 'mcp__files__*', tools: ['mcp__files__read_dir'], connected: true },
    ])
    // 分组表恒为 constants 真源派生出的「id → 中文组名」映射（面板与 store 均按 groups[id] 取标签）
    expect(result.groups).toEqual(Object.fromEntries(C().agents.toolGroups.map(group => [group.id, group.label])))
    expect(result.bindingNote).toBe(C().agents.bindingNote)
    expect(result.bindingNoteShell).toBe(C().agents.bindingNoteShell)

    // 行恒含全部内置代理；allowedTools 是绑定表 × 注册表求交后的最终可见工具名
    expect(result.agents).toHaveLength(defaultAgentBindings().length)
    const writer = result.agents.find(row => row.agentId === WRITER)!
    expect(writer.bindings).toEqual(['read', 'write', 'not_registered_tool', 'mcp__files__*'])
    expect([...writer.allowedTools!].sort()).toEqual(['mcp__files__read_dir', 'read', 'write'])
    // 出厂清单来自捆绑 tool-bindings.json（不可变基线，面板据此显示「恢复出厂」）
    expect(writer.factoryBindings).toContain('read')
    expect(writer.factoryBindings).not.toContain('not_registered_tool')
  })

  it('GET：通用代理与其余代理同表逐项维护（无全集豁免旁路）', async () => {
    seedRegistry(['read', 'write', 'skill', 'run_skill_script', 'subagent', 'fork_subagent', 'delegate_task'])
    // 未写入工作空间副本时生效清单即出厂清单：general 也是普通一行，不是"全选且不可清空"
    const factory = await readBundledToolBindings()
    mockEffectiveToolBindings.mockResolvedValue(factory)

    const result = await getBindings()

    const general = result.agents.find(row => row.agentId === C().agents.novelGeneralId)!
    // 出厂清单里委派族与技能族工具逐项在册，可勾选也可取消
    expect(general.bindings).toEqual(expect.arrayContaining(['delegate_task', 'subagent', 'fork_subagent']))
    expect(general.factoryBindings).toEqual(expect.arrayContaining(['delegate_task', 'subagent', 'fork_subagent']))
    // 求交后仍然是绑定表 ∩ 注册表，与其余代理同一口径
    expect(general.allowedTools).toEqual(expect.arrayContaining(['read', 'write', 'skill', 'run_skill_script']))
    expect(general.allowedTools!.length).toBeGreaterThan(0)
  })

  it('GET：设置窗先于任何会话打开时按需引导运行时再读注册表', async () => {
    mockPeekDshRuntime.mockReturnValueOnce(null)
    seedRegistry(['read'])
    mockEffectiveToolBindings.mockResolvedValue({})
    mockGetMcpServers.mockResolvedValue({})

    const result = await getBindings()

    expect(mockGetDshRuntime).toHaveBeenCalledTimes(1)
    expect(mockGetDshRuntime).toHaveBeenCalledWith(expect.stringContaining('.inkmind'))
    expect(result.tools.some(tool => tool.name === 'read')).toBe(true)
  })

  it('GET：按需引导失败只留痕并按空目录继续（不得让设置窗打不开）', async () => {
    mockPeekDshRuntime.mockReturnValueOnce(null)
    mockGetDshRuntime.mockRejectedValueOnce(new Error('引导失败'))
    seedRegistry([])
    mockEffectiveToolBindings.mockResolvedValue({})
    mockGetMcpServers.mockResolvedValue({})

    await expect(getBindings()).resolves.toMatchObject({ tools: [] })
  })

  it('GET：工作空间未初始化时统一抛「工作空间未初始化」', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)
    await expect(getBindings()).rejects.toThrow('工作空间未初始化')
  })

  it('SAVE：入参非对象或 rows 非数组时拒绝且不落盘', async () => {
    await expect(saveBindings(null)).rejects.toThrow('工具绑定参数无效')
    await expect(saveBindings({ rows: 'all' })).rejects.toThrow('工具绑定参数无效')
    expect(mockPersistToolBindings).not.toHaveBeenCalled()
  })

  it('SAVE：行 agentId 不在注册表时拒绝且不落盘', async () => {
    await expect(saveBindings({ rows: [{ agentId: 'hacker', bindings: [] }] })).rejects.toThrow('工具绑定参数无效')
    expect(mockPersistToolBindings).not.toHaveBeenCalled()
  })

  it('SAVE：行缺 bindings / bindings 非数组时拒绝且不落盘（不得把该代理绑定静默清空）', async () => {
    await expect(saveBindings({ rows: [{ agentId: WRITER }] })).rejects.toThrow('工具绑定参数无效')
    await expect(saveBindings({ rows: [{ agentId: WRITER, bindings: 'read' }] })).rejects.toThrow('工具绑定参数无效')
    expect(mockPersistToolBindings).not.toHaveBeenCalled()
  })

  it('SAVE：精确工具名必须命中本次运行注册表（否则拒绝，配置不得指向不存在的工具）', async () => {
    seedRegistry(['read'])
    await expect(saveBindings({ rows: [{ agentId: WRITER, bindings: ['read', 'ghost_tool'] }] }))
      .rejects.toThrow('工具不存在或当前不可用: ghost_tool')
    expect(mockPersistToolBindings).not.toHaveBeenCalled()
  })

  it('SAVE：保存时不做领域/作用域裁剪，列表页专用工具原样落盘（运行时按领域过滤）', async () => {
    seedRegistry(['read', 'create_novel'])
    mockGetMcpServers.mockResolvedValue({})
    await expect(saveBindings({ rows: [{ agentId: WRITER, bindings: ['read', 'create_novel'] }] }))
      .resolves.toEqual({ success: true })
    expect(mockPersistToolBindings).toHaveBeenCalledWith(expect.any(String), { [WRITER]: ['read', 'create_novel'] })
  })

  it('SAVE：存量废弃条目（工作空间快照里已退役的自研 shell）静默剔除，平台对侧名按双名语义保留', async () => {
    seedRegistry(['read', 'pwsh'])
    mockGetMcpServers.mockResolvedValue({})
    mockEffectiveToolBindings.mockResolvedValue({ [WRITER]: ['read', 'shell'] })
    // 平台对侧名（此处 win 注册表下的 bash）是出厂双名语义的一部分：保留，跨平台设置包不丢目标名
    await expect(saveBindings({ rows: [{ agentId: WRITER, bindings: ['read', 'shell', 'pwsh', 'bash'] }] }))
      .resolves.toEqual({ success: true })
    // shell 已退役（不在注册表、不在平台双名、属存量）：保存时剔除；新的未注册名仍走上面的拒绝分支
    expect(mockPersistToolBindings).toHaveBeenCalledWith(expect.any(String), { [WRITER]: ['read', 'pwsh', 'bash'] })
  })

  it('SAVE：MCP 通配只接受 mcp__<服务器>__* 且服务器名必须在已配置清单内', async () => {
    seedRegistry(['mcp__files__read_dir'])
    mockGetMcpServers.mockResolvedValue({ files: { command: 'node' } })
    // 未在配置清单内的服务器：整台通配一律拒绝（用户不能勾一个不存在的服务器）
    await expect(saveBindings({ rows: [{ agentId: WRITER, bindings: ['mcp__ghost__*'] }] }))
      .rejects.toThrow('MCP 服务器不存在: mcp__ghost__*')
    expect(mockPersistToolBindings).not.toHaveBeenCalled()
    // 已配置服务器的整台通配放行
    await expect(saveBindings({ rows: [{ agentId: WRITER, bindings: ['mcp__files__*'] }] }))
      .resolves.toEqual({ success: true })
    expect(mockPersistToolBindings).toHaveBeenCalledWith(expect.any(String), { [WRITER]: ['mcp__files__*'] })
  })

  it('SAVE：形似通配但非整台的 MCP 条目按精确工具名判定（未注册即拒）', async () => {
    seedRegistry(['mcp__files__read_dir'])
    mockGetMcpServers.mockResolvedValue({ files: { command: 'node' } })
    await expect(saveBindings({ rows: [{ agentId: WRITER, bindings: ['mcp__files__read'] }] }))
      .rejects.toThrow('工具不存在或当前不可用: mcp__files__read')
    expect(mockPersistToolBindings).not.toHaveBeenCalled()
  })

  it('SAVE：未注册的内置工具精确名照常保存（密钥配齐后自然生效）', async () => {
    // 内置服务未配置密钥时不挂载：其精确工具名不在注册表，但出厂绑定必须可保存
    seedRegistry(['read'])
    mockGetMcpServers.mockResolvedValue({})
    mockEffectiveToolBindings.mockResolvedValue({ [WRITER]: ['read'] })
    await expect(saveBindings({ rows: [{ agentId: WRITER, bindings: ['read', 'humanize_text'] }] }))
      .resolves.toEqual({ success: true })
    expect(mockPersistToolBindings).toHaveBeenCalledWith(expect.any(String), { [WRITER]: ['read', 'humanize_text'] })
  })

  it('SAVE：已配置但未连通的服务器精确名放行；未知服务器的陌生精确名拒绝、存量条目静默剔除', async () => {
    seedRegistry([])
    mockGetMcpServers.mockResolvedValue({ files: { command: 'node' } })
    mockEffectiveToolBindings.mockResolvedValue({ [WRITER]: ['read'] })
    // files 已配置（未连通工具集为空，无法判拼写）：接受
    await expect(saveBindings({ rows: [{ agentId: WRITER, bindings: ['mcp__files__read_dir'] }] }))
      .resolves.toEqual({ success: true })
    expect(mockPersistToolBindings).toHaveBeenCalledWith(expect.any(String), { [WRITER]: ['mcp__files__read_dir'] })
    mockPersistToolBindings.mockClear()
    // ghost 未配置且不在存量清单：拒绝
    await expect(saveBindings({ rows: [{ agentId: WRITER, bindings: ['mcp__ghost__read'] }] }))
      .rejects.toThrow('工具不存在或当前不可用: mcp__ghost__read')
    expect(mockPersistToolBindings).not.toHaveBeenCalled()
    // 存量清单里的陌生条目（服务器已移除）静默剔除，不阻断整行保存
    seedRegistry(['read'])
    mockEffectiveToolBindings.mockResolvedValue({ [WRITER]: ['mcp__ghost__read'] })
    await expect(saveBindings({ rows: [{ agentId: WRITER, bindings: ['read', 'mcp__ghost__read'] }] }))
      .resolves.toEqual({ success: true })
    expect(mockPersistToolBindings).toHaveBeenCalledWith(expect.any(String), { [WRITER]: ['read'] })
  })

  it('SAVE：绑定项非字符串时拒绝；整表覆盖去重并广播配置变更', async () => {
    seedRegistry(['read', 'write'])
    mockGetMcpServers.mockResolvedValue({})
    await expect(saveBindings({ rows: [{ agentId: WRITER, bindings: ['read', 42] }] })).rejects.toThrow('工具名称无效')
    expect(mockPersistToolBindings).not.toHaveBeenCalled()

    mockEffectiveToolBindings.mockResolvedValue({ [WRITER]: ['write'] })
    await expect(saveBindings({ rows: [{ agentId: WRITER, bindings: ['read', 'read', 'write'] }] }))
      .resolves.toEqual({ success: true })
    // 去重后整表覆盖；未提交的代理保持现值（工作空间文件即真源）
    expect(mockPersistToolBindings).toHaveBeenCalledWith(expect.any(String), { [WRITER]: ['read', 'write'] })
    // 保存后跨窗口广播技能绑定域（技能可见性与工具绑定共用同一裁决面）
    expect(mockWindowManager.broadcastRendererConfigChanged).toHaveBeenCalledWith({ kind: 'skillBindings' })
  })

  it('SAVE：通用代理行与其余代理同口径保存（勾选值正常参与，不再被跳过）', async () => {
    seedRegistry(['read', 'delegate_task'])
    mockEffectiveToolBindings.mockResolvedValue({ [WRITER]: ['read'] })
    // general 收窄勾选面一样落盘：代理之间没有豁免差别
    await expect(saveBindings({ rows: [{ agentId: C().agents.novelGeneralId, bindings: ['delegate_task'] }] }))
      .resolves.toEqual({ success: true })
    const written = mockPersistToolBindings.mock.calls[0][1] as Record<string, string[]>
    expect(written[C().agents.novelGeneralId]).toEqual(['delegate_task'])
    // 未提交的代理保持现值（整表覆盖不抹掉其它行）
    expect(written[WRITER]).toEqual(['read'])
  })

  it('SAVE：未连通（工具集为空）的 MCP 服务器通配仍可保存（运行期自然不可见）', async () => {
    seedRegistry([])
    mockGetMcpServers.mockResolvedValue({ files: { command: 'node' } })
    await expect(saveBindings({ rows: [{ agentId: WRITER, bindings: ['mcp__files__*'] }] }))
      .resolves.toEqual({ success: true })
    expect(mockPersistToolBindings).toHaveBeenCalledWith(expect.any(String), { [WRITER]: ['mcp__files__*'] })
  })

  it('MCP 配置名含非法字符/超长：目录行与保存校验使用归一命名空间，工具按命名空间归组', async () => {
    const longName = 'My Server.v2 ' + 'x'.repeat(30)
    const normalizedLong = 'My_Server_v2_' + 'x'.repeat(19)
    expect(normalizedLong).toHaveLength(32)
    seedRegistry(['mcp__My_Server_v2__read_dir', `mcp__${normalizedLong}__ping`])
    mockGetMcpServers.mockResolvedValue({ 'My Server.v2': { command: 'node' }, [longName]: { command: 'node' } })
    mockEffectiveToolBindings.mockResolvedValue({})

    const result = await getBindings()
    expect(result.mcpServers).toEqual([
      { name: 'My Server.v2', wildcard: 'mcp__My_Server_v2__*', tools: ['mcp__My_Server_v2__read_dir'], connected: true },
      { name: longName, wildcard: `mcp__${normalizedLong}__*`, tools: [`mcp__${normalizedLong}__ping`], connected: true },
    ])

    // 通配与精确条目使用归一命名空间才被接受；原始配置名拼出的条目仍是未知服务器
    await expect(saveBindings({ rows: [{ agentId: WRITER, bindings: ['mcp__My_Server_v2__*', 'mcp__My_Server_v2__read_dir'] }] }))
      .resolves.toEqual({ success: true })
    expect(mockPersistToolBindings).toHaveBeenCalledWith(expect.any(String), {
      [WRITER]: ['mcp__My_Server_v2__*', 'mcp__My_Server_v2__read_dir'],
    })
    mockPersistToolBindings.mockClear()
    await expect(saveBindings({ rows: [{ agentId: WRITER, bindings: ['mcp__My Server.v2__*'] }] }))
      .rejects.toThrow('MCP 服务器不存在: mcp__My Server.v2__*')
    expect(mockPersistToolBindings).not.toHaveBeenCalled()
  })
})

describe('settings:scopes get/save（作用域矩阵）', () => {
  type ScopeRow = { agentId: string; scope: string }
  const saveScopes = (data: unknown) => getHandler<{ success: boolean; warnings: string[] }>(CH().SETTINGS_SCOPES_SAVE)({}, data)

  it('GET：矩阵命中取矩阵值，缺省回退出厂默认', async () => {
    mockEffectiveScopes.mockResolvedValue({ [WRITER]: 'list' })

    const { rows } = await getHandler<{ rows: ScopeRow[] }>(CH().SETTINGS_SCOPES_GET)()

    expect(rows).toHaveLength(defaultAgentBindings().length)
    expect(rows.find(row => row.agentId === WRITER)?.scope).toBe('list')
    expect(rows.find(row => row.agentId === C().agents.novelGeneralId)?.scope).toBe(defaultScopeFor(C().agents.novelGeneralId))
  })

  it('SAVE：rows 非数组或行 agentId 非法时拒绝且不落盘', async () => {
    await expect(saveScopes({})).rejects.toThrow('作用域参数无效')
    await expect(saveScopes({ rows: [{ agentId: 'hacker', scope: 'list' }] })).rejects.toThrow('作用域参数无效')
    expect(mockPersistScopes).not.toHaveBeenCalled()
  })

  it('SAVE：警示计算失败（目录映射读取抛错）不阻断保存成功回执', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    mockEffectiveDirectoryMapping.mockRejectedValue(new Error('目录映射损坏'))

    await expect(saveScopes({ rows: [{ agentId: WRITER, scope: 'novel' }] })).resolves.toEqual({ success: true, warnings: [] })
    expect(console.warn).toHaveBeenCalledWith('[settings] 作用域保存警示计算失败:', expect.any(Error))
  })
})

describe('mcp:server-status / set-enabled / rotate-token（对外 MCP 服务）', () => {
  type ServerStatus = {
    enabled: boolean
    mode: 'internal' | 'external'
    requireAuth: boolean
    running: boolean
    port: number
    endpoint: string
    token: string
    error: string
    success?: boolean
  }
  const authorizedEvent = { sender: {} } as never
  const wmStub = { isKnownRenderer: () => true } as never
  const status = () => getHandler<ServerStatus>(CH().MCP_SERVER_STATUS)(authorizedEvent)
  const setEnabled = (data: unknown) => getHandler<ServerStatus>(CH().MCP_SERVER_SET_ENABLED)(authorizedEvent, data)
  const rotateToken = () => getHandler<ServerStatus>(CH().MCP_SERVER_ROTATE_TOKEN)(authorizedEvent)

  beforeEach(() => {
    handlers.clear()
    registerMcpServerIpc(wmStub)
    mockGetMcpServerSettings.mockResolvedValue({ enabled: false, mode: 'internal', requireAuth: true })
    mockSaveMcpServerSettings.mockResolvedValue(undefined)
  })

  it('归属校验：未授权窗口读/改/轮换令牌一律拒绝（令牌明文不落任意渲染窗口）', async () => {
    handlers.clear()
    registerMcpServerIpc({ isKnownRenderer: () => false } as never)
    const denied = { sender: {} } as never
    await expect(getHandler(CH().MCP_SERVER_STATUS)(denied)).rejects.toThrow('窗口未授权')
    await expect(getHandler(CH().MCP_SERVER_SET_ENABLED)(denied, { enabled: true })).rejects.toThrow('窗口未授权')
    await expect(getHandler(CH().MCP_SERVER_ROTATE_TOKEN)(denied)).rejects.toThrow('窗口未授权')
    // 拒绝路径不得产生副作用：意图未落盘、令牌未轮换
    expect(mockSaveMcpServerSettings).not.toHaveBeenCalled()
    expect(mockRotateServerToken).not.toHaveBeenCalled()
  })

  it('status：补上启停意图与接入认证；意图与实况各自独立', async () => {
    mockMcpServerRuntime.mockReturnValue({ running: true, port: 7801, endpoint: 'http://127.0.0.1:7801/mcp', token: 'tk', error: '' })
    mockGetMcpServerSettings.mockResolvedValue({ enabled: true, mode: 'internal', requireAuth: true })

    await expect(status()).resolves.toEqual({
      running: true, port: 7801, endpoint: 'http://127.0.0.1:7801/mcp', token: 'tk', error: '',
      enabled: true, mode: 'internal', requireAuth: true,
    })
  })

  it('status：监听失败原因原样透出（与启停意图互不覆盖）', async () => {
    mockMcpServerRuntime.mockReturnValue({ running: false, port: 7801, endpoint: 'http://127.0.0.1:7801/mcp', token: 'tk', error: '端口被占用' })
    mockGetMcpServerSettings.mockResolvedValue({ enabled: false, mode: 'internal', requireAuth: true })
      await expect(status()).resolves.toMatchObject({ running: false, enabled: false, mode: 'internal', requireAuth: true, error: '端口被占用' })
  })

  it('set-enabled：先落盘意图再按同一收敛口启停，两侧都回传最新状态', async () => {
    mockMcpServerRuntime.mockReturnValue({ running: true, port: 7801, endpoint: 'http://127.0.0.1:7801/mcp', token: 'tk', error: '' })

    await expect(setEnabled({ enabled: true })).resolves.toMatchObject({ success: true, running: true })
    expect(mockSaveMcpServerSettings).toHaveBeenCalledWith({ enabled: true })
    expect(mockSyncMcpServerEnabled).toHaveBeenCalledWith('/mock')
    expect(mockWriteLog).toHaveBeenCalledWith('info', 'mcp-server', expect.stringContaining('用户启用对外 MCP 服务'))

    await expect(setEnabled({ enabled: false })).resolves.toMatchObject({ success: true })
    expect(mockSaveMcpServerSettings).toHaveBeenCalledWith({ enabled: false })
    expect(mockWriteLog).toHaveBeenCalledWith('info', 'mcp-server', '用户停用对外 MCP 服务，端口已释放')
  })

  it('set-enabled：启动失败时 success 为 false 且回传失败原因，意图仍被记住（下次启动重试）', async () => {
    mockMcpServerRuntime.mockReturnValue({ running: false, port: 7801, endpoint: '', token: 'tk', error: '端口被占用' })

    await expect(setEnabled({ enabled: true })).resolves.toMatchObject({ success: false, error: '端口被占用' })
    expect(mockSaveMcpServerSettings).toHaveBeenCalledWith({ enabled: true })
    expect(mockWriteLog).toHaveBeenCalledWith('info', 'mcp-server', expect.stringContaining('端口被占用'))
  })

  it('set-enabled：入参非对象、开关非布尔、模式非法或认证开关非布尔时拒绝且不落盘不启停', async () => {
    await expect(setEnabled(null)).rejects.toThrow('对外 MCP 服务参数无效')
    await expect(setEnabled({ enabled: 'on' })).rejects.toThrow('对外 MCP 服务开关必须是布尔值')
    await expect(setEnabled({ enabled: true, mode: 'both' })).rejects.toThrow('对外 MCP 服务模式无效')
    await expect(setEnabled({ enabled: true, requireAuth: 'off' })).rejects.toThrow('对外 MCP 服务认证开关必须是布尔值')
    expect(mockSaveMcpServerSettings).not.toHaveBeenCalled()
    expect(mockSyncMcpServerEnabled).not.toHaveBeenCalled()
  })

  it('set-enabled：模式与启停同段落盘；切换外部模式不需要重启端口', async () => {
    mockMcpServerRuntime.mockReturnValue({ running: true, port: 7801, endpoint: 'http://127.0.0.1:7801/mcp', token: 'tk', error: '' })
    mockGetMcpServerSettings.mockResolvedValue({ enabled: true, mode: 'external', requireAuth: true })
    await expect(setEnabled({ enabled: true, mode: 'external' })).resolves.toMatchObject({ success: true, mode: 'external' })
    expect(mockSaveMcpServerSettings).toHaveBeenCalledWith({ enabled: true, mode: 'external' })
    expect(mockSyncMcpServerEnabled).toHaveBeenCalledWith('/mock')
  })

  it('set-enabled：接入认证开关落盘并回传（免认证模式即时生效，不重启端口）', async () => {
    mockMcpServerRuntime.mockReturnValue({ running: true, port: 7801, endpoint: 'http://127.0.0.1:7801/mcp', token: 'tk', error: '' })
    mockGetMcpServerSettings.mockResolvedValue({ enabled: true, mode: 'internal', requireAuth: false })

    await expect(setEnabled({ enabled: true, requireAuth: false }))
      .resolves.toMatchObject({ success: true, requireAuth: false })
    expect(mockSaveMcpServerSettings).toHaveBeenCalledWith({ enabled: true, requireAuth: false })
    expect(mockSyncMcpServerEnabled).toHaveBeenCalledWith('/mock')
    expect(mockWriteLog).toHaveBeenCalledWith('info', 'mcp-server', expect.stringContaining('接入认证=免认证'))
  })

  it('rotate-token：轮换后回传新令牌（外部客户端须重新配置 Bearer）', async () => {
    mockMcpServerRuntime.mockReturnValue({ running: true, port: 7801, endpoint: 'http://127.0.0.1:7801/mcp', token: 'tk2', error: '' })
    await expect(rotateToken()).resolves.toMatchObject({ success: true, token: 'tk2' })
    expect(mockRotateServerToken).toHaveBeenCalledWith('/mock')
    expect(mockWriteLog).toHaveBeenCalledWith('info', 'mcp-server', '用户轮换对外 MCP 服务令牌')
  })
})

describe('settings:model:discover 响应边界', () => {
  const discover = () => getHandler<{ models: unknown[] }>(CH().SETTINGS_MODEL_DISCOVER)({}, { providerId: 'p1' })

  function seedDiscoverProvider(): void {
    stubFiles({
      [modelsSuffix()]: { providers: [{ id: 'p1', baseUrl: 'https://api.example.com', api: 'openai-completions' }] },
      [authSuffix()]: { p1: 'encrypted-key' }
    })
  }

  it('非白名单 HTTP 状态原样中文回执（状态码保留可排查）', async () => {
    seedDiscoverProvider()
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 400 })))

    await expect(discover()).rejects.toThrow('模型服务返回 HTTP 400')
  })

  it('content-length 超上限时拒绝解析响应体', async () => {
    seedDiscoverProvider()
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      headers: { get: () => String(C().misc.modelDiscoveryMaxResponseBytes + 1) },
      text: async () => JSON.stringify({ data: [] })
    })))

    await expect(discover()).rejects.toThrow('模型服务响应体过大，已拒绝解析')
  })
})

describe('settings:provider 保存/删除的旁路留痕', () => {
  it('PROVIDER_SAVE：搜索后端热重挂失败留痕但保存仍成功', async () => {
    stubFiles({ [modelsSuffix()]: { providers: [] }, [authSuffix()]: {} })
    mockReloadWebTools.mockRejectedValue(new Error('运行时未引导'))

    const result = await getHandler<{ success: boolean; id: string }>(CH().SETTINGS_PROVIDER_SAVE)({}, {
      name: '测试供应商', baseUrl: 'https://api.example.com', api: C().app.apiTypes[0], apiKey: 'sk-test'
    })

    expect(result.success).toBe(true)
    await vi.waitFor(() => {
      expect(mockWriteLog).toHaveBeenCalledWith('warn', 'settings', expect.stringContaining('供应商保存后联网搜索工具热重挂失败'))
    })
  })

  it('PROVIDER_DELETE：自定义代理模型绑定不匹配时不清理，热重挂失败留痕且删除仍成功', async () => {
    stubFiles({
      [modelsSuffix()]: { providers: [{ id: 'p1', models: [] }] },
      [bindingsSuffix()]: { defaultModelId: null, bindings: [] }
    })
    mockListCustomAgents.mockResolvedValue([
      { id: 'a1', model: { id: null } },
      { id: 'a2', model: { id: 'p2:m1' } }
    ])
    mockReloadWebTools.mockRejectedValue(new Error('运行时未引导'))

    const result = await getHandler<{ success: boolean; customAgentsCleared: number }>(CH().SETTINGS_PROVIDER_DELETE)({}, { id: 'p1' })

    expect(result).toEqual({ success: true, customAgentsCleared: 0 })
    expect(mockSaveCustomAgent).not.toHaveBeenCalled()
    await vi.waitFor(() => {
      expect(mockWriteLog).toHaveBeenCalledWith('warn', 'settings', expect.stringContaining('供应商删除后联网搜索工具热重挂失败'))
    })
  })

  it('PROVIDER_DELETE：自定义代理读取失败留痕但删除仍成功', async () => {
    stubFiles({
      [modelsSuffix()]: { providers: [{ id: 'p1', models: [] }] },
      [bindingsSuffix()]: { defaultModelId: null, bindings: [] }
    })
    mockListCustomAgents.mockRejectedValue(new Error('注册表损坏'))

    const result = await getHandler<{ success: boolean; customAgentsCleared: number }>(CH().SETTINGS_PROVIDER_DELETE)({}, { id: 'p1' })

    expect(result).toEqual({ success: true, customAgentsCleared: 0 })
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'settings', expect.stringContaining('自定义代理悬空绑定清理失败'))
  })
})

describe('settings:provider 删除的绑定文件思考偏好口径', () => {
  interface WrittenBindings {
    defaultModelId: string | null
    defaultThinkingLevel?: string
    bindings: Array<{ agentId: string; modelId: string | null; thinkingLevel?: string }>
  }

  it('默认模型幸存时保留默认级变体；被解绑条目的悬空代理级变体同步清掉', async () => {
    stubFiles({
      [modelsSuffix()]: { providers: [
        { id: 'p1', models: [{ id: 'm1' }] },
        { id: 'p2', models: [{ id: 'm2' }] }
      ] },
      [authSuffix()]: {},
      [bindingsSuffix()]: {
        defaultModelId: 'p2:m2',
        defaultThinkingLevel: 'high',
        bindings: [
          { agentId: 'novel-writer', modelId: 'p1:m1', thinkingLevel: 'off' },
          { agentId: 'cover', modelId: 'p2:m2', thinkingLevel: 'low' }
        ]
      }
    })
    mockListCustomAgents.mockResolvedValue([])

    await expect(getHandler<{ success: boolean }>(CH().SETTINGS_PROVIDER_DELETE)({}, { id: 'p1' })).resolves.toEqual({ success: true, customAgentsCleared: 0 })

    const written = writtenTo<WrittenBindings>(bindingsSuffix())
    expect(written?.defaultModelId).toBe('p2:m2')
    expect(written?.defaultThinkingLevel).toBe('high')
    expect(written?.bindings).toEqual([
      { agentId: 'novel-writer', modelId: null },
      { agentId: 'cover', modelId: 'p2:m2', thinkingLevel: 'low' }
    ])
  })

  it('默认模型属于被删供应商时清空默认级变体（悬空偏好不落盘）', async () => {
    stubFiles({
      [modelsSuffix()]: { providers: [{ id: 'p1', models: [{ id: 'm1' }] }] },
      [authSuffix()]: {},
      [bindingsSuffix()]: {
        defaultModelId: 'p1:m1',
        defaultThinkingLevel: 'high',
        bindings: [{ agentId: 'novel-writer', modelId: 'p1:m1', thinkingLevel: 'off' }]
      }
    })
    mockListCustomAgents.mockResolvedValue([])

    await expect(getHandler<{ success: boolean }>(CH().SETTINGS_PROVIDER_DELETE)({}, { id: 'p1' })).resolves.toEqual({ success: true, customAgentsCleared: 0 })

    const written = writtenTo<WrittenBindings>(bindingsSuffix())
    expect(written?.defaultModelId).toBeNull()
    expect(written !== undefined && 'defaultThinkingLevel' in written).toBe(false)
    expect(written?.bindings).toEqual([{ agentId: 'novel-writer', modelId: null }])
  })

  it('删除官方目录供应商：目录模型不在 models 字段也要解绑（否则后续保存被悬空引用整笔拒绝）', async () => {
    const catalog = listCatalogProviders().find(provider => provider.models.length > 0)
    expect(catalog).toBeTruthy()
    const modelRef = `${catalog!.id}:${catalog!.models[0]!.id}`
    stubFiles({
      [modelsSuffix()]: { providers: [{ id: catalog!.id, catalog: true }] },
      [authSuffix()]: {},
      [bindingsSuffix()]: {
        defaultModelId: modelRef,
        bindings: [{ agentId: 'novel-writer', modelId: modelRef }]
      }
    })
    mockListCustomAgents.mockResolvedValue([])

    await expect(getHandler<{ success: boolean }>(CH().SETTINGS_PROVIDER_DELETE)({}, { id: catalog!.id })).resolves.toEqual({ success: true, customAgentsCleared: 0 })

    const written = writtenTo<WrittenBindings>(bindingsSuffix())
    expect(written?.defaultModelId).toBeNull()
    expect(written?.bindings).toEqual([{ agentId: 'novel-writer', modelId: null }])
  })
})

describe('settings:binding:save 入参守卫', () => {
  const saveBindings = (data: unknown) => getHandler<{ success: boolean }>(CH().SETTINGS_BINDING_SAVE)({}, data)

  it('bindings 非数组时拒绝且不落盘', async () => {
    await expect(saveBindings({ defaultModelId: null })).rejects.toThrow('模型绑定参数无效')
    expect(mockWriteJson).not.toHaveBeenCalled()
  })
})

describe('settings:workspace:migrate 兜底关窗', () => {
  it('窗口实例仍在但 webContents 不可用：兜底关闭路径同样等待关闭', async () => {
    const toPath = await mkdtemp(join(tmpdir(), 'inkmind-migrate-'))
    const fallbackWin = { isDestroyed: () => false }
    mockReadAppConfigStrict.mockResolvedValue({ workspaceRoot: '/old-root', novels: [{ id: 'n1' }], uiPreferences: {} })
    mockGetWebContents.mockReturnValue(null)
    mockCloseNovelWindow.mockReturnValue(fallbackWin)

    try {
      await expect(getHandler<{ success: boolean }>(CH().SETTINGS_WORKSPACE_MIGRATE)({}, { toPath })).resolves.toEqual({ success: true })
      expect(mockWaitForWindowClosed).toHaveBeenCalledWith(fallbackWin, C().misc.migrationWindowCloseTimeoutMs)
      expect(mockMigrateWorkspace).toHaveBeenCalledWith('/old-root', toPath)
      // 启停意图随工作空间切换：新根的 settings.yaml 说了算，故迁移成功后必须重新收敛一次
      expect(mockSyncMcpServerEnabled).toHaveBeenCalledWith('/mock')
    } finally {
      await rmWithRetry(toPath)
    }
  })

  it('对外 MCP 服务启停收敛失败只留痕，不回滚已成功的迁移（外部接入是可选能力）', async () => {
    const toPath = await mkdtemp(join(tmpdir(), 'inkmind-migrate-'))
    mockSyncMcpServerEnabled.mockRejectedValue(new Error('settings.yaml 解析失败'))

    try {
      await expect(getHandler<{ success: boolean }>(CH().SETTINGS_WORKSPACE_MIGRATE)({}, { toPath })).resolves.toEqual({ success: true })
      expect(mockWriteLog).toHaveBeenCalledWith('warn', 'settings', expect.stringContaining('对外 MCP 服务启停收敛失败'))
    } finally {
      await rmWithRetry(toPath)
    }
  })

  it('收敛口的同步抛错（模块载入/userData 取址）同样不外泄：迁移照常成功', async () => {
    // 回归钉点：收敛口曾写成「await fn(app.getPath(...)).catch(...)」，
    // app.getPath 的同步抛错发生在 catch 之前，会把已成功的迁移拖成失败
    const toPath = await mkdtemp(join(tmpdir(), 'inkmind-migrate-'))
    mockSyncMcpServerEnabled.mockImplementation(() => { throw new Error('userData 不可用') })

    try {
      await expect(getHandler<{ success: boolean }>(CH().SETTINGS_WORKSPACE_MIGRATE)({}, { toPath })).resolves.toEqual({ success: true })
      expect(mockWriteLog).toHaveBeenCalledWith('warn', 'settings', expect.stringContaining('userData 不可用'))
    } finally {
      await rmWithRetry(toPath)
    }
  })

  it('嵌套守卫：目标在旧根内部或旧根在目标内部都在 fail-fast 拒绝，不进关窗编排', async () => {
    // 目标位于旧工作空间内部：迁移成功后旧根目录仍是数据唯一副本的父目录，清理「旧目录」即删数据
    mockGetWorkspaceRoot.mockResolvedValue(join('C:', 'ws'))
    await expect(getHandler(CH().SETTINGS_WORKSPACE_MIGRATE)({}, { toPath: join('C:', 'ws', 'sub') }))
      .rejects.toThrow('工作空间迁移目标不能位于当前工作空间内部')
    // 目标是旧工作空间的祖先：迁移后旧根残留成新根内的一层陌生目录
    mockGetWorkspaceRoot.mockResolvedValue(join('C:', 'ws', 'deep'))
    await expect(getHandler(CH().SETTINGS_WORKSPACE_MIGRATE)({}, { toPath: join('C:', 'ws') }))
      .rejects.toThrow('工作空间迁移目标不能是当前工作空间的上级目录')
    // 两类拒绝都发生在编排之前：不读配置、不关窗、不搬迁
    expect(mockReadAppConfigStrict).not.toHaveBeenCalled()
    expect(mockMigrateWorkspace).not.toHaveBeenCalled()
    // 权威复核按配置文件里的根再走一遍（fail-fast 之后配置可能已变；getWorkspaceRoot 为 null
    // 时跳过 fail-fast 的嵌套判定，由锁内复核兜住）。目标须真实存在——存在性检查先于锁内复核
    mockGetWorkspaceRoot.mockResolvedValue(null)
    const outer = await mkdtemp(join(tmpdir(), 'inkmind-migrate-root-'))
    const inner = join(outer, 'sub')
    await mkdir(inner, { recursive: true })
    try {
      mockReadAppConfigStrict.mockResolvedValue({ workspaceRoot: outer, novels: [], uiPreferences: {} })
      await expect(getHandler(CH().SETTINGS_WORKSPACE_MIGRATE)({}, { toPath: inner }))
        .rejects.toThrow('工作空间迁移目标不能位于当前工作空间内部')
      expect(mockMigrateWorkspace).not.toHaveBeenCalled()
    } finally {
      await rmWithRetry(outer)
    }
  })
})

describe('settings:import 完成留痕', () => {
  it('导入回执透出三类跳过计数与中文摘要，并留痕写入/不安全/排除统计', async () => {
    mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/tmp/archive.zip'] })
    mockImportSettingsArchive.mockResolvedValue({
      fileCount: 3, wroteConstants: false, uiPreferences: {},
      skippedCount: 5, skippedUnsafeCount: 2, skippedExcludedCount: 3
    })
    // 联网搜索配置不在设置包白名单内：导入不经 reloadWebTools（无热重挂留痕可言）
    mockReloadWebTools.mockRejectedValue(new Error('运行时未引导'))

    await expect(getHandler<{
      canceled: boolean
      success: boolean
      fileCount: number
      skippedCount: number
      skippedUnsafeCount: number
      skippedExcludedCount: number
      message: string
    }>(CH().SETTINGS_IMPORT)({ sender: {} }))
      // 导入回执含跳过统计与主进程生成的中文摘要（fileCount>0 走「已跳过 N 个」口径）
      .resolves.toEqual({
        canceled: false, success: true, fileCount: 3,
        skippedCount: 5, skippedUnsafeCount: 2, skippedExcludedCount: 3,
        message: C().settings.ui.importSkippedSummary.replace('{count}', '5')
      })

    expect(mockReloadWebTools).not.toHaveBeenCalled()
    // 破坏性路径必须可追溯：写入/跳过/不安全/排除四项计数齐备
    expect(mockWriteLog).toHaveBeenCalledWith('info', 'settings', expect.stringContaining('设置导入完成'))
    expect(mockWriteLog).toHaveBeenCalledWith('info', 'settings', expect.stringContaining('写入=3'))
    expect(mockWriteLog).toHaveBeenCalledWith('info', 'settings', expect.stringContaining('不安全=2'))
    expect(mockWriteLog).toHaveBeenCalledWith('info', 'settings', expect.stringContaining('排除=3'))
  })

  it('跳过计数缺失/非整数时归零，摘要不渲染出 NaN', async () => {
    mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/tmp/archive.zip'] })
    mockImportSettingsArchive.mockResolvedValue({
      fileCount: 1, wroteConstants: false, uiPreferences: {},
      skippedCount: undefined as unknown as number,
      skippedUnsafeCount: 'x' as unknown as number,
      skippedExcludedCount: null as unknown as number
    })

    const result = await getHandler<{ skippedCount: number; skippedUnsafeCount: number; skippedExcludedCount: number; message: string }>(
      CH().SETTINGS_IMPORT
    )({ sender: {} })

    expect(result).toMatchObject({ skippedCount: 0, skippedUnsafeCount: 0, skippedExcludedCount: 0 })
    expect(result.message).toBe(C().settings.ui.importSkippedSummary.replace('{count}', '0'))
    expect(result.message).not.toContain('NaN')
  })
})
