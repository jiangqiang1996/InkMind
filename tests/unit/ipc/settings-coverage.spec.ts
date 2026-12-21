/**
 * settings IPC 处理器补覆盖（行覆盖 / 函数覆盖 100% 收口）
 *
 * 与既有分工：settings.spec.ts（基础路径）、settings-major-extra（工具绑定 / 对外 MCP / 边界）、
 * settings-scopes-extra（作用域警示）、settings-global-extra（全局 / MCP / 迁移主路径）、
 * settings-model-protocol-extra（模型级协议）、settings-prompts（提示词与模板）、
 * settings-builtin-tool-writing（内置服务与写作参数）已覆盖的分支不重复；本文件只补这些文件仍未触达的语句：
 *
 * - 供应商保存/删除：deepseek-native 固定路由 id 的创建/覆盖两条分支、
 *   API Key 长度与 NUL 守卫、删除联动清理自定义代理的计数与留痕/广播
 * - 模型保存：模型 ID 非字符串、模型级白名单重建（容量正整数 / 思考档位形状 / compat / 显示名）、
 *   元素级损坏元素、思考能力覆盖条目创建、合并模式批次内重复、删模型联动清理与热重挂失败留痕
 * - 模型清单：已保存模型能力表按运行期口径消毒
 * - 模型发现：地址与协议守卫、HTTP 状态中文语义、网络失败三分类、响应体受限读取的
 *   text 退化（无 body）/ 无读取面 / 分块流等形态、响应数据形状与元素级过滤、google 元素归一
 * - 三族工作空间级 JSON 设置（选区快捷操作 / 代理快捷建议 / 三区域字号）读写两频道：
 *   此前只有集成测试覆盖，unit 门禁口径下这些 handler 零覆盖
 *
 * 依赖模块全部 mock（不落真实磁盘、不发真实网络）；文案与上限断言一律经 C() 或被测模块真源读取。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { join } from 'node:path'
import type { WindowManager } from '../../../src/main/window-manager.js'
import { C } from '../../../src/shared/app-config.js'
import { INKMIND_DIR } from '../../../src/shared/protocol.js'
import { agentIds } from '../../../src/shared/types/agent.js'
import { clampFontSize, defaultFontSizes } from '../../../src/shared/font-sizes.js'
import {
  DEEPSEEK_NATIVE_API,
  DEEPSEEK_NATIVE_ROUTE_ID
} from '../../../src/main/fs/models-config.js'

// handler 返回类型各通道不同：调用点按通道自报结构（测试 seam 的窄化断言）
const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())

const { mockShowSaveDialog, mockFromWebContents } = vi.hoisted(() => ({
  mockShowSaveDialog: vi.fn(),
  mockFromWebContents: vi.fn((_event: unknown): unknown => null)
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    })
  },
  app: { getVersion: vi.fn(() => '0.0.0-test'), getPath: vi.fn(() => '/mock') },
  BrowserWindow: { fromWebContents: mockFromWebContents },
  dialog: { showSaveDialog: mockShowSaveDialog, showOpenDialog: vi.fn() },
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

// 凭据表读写是本文件大量用例的前置：显式桩化后「有没有 Key」「写没写凭据」可断言，
// 且不必经 readJson 播种 local/auth.json 的形状（parseAuthRecord 的损坏分支会退化成真实 fs 探测）
const { mockLoadAuthMap, mockSaveAuthMap } = vi.hoisted(() => ({
  mockLoadAuthMap: vi.fn(),
  mockSaveAuthMap: vi.fn()
}))
vi.mock('../../../src/main/fs/local-credentials.js', () => ({
  loadAuthMap: mockLoadAuthMap,
  saveAuthMap: mockSaveAuthMap
}))

const { mockReloadWebTools, mockRuntimeToolNames, mockRuntimeToolSchemas } = vi.hoisted(() => ({
  mockReloadWebTools: vi.fn(),
  mockRuntimeToolNames: vi.fn(),
  mockRuntimeToolSchemas: vi.fn()
}))
vi.mock('../../../src/main/agent/dsh-runtime.js', () => ({
  reloadWebTools: mockReloadWebTools,
  runtimeToolNames: mockRuntimeToolNames,
  runtimeToolSchemas: mockRuntimeToolSchemas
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

const { mockGetMcpServers } = vi.hoisted(() => ({
  mockGetMcpServers: vi.fn()
}))
vi.mock('../../../src/main/settings/runtime-settings.js', () => ({
  // 公开段名单（capabilities 模块求值期消费的常量导出：全量工厂 mock 必须逐一补齐）
  PUBLIC_SETTINGS_SECTION_NAMES: ['writing', 'websearch', 'builtin-tools', 'mcp'] as const,
  onSettingsUpdated: vi.fn(() => () => {}),
  getMcpServers: mockGetMcpServers
}))

vi.mock('../../../src/main/mcp/mcp-config.js', () => ({
  readMcpConfigText: vi.fn(),
  parseMcpConfig: vi.fn(() => ({})),
  saveMcpConfigText: vi.fn(),
  mcpConfigPath: vi.fn(async () => '/mock/settings.yaml')
}))

vi.mock('../../../src/main/fs/transfer.js', () => ({
  exportSettingsArchive: vi.fn(),
  importSettingsArchive: vi.fn()
}))

const { mockBuildDiagnosticsArchive } = vi.hoisted(() => ({ mockBuildDiagnosticsArchive: vi.fn() }))
vi.mock('../../../src/main/diagnostics/export.js', () => ({
  buildDiagnosticsArchive: mockBuildDiagnosticsArchive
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

vi.mock('../../../src/main/app-config.js', () => ({ reloadAppConstants: vi.fn() }))
vi.mock('../../../src/main/theme.js', () => ({
  applyThemePreference: vi.fn(async () => undefined),
  getCurrentThemeVariant: vi.fn(() => 'light'),
  getCurrentThemePalette: vi.fn(() => 'ink')
}))
vi.mock('../../../src/main/agent/workspace-context.js', () => ({
  readGlobalInstructions: vi.fn(async () => null)
}))

import { registerSettingsIpc } from '../../../src/main/ipc/settings.js'

const CH = () => C().ipcChannels
const WS_ROOT = '/mock/root'
const INKMIND = join(WS_ROOT, INKMIND_DIR)

const modelsSuffix = () => C().paths.modelsFile
const bindingsSuffix = () => C().paths.modelBindingsFile
const selectionSuffix = () => C().paths.selectionActionsFile
const suggestionsSuffix = () => C().paths.agentSuggestionsFile
const fontSizesSuffix = () => C().paths.fontSizesFile

const mockWindowManager = {
  broadcastRendererConfigChanged: vi.fn(),
  broadcastThemeChange: vi.fn(),
  getWebContents: vi.fn(() => null),
  getListWebContents: vi.fn(() => ({ send: vi.fn() })),
  closeNovelWindow: vi.fn(() => null),
  waitForWindowClosed: vi.fn(async () => undefined)
} as unknown as WindowManager

/** 取注册的 handler：返回类型按通道自报（handlers 表存的是宽签名，调用点收窄到该通道契约） */
function getHandler<T>(channel: string): (...args: unknown[]) => Promise<T> {
  const handler = handlers.get(channel)
  if (!handler) throw new Error(`Handler not found for channel: ${channel}`)
  return handler as (...args: unknown[]) => Promise<T>
}

/** 按路径后缀播种 readJson 返回值（Windows join 的反斜杠归一为 '/'）；未命中返回调用方 fallback */
function seedFiles(files: Record<string, unknown>): void {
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

/** 合法供应商保存入参的公共部分（各用例只覆盖自己关心的字段） */
function providerInput(extra: Record<string, unknown>): Record<string, unknown> {
  return { name: '测试供应商', apiKey: 'sk-test', baseUrl: 'https://api.example.com', api: 'openai-completions', ...extra }
}

beforeEach(() => {
  handlers.clear()
  vi.clearAllMocks()
  mockShowSaveDialog.mockReset()
  mockShowSaveDialog.mockResolvedValue({ canceled: true })
  mockFromWebContents.mockReset()
  mockFromWebContents.mockReturnValue(null)
  mockBuildDiagnosticsArchive.mockReset()
  mockBuildDiagnosticsArchive.mockResolvedValue({
    fileCount: 5, totalBytes: 1000, skippedFiles: 0, totalEntriesBytes: 500, mode: 'full'
  })
  mockReadJson.mockResolvedValue({})
  mockWriteJson.mockResolvedValue(undefined)
  mockWriteTextAtomically.mockResolvedValue(undefined)
  mockGetWorkspaceRoot.mockResolvedValue(WS_ROOT)
  mockSafeStorageHelper.isAvailable.mockReturnValue(true)
  mockSafeStorageHelper.encrypt.mockReturnValue('encrypted-key')
  mockSafeStorageHelper.decrypt.mockReturnValue('decrypted-key')
  mockLoadAuthMap.mockResolvedValue({})
  mockSaveAuthMap.mockResolvedValue(undefined)
  mockReloadWebTools.mockResolvedValue(undefined)
  mockRuntimeToolNames.mockReturnValue([])
  mockRuntimeToolSchemas.mockReturnValue([])
  mockListCustomAgents.mockResolvedValue([])
  mockSaveCustomAgent.mockResolvedValue({})
  mockGetMcpServers.mockResolvedValue({})
  mockReadAppConfigStrict.mockResolvedValue({ workspaceRoot: WS_ROOT, novels: [], uiPreferences: {} })
  mockMigrateWorkspace.mockResolvedValue(undefined)
  registerSettingsIpc(mockWindowManager)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('供应商保存：deepseek-native 固定路由', () => {
  const save = (data: unknown) => getHandler<{ success: boolean; id: string }>(CH().SETTINGS_PROVIDER_SAVE)({}, data)

  it('创建 deepseek-native 供应商：id 钉死为适配器路由 id（自由 id 会让绑定前缀永不命中）', async () => {
    seedFiles({ [modelsSuffix()]: { providers: [] } })

    const result = await save(providerInput({ api: DEEPSEEK_NATIVE_API }))

    expect(result).toEqual({ success: true, id: DEEPSEEK_NATIVE_ROUTE_ID })
    const written = writtenTo<{ providers: Array<{ id: string; name: string; api: string; models: unknown[] }> }>(modelsSuffix())
    expect(written?.providers).toHaveLength(1)
    expect(written?.providers[0]).toMatchObject({ id: DEEPSEEK_NATIVE_ROUTE_ID, api: DEEPSEEK_NATIVE_API, models: [] })
  })

  it('重复创建 deepseek-native 供应商覆盖既有条目（模型清单保留，不清空）', async () => {
    seedFiles({
      [modelsSuffix()]: { providers: [{ id: DEEPSEEK_NATIVE_ROUTE_ID, name: '旧名', api: DEEPSEEK_NATIVE_API, models: [{ id: 'ds-chat' }] }] }
    })

    const result = await save(providerInput({ name: '新名', api: DEEPSEEK_NATIVE_API }))

    expect(result.id).toBe(DEEPSEEK_NATIVE_ROUTE_ID)
    const written = writtenTo<{ providers: Array<{ id: string; name: string; models: Array<{ id: string }> }> }>(modelsSuffix())
    expect(written?.providers).toHaveLength(1)
    expect(written?.providers[0].name).toBe('新名')
    expect(written?.providers[0].models).toEqual([{ id: 'ds-chat' }])
  })

  it('deepseek-native 携带自由 id 时拒绝（入口钉死唯一路由 id）', async () => {
    await expect(save(providerInput({ api: DEEPSEEK_NATIVE_API, id: 'my-own-route' })))
      .rejects.toThrow(C().settings.form.apiTypeInvalid)
  })

  it('API Key 超长或内嵌 NUL 时拒绝（不得把坏凭据落进 auth.json）', async () => {
    const tooLong = 'k'.repeat(C().validation.providerApiKeyMaxLength + 1)
    await expect(save(providerInput({ apiKey: tooLong }))).rejects.toThrow(C().settings.form.apiKeyInvalid)
    await expect(save(providerInput({ apiKey: 'sk-\0evil' }))).rejects.toThrow(C().settings.form.apiKeyInvalid)
    expect(mockWriteJson).not.toHaveBeenCalled()
  })
})

describe('供应商删除：自定义代理悬空绑定联动', () => {
  const remove = (id: string) => getHandler<{ success: boolean; customAgentsCleared: number }>(CH().SETTINGS_PROVIDER_DELETE)({}, { id })

  it('删除供应商时把引用它的自定义代理 modelId 置 null，并留痕 + 广播 customAgents', async () => {
    seedFiles({
      [modelsSuffix()]: { providers: [{ id: 'p1', models: [{ id: 'm1' }] }] },
      [bindingsSuffix()]: { defaultModelId: 'p1:m1', bindings: [{ agentId: 'novel-writer', modelId: 'p1:m1' }] }
    })
    mockListCustomAgents.mockResolvedValue([
      { id: 'a1', name: '自写代理', description: '用典故', instructions: '你是…', tools: ['read'], skills: ['outline-main'], model: { id: 'p1:m1' }, scope: 'novel' },
      { id: 'a2', name: '空绑定代理', description: '', instructions: '', tools: [], skills: [], model: { id: null }, scope: 'novel' }
    ])

    const result = await remove('p1')

    expect(result).toEqual({ success: true, customAgentsCleared: 1 })
    // 草稿整字段回传（与注册表记录同形态），仅 modelId 置 null；写入走注册表串行化入口
    expect(mockSaveCustomAgent).toHaveBeenCalledTimes(1)
    expect(mockSaveCustomAgent).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      id: 'a1', name: '自写代理', description: '用典故', instructions: '你是…',
      tools: ['read'], skills: ['outline-main'], modelId: null, scope: 'novel'
    }), 'a1')
    // 破坏性路径必须可追溯 + 已挂载面板须同步失效
    expect(mockWriteLog).toHaveBeenCalledWith('info', 'settings', expect.stringContaining('供应商删除联动清理自定义代理悬空模型绑定'))
    expect(mockWindowManager.broadcastRendererConfigChanged).toHaveBeenCalledWith({ kind: 'customAgents' })
    // 悬空默认模型与代理绑定同步置 null（回退全局默认）
    const writtenBindings = writtenTo<{ defaultModelId: string | null; bindings: Array<{ modelId: string | null }> }>(bindingsSuffix())
    expect(writtenBindings?.defaultModelId).toBeNull()
    expect(writtenBindings?.bindings[0].modelId).toBeNull()
  })
})

describe('模型保存：模型 ID 归一与白名单重建守卫', () => {
  const saveModels = (data: unknown) => getHandler<{ success: boolean }>(CH().SETTINGS_MODEL_SAVE)({}, data)

  beforeEach(() => {
    seedFiles({
      [modelsSuffix()]: { providers: [{ id: 'p1', api: 'openai-completions', models: [] }] },
      [bindingsSuffix()]: { defaultModelId: null, bindings: [] }
    })
  })

  it('模型 id 非字符串时中文拒绝（不抛英文 TypeError）', async () => {
    await expect(saveModels({ providerId: 'p1', models: [{ id: 123 }], replace: true })).rejects.toThrow('请输入模型 ID')
  })

  it('容量字段必须为正整数；合法值落盘保留', async () => {
    await expect(saveModels({ providerId: 'p1', models: [{ id: 'm1', contextWindow: 0 }], replace: true }))
      .rejects.toThrow('模型 contextWindow 必须是正整数')
    await expect(saveModels({ providerId: 'p1', models: [{ id: 'm1', maxTokens: 1.5 }], replace: true }))
      .rejects.toThrow('模型 maxTokens 必须是正整数')

    await expect(saveModels({ providerId: 'p1', models: [{ id: 'm1', contextWindow: 200000, maxTokens: 4096 }], replace: true }))
      .resolves.toEqual({ success: true })
    const written = writtenTo<{ providers: Array<{ models: Array<{ id: string; contextWindow: number; maxTokens: number }> }> }>(modelsSuffix())
    expect(written?.providers[0].models[0]).toMatchObject({ id: 'm1', contextWindow: 200000, maxTokens: 4096 })
  })

  it('模型级思考档位表形状非法时拒绝（坏值会被运行期静默剔除，用户配置无声失效）', async () => {
    await expect(saveModels({ providerId: 'p1', models: [{ id: 'm1', reasoningEfforts: { high: 5 } }], replace: true }))
      .rejects.toThrow('reasoningEfforts 必须是 { "档位": "wire 拼写或 null" } 形式的对象')
    await expect(saveModels({ providerId: 'p1', models: [{ id: 'm1', reasoningEfforts: [] }], replace: true }))
      .rejects.toThrow('reasoningEfforts 必须是')
  })

  // 官方桥的档位键集限 pi-ai 七档、非关闭档必须带实际发送参数、且声明至少一个非关闭档：
  // 不满足的声明落盘后运行期无法执行（非协议档位键连坐整条路由 / 仅关闭档选中即整轮被拒）
  it('思考档位声明按官方桥契约拒绝：非协议档位键、非关闭档空参数、仅关闭档', async () => {
    await expect(saveModels({ providerId: 'p1', models: [{ id: 'm1', reasoningEfforts: { light: '2k' } }], replace: true }))
      .rejects.toThrow('模型 m1 的思考档位 light 无效')
    await expect(saveModels({ providerId: 'p1', models: [{ id: 'm1', reasoningEfforts: { high: null } }], replace: true }))
      .rejects.toThrow('模型 m1 的思考档位 high 必须填写该档实际发送的参数')
    await expect(saveModels({ providerId: 'p1', models: [{ id: 'm1', reasoningEfforts: { high: '  ' } }], replace: true }))
      .rejects.toThrow('模型 m1 的思考档位 high 必须填写该档实际发送的参数')
    await expect(saveModels({ providerId: 'p1', models: [{ id: 'm1', reasoningEfforts: { off: null } }], replace: true }))
      .rejects.toThrow('模型 m1 的思考档位声明至少需要一个「不思考」以外的档位')
  })

  it('合法档位声明落盘为归一结果：wire 去首尾空白、关闭档可留空', async () => {
    await expect(saveModels({ providerId: 'p1', models: [{ id: 'm1', reasoningEfforts: { off: null, high: ' high ' } }], replace: true }))
      .resolves.toEqual({ success: true })
    const written = writtenTo<{ providers: Array<{ models: Array<Record<string, unknown>> }> }>(modelsSuffix())
    expect(written?.providers[0].models[0]).toMatchObject({ id: 'm1', reasoningEfforts: { off: null, high: 'high' } })
  })

  it('空档位表按未声明落盘（删键语义：不写空表给运行期）', async () => {
    await expect(saveModels({ providerId: 'p1', models: [{ id: 'm1', reasoningEfforts: {} }], replace: true }))
      .resolves.toEqual({ success: true })
    const written = writtenTo<{ providers: Array<{ models: Array<Record<string, unknown>> }> }>(modelsSuffix())
    expect(written?.providers[0].models[0]).not.toHaveProperty('reasoningEfforts')
  })

  it('模型级 compat 非 JSON 对象时拒绝', async () => {
    await expect(saveModels({ providerId: 'p1', models: [{ id: 'm1', compat: 'thinking' }], replace: true }))
      .rejects.toThrow('compat 必须是 JSON 对象')
  })

  it('模型显示名非法时拒绝（name 与 label 两条路径分别点名）', async () => {
    await expect(saveModels({ providerId: 'p1', models: [{ id: 'm1', name: 42 }], replace: true }))
      .rejects.toThrow('模型 m1 的显示名无效')
    // name 合法而 label 非法：显示名校验放行后由 label 分支拦下
    await expect(saveModels({ providerId: 'p1', models: [{ id: 'm1', name: 'M1', label: 42 }], replace: true }))
      .rejects.toThrow('模型 m1 的显示名无效')
  })

  it('元素级损坏元素（null / 数组）拒绝整表保存', async () => {
    await expect(saveModels({ providerId: 'p1', models: [null], replace: true })).rejects.toThrow('模型保存参数无效')
    await expect(saveModels({ providerId: 'p1', models: [[{ id: 'm1' }]], replace: true })).rejects.toThrow('模型保存参数无效')
    expect(mockWriteJson).not.toHaveBeenCalled()
  })

  it('合并模式批次内重复模型 ID 拒绝（区别于撞库既有模型的另一条错误文案）', async () => {
    await expect(saveModels({ providerId: 'p1', models: [{ id: 'm1' }, { id: 'm1' }] }))
      .rejects.toThrow('该模型 ID 在本次提交中重复')
  })
})

describe('模型保存：删模型联动清理自定义代理悬空绑定与热重挂留痕', () => {
  const saveModels = (data: unknown) => getHandler<{ success: boolean }>(CH().SETTINGS_MODEL_SAVE)({}, data)

  it('replace 掉的模型被自定义代理引用时置空其 modelId，并留痕 + 广播 customAgents', async () => {
    seedFiles({
      [modelsSuffix()]: { providers: [{ id: 'p1', api: 'openai-completions', models: [{ id: 'm1' }, { id: 'm2' }] }] },
      [bindingsSuffix()]: { defaultModelId: 'p1:m1', bindings: [{ agentId: 'novel-writer', modelId: 'p1:m1' }] }
    })
    mockListCustomAgents.mockResolvedValue([
      { id: 'a1', name: '自写代理', description: 'd', instructions: 'i', tools: ['read'], skills: [], model: { id: 'p1:m2' }, scope: 'novel' },
      { id: 'a2', name: '另一代理', description: 'd', instructions: 'i', tools: [], skills: [], model: { id: 'p1:m1' }, scope: 'novel' }
    ])

    await expect(saveModels({ providerId: 'p1', models: [{ id: 'm1' }], replace: true })).resolves.toEqual({ success: true })

    expect(mockSaveCustomAgent).toHaveBeenCalledTimes(1)
    expect(mockSaveCustomAgent).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ id: 'a1', modelId: null }), 'a1')
    expect(mockWriteLog).toHaveBeenCalledWith('info', 'settings', expect.stringContaining('模型删除联动清理自定义代理绑定'))
    expect(mockWindowManager.broadcastRendererConfigChanged).toHaveBeenCalledWith({ kind: 'customAgents' })
  })

  it('联动清理读取注册表失败时留痕但保存仍成功（代理运行侧另有引用校验兜底）', async () => {
    seedFiles({
      [modelsSuffix()]: { providers: [{ id: 'p1', api: 'openai-completions', models: [{ id: 'm1' }, { id: 'm2' }] }] },
      [bindingsSuffix()]: { defaultModelId: null, bindings: [] }
    })
    mockListCustomAgents.mockRejectedValue(new Error('注册表损坏'))

    await expect(saveModels({ providerId: 'p1', models: [{ id: 'm1' }], replace: true })).resolves.toEqual({ success: true })

    expect(mockSaveCustomAgent).not.toHaveBeenCalled()
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'settings', expect.stringContaining('模型删除后自定义代理绑定清理失败'))
  })

  it('联网搜索工具热重挂失败留痕但模型保存成功', async () => {
    seedFiles({
      [modelsSuffix()]: { providers: [{ id: 'p1', api: 'openai-completions', models: [] }] },
      [bindingsSuffix()]: { defaultModelId: null, bindings: [] }
    })
    mockReloadWebTools.mockRejectedValue(new Error('运行时未引导'))

    await expect(saveModels({ providerId: 'p1', models: [{ id: 'm1' }] })).resolves.toEqual({ success: true })

    await vi.waitFor(() => {
      expect(mockWriteLog).toHaveBeenCalledWith('warn', 'settings', expect.stringContaining('模型保存后联网搜索工具热重挂失败'))
    })
  })
})

describe('模型清单：已保存模型能力表消毒', () => {
  const listModels = () => getHandler<{ models: Array<Record<string, unknown>> }>(CH().SETTINGS_MODEL_LIST)()

  it('已保存模型的能力表按运行期同一口径消毒：非法键剔除、仅关闭档整表不下发', async () => {
    seedFiles({
      [modelsSuffix()]: {
        providers: [{
          id: 'p1', api: 'openai-completions', models: [
            { id: 'm1', name: '模型一', reasoningEfforts: { off: null, high: 'high', deep: 'max' } },
            { id: 'm2', name: '模型二', reasoningEfforts: { off: 'none' } },
            { id: 'm3', name: '模型三', reasoningEfforts: { high: null } },
          ]
        }]
      }
    })

    const { models } = await listModels()

    expect(models).toEqual([
      { id: 'p1:m1', providerId: 'p1', label: '模型一', name: '模型一', reasoningEfforts: { off: null, high: 'high' } },
      { id: 'p1:m2', providerId: 'p1', label: '模型二', name: '模型二' },
      { id: 'p1:m3', providerId: 'p1', label: '模型三', name: '模型三' },
    ])
  })
})

describe('模型发现：地址与协议守卫', () => {
  const discover = (providerId: string) => getHandler<{ models: unknown[] }>(CH().SETTINGS_MODEL_DISCOVER)({}, { providerId })

  function seedProvider(provider: Record<string, unknown>): void {
    seedFiles({
      [modelsSuffix()]: { providers: [provider] },
      [bindingsSuffix()]: { defaultModelId: null, bindings: [] }
    })
    mockLoadAuthMap.mockResolvedValue({ p1: 'encrypted-key' })
  }

  it('手工改坏的地址（非 URL / 非 http 协议）在 fetch 前抛中文错误，不产生网络副作用', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)

    seedProvider({ id: 'p1', baseUrl: '这不是地址', api: 'openai-completions' })
    await expect(discover('p1')).rejects.toThrow('模型服务地址无效')

    seedProvider({ id: 'p1', baseUrl: 'ftp://files.example', api: 'openai-completions' })
    await expect(discover('p1')).rejects.toThrow('模型服务地址无效')

    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe('模型发现：HTTP 状态中文语义', () => {
  const discover = () => getHandler<unknown>(CH().SETTINGS_MODEL_DISCOVER)({}, { providerId: 'p1' })

  beforeEach(() => {
    seedFiles({
      [modelsSuffix()]: { providers: [{ id: 'p1', baseUrl: 'https://api.example.com', api: 'openai-completions' }] },
      [bindingsSuffix()]: { defaultModelId: null, bindings: [] }
    })
    mockLoadAuthMap.mockResolvedValue({ p1: 'encrypted-key' })
  })

  it('403 / 404 / 429 / 5xx 各有独立中文语义（用户看到问题原因而非裸状态码）', async () => {
    const cases: Array<[number, string]> = [
      [403, '访问被拒绝（HTTP 403）：Key 无权访问该地址，或额度用尽服务停用'],
      [404, '地址无效（HTTP 404）：Base URL 或线协议路径有误，或该网关不提供模型清单端点（可手动填写模型 ID）'],
      [429, '请求被限流（HTTP 429）：稍后重试，或降低发现频率'],
      [503, '模型服务异常（HTTP 503）：供应商侧故障，稍后重试']
    ]
    for (const [status, message] of cases) {
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status })))
      await expect(discover()).rejects.toThrow(message)
    }
  })
})

describe('模型发现：网络失败三分类', () => {
  const discover = () => getHandler<unknown>(CH().SETTINGS_MODEL_DISCOVER)({}, { providerId: 'p1' })

  beforeEach(() => {
    seedFiles({
      [modelsSuffix()]: { providers: [{ id: 'p1', baseUrl: 'https://api.example.com', api: 'openai-completions' }] },
      [bindingsSuffix()]: { defaultModelId: null, bindings: [] }
    })
    mockLoadAuthMap.mockResolvedValue({ p1: 'encrypted-key' })
  })

  it('超时单独提示（与「请求失败」区分，便于用户判断该重试还是改地址）', async () => {
    const timeout = new Error('aborted')
    timeout.name = 'TimeoutError'
    vi.stubGlobal('fetch', vi.fn(async () => { throw timeout }))

    await expect(discover()).rejects.toThrow('模型服务响应超时')
  })

  it('重定向被安全策略拒绝（鉴权头不随行泄露）', async () => {
    const redirect = Object.assign(new TypeError('fetch failed'), { cause: 'redirect mode is set to error' })
    vi.stubGlobal('fetch', vi.fn(async () => { throw redirect }))

    await expect(discover()).rejects.toThrow('模型服务发生了重定向，已出于安全考虑拒绝')
  })

  it('连接类失败透出底层原因（地址可能有效，仅服务未启动）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: new Error('ECONNREFUSED 127.0.0.1:11434') })
    }))

    await expect(discover()).rejects.toThrow('模型服务请求失败：ECONNREFUSED 127.0.0.1:11434')
  })
})

describe('模型发现：响应体受限读取的四类形态', () => {
  const discover = () => getHandler<{ models: Array<Record<string, unknown>> }>(CH().SETTINGS_MODEL_DISCOVER)({}, { providerId: 'p1' })

  beforeEach(() => {
    seedFiles({
      [modelsSuffix()]: { providers: [{ id: 'p1', baseUrl: 'https://api.example.com', api: 'openai-completions' }] },
      [bindingsSuffix()]: { defaultModelId: null, bindings: [] }
    })
    mockLoadAuthMap.mockResolvedValue({ p1: 'encrypted-key' })
  })

  /** 仅 text 读取面（旧运行时 / 测试桩形态）：无 body、无 json */
  function textOnlyResponse(text: string): unknown {
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => text }
  }

  it('text 兜底：合法 JSON 正常解析，非法 JSON 转中文错误', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => textOnlyResponse(JSON.stringify({ data: [{ id: 'm1' }] }))))
    const ok = await discover()
    expect(ok.models).toEqual([expect.objectContaining({ id: 'p1:m1', providerId: 'p1', label: 'm1' })])

    vi.stubGlobal('fetch', vi.fn(async () => textOnlyResponse('<html>gateway error</html>')))
    await expect(discover()).rejects.toThrow('模型服务返回了非 JSON 响应')
  })

  it('text 兜底：响应体超上限时拒绝解析', async () => {
    const huge = `{"data":"${'x'.repeat(C().misc.modelDiscoveryMaxResponseBytes)}"}`
    vi.stubGlobal('fetch', vi.fn(async () => textOnlyResponse(huge)))

    await expect(discover()).rejects.toThrow('模型服务响应体过大，已拒绝解析')
  })

  it('无 body 退化 text 读取面：超上限时拒绝解析', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify({ data: 'x'.repeat(C().misc.modelDiscoveryMaxResponseBytes + 1) })
    })))

    await expect(discover()).rejects.toThrow('模型服务响应体过大，已拒绝解析')
  })

  it('三个读取面皆无时转中文错误（不把内部 TypeError 直达渲染端）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, headers: { get: () => null } })))

    await expect(discover()).rejects.toThrow('模型服务返回了非 JSON 响应')
  })

  it('分块流：逐块累计到上限内正常解析并释放读取锁（空块跳过不计数）', async () => {
    const encoder = new TextEncoder()
    const queue: Array<Uint8Array | undefined> = [undefined, encoder.encode('{"data":[{"id":'), encoder.encode('"m1"}]}')]
    const cancel = vi.fn(async () => undefined)
    const releaseLock = vi.fn()
    const read = vi.fn(async () => (queue.length > 0
      ? { done: false, value: queue.shift() }
      : { done: true, value: undefined }))
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: { getReader: () => ({ read, cancel, releaseLock }) }
    })))

    const result = await discover()

    expect(result.models).toEqual([expect.objectContaining({ id: 'p1:m1' })])
    expect(releaseLock).toHaveBeenCalled()
    expect(cancel).not.toHaveBeenCalled()
  })

  it('分块流：累计超上限时取消读取并拒绝解析（取消本身失败也不改报体积过大）', async () => {
    // 取消读取是尽力而为：其自身失败不得顶替「响应体过大」的判定口径
    const cancel = vi.fn(async () => { throw new Error('取消读取失败') })
    const releaseLock = vi.fn()
    const read = vi.fn(async () => ({ done: false, value: new Uint8Array(C().misc.modelDiscoveryMaxResponseBytes + 1) }))
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: { getReader: () => ({ read, cancel, releaseLock }) }
    })))

    await expect(discover()).rejects.toThrow('模型服务响应体过大，已拒绝解析')
    expect(cancel).toHaveBeenCalled()
    expect(releaseLock).toHaveBeenCalled()
  })

  it('分块流：非 JSON 内容转中文错误', async () => {
    const encoder = new TextEncoder()
    const queue: Array<Uint8Array | undefined> = [encoder.encode('not-json-at-all')]
    const releaseLock = vi.fn()
    const read = vi.fn(async () => (queue.length > 0
      ? { done: false, value: queue.shift() }
      : { done: true, value: undefined }))
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: { getReader: () => ({ read, cancel: vi.fn(async () => undefined), releaseLock }) }
    })))

    await expect(discover()).rejects.toThrow('模型服务返回了非 JSON 响应')
  })
})

describe('模型发现：响应数据形状与元素级过滤', () => {
  const discover = () => getHandler<{ models: Array<Record<string, unknown>> }>(CH().SETTINGS_MODEL_DISCOVER)({}, { providerId: 'p1' })

  function seedProvider(provider: Record<string, unknown>): void {
    seedFiles({
      [modelsSuffix()]: { providers: [provider] },
      [bindingsSuffix()]: { defaultModelId: null, bindings: [] }
    })
    mockLoadAuthMap.mockResolvedValue({ p1: 'encrypted-key' })
  }

  /** 无 body 响应桩（HEAD/204 形态）：仅 text 读取面，走受限读取的 text 退化分支 */
  function jsonResponse(value: unknown): unknown {
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(value) }
  }

  it('响应体不是对象（含 null）时中文拒绝', async () => {
    seedProvider({ id: 'p1', baseUrl: 'https://api.example.com', api: 'openai-completions' })
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(null)))

    await expect(discover()).rejects.toThrow('模型服务返回数据格式无效')
  })

  it('列表键存在但不是数组时中文拒绝（不把字符串当数组遍历）', async () => {
    seedProvider({ id: 'p1', baseUrl: 'https://api.example.com', api: 'openai-completions' })
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ data: 'not-a-list' })))

    await expect(discover()).rejects.toThrow('模型服务返回数据格式无效')
  })

  it('data 里的 null / 原始值 / 缺 id 元素被过滤（外部接口数据是信任边界）', async () => {
    seedProvider({ id: 'p1', baseUrl: 'https://api.example.com', api: 'openai-completions' })
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      data: [null, 0, 'bad', {}, { id: '' }, { id: '   ' }, { id: 'm1' }, { id: 'm2', name: '' }]
    })))

    const result = await discover()

    expect(result.models.map(model => model.id)).toEqual(['p1:m1', 'p1:m2'])
    // name 缺失或空白时 label 回退模型 id
    expect(result.models[1].label).toBe('m2')
  })

  it('google 发现元素缺 name 字段时原样返回并被元素守卫剔除（不凭空造 id）', async () => {
    seedProvider({ id: 'p1', baseUrl: 'https://api.google.example', api: 'google-generative-ai' })
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      models: [{ displayName: '无名模型' }, { name: 'models/gemini-pro', displayName: 'Gemini Pro' }]
    })))

    const result = await discover()

    expect(result.models).toEqual([expect.objectContaining({ id: 'p1:gemini-pro', label: 'Gemini Pro' })])
  })
})

describe('选区快捷操作配置（settings:selection-actions:get / save）', () => {
  const getActions = () => getHandler<{ actions: Array<{ id: string; label: string; prompt: string }> }>(CH().SETTINGS_SELECTION_ACTIONS_GET)()
  const saveActions = (data: unknown) => getHandler<{ success: boolean; actions: Array<{ id: string }> }>(CH().SETTINGS_SELECTION_ACTIONS_SAVE)({}, data)

  it('工作空间未初始化时统一抛错（不得静默回默认造成「可编辑不可保存」死路交互）', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)
    await expect(getActions()).rejects.toThrow('工作空间未初始化')
    await expect(saveActions({ actions: [] })).rejects.toThrow('工作空间未初始化')
  })

  it('读取已配置清单；文件缺失/损坏回退出厂默认', async () => {
    const action = { id: 'a1', label: '缩句', prompt: '先调用 get_selection，再把选中内容缩成一句。' }
    seedFiles({ [selectionSuffix()]: [action] })
    const loaded = await getActions()
    expect(loaded.actions).toEqual([action])

    seedFiles({}) // 文件不存在：readJson 返回 fallback undefined → 归一化回默认
    const fallback = await getActions()
    expect(fallback.actions.length).toBeGreaterThan(0)
    expect(fallback.actions.map(item => item.id)).toEqual(C().selectionActions.defaultActions.map(item => item.id))
  })

  it('保存入参非法时中文拒绝且不落盘', async () => {
    await expect(saveActions(null)).rejects.toThrow('快捷操作参数无效')
    await expect(saveActions({ actions: 'all' })).rejects.toThrow('快捷操作参数无效')
    expect(mockWriteJson).not.toHaveBeenCalled()
  })

  it('保存归一化后落盘并广播（非法项被剔除，空表回退出厂默认）', async () => {
    const valid = { id: 'a1', label: ' 扩写 ', prompt: '先调用 get_selection，再扩写选中内容。' }
    await expect(saveActions({ actions: [valid, { id: 'bad', label: '', prompt: 'x' }] }))
      .resolves.toMatchObject({ success: true, actions: [{ id: 'a1', label: '扩写' }] })

    const written = writtenTo<Array<{ id: string; label: string }>>(selectionSuffix())
    expect(written).toEqual([{ id: 'a1', label: '扩写', prompt: '先调用 get_selection，再扩写选中内容。' }])
    expect(mockWindowManager.broadcastRendererConfigChanged).toHaveBeenCalledWith({ kind: 'selectionActions' })
  })
})

describe('代理快捷建议配置（键域 = 内置 ∪ 已注册自定义代理）', () => {
  const getSuggestions = () => getHandler<{ suggestions: Record<string, Array<{ id: string; text: string }>> }>(CH().SETTINGS_AGENT_SUGGESTIONS_GET)()
  const saveSuggestions = (data: unknown) => getHandler<{ success: boolean; suggestions: Record<string, unknown> }>(CH().SETTINGS_AGENT_SUGGESTIONS_SAVE)({}, data)

  const CUSTOM_ID = 'custom-1'
  const seededEntry = { id: 's1', text: '帮我写本章开场' }

  beforeEach(() => {
    mockListCustomAgents.mockResolvedValue([{ id: CUSTOM_ID }])
  })

  it('读取：内置键恒在，自定义代理键按注册表补齐，已删除代理的残留键不再下发', async () => {
    seedFiles({
      [suggestionsSuffix()]: {
        [CUSTOM_ID]: [seededEntry],
        'ghost-1': [{ id: 'g1', text: '代理已删除的残留建议' }]
      }
    })

    const { suggestions } = await getSuggestions()

    expect(mockListCustomAgents).toHaveBeenCalledWith(INKMIND)
    expect(Object.keys(suggestions)).toEqual([...agentIds(), CUSTOM_ID])
    expect(suggestions[CUSTOM_ID]).toEqual([seededEntry])
    expect(suggestions['ghost-1']).toBeUndefined()
  })

  it('保存入参非法时中文拒绝且不落盘（畸形载荷不得静默回退全默认并覆盖用户配置）', async () => {
    await expect(saveSuggestions(null)).rejects.toThrow('代理快捷建议参数无效')
    await expect(saveSuggestions([seededEntry])).rejects.toThrow('代理快捷建议参数无效')
    await expect(saveSuggestions({ suggestions: [seededEntry] })).rejects.toThrow('代理快捷建议参数无效')
    await expect(saveSuggestions({ suggestions: null })).rejects.toThrow('代理快捷建议参数无效')
    expect(mockWriteJson).not.toHaveBeenCalled()
  })

  it('保存：键域同口径裁剪后落盘并广播', async () => {
    const result = await saveSuggestions({ suggestions: { [CUSTOM_ID]: [seededEntry], 'ghost-1': [{ id: 'g1', text: '残留' }] } })

    expect(result.success).toBe(true)
    const written = writtenTo<Record<string, unknown>>(suggestionsSuffix())
    expect(Object.keys(written ?? {})).toEqual([...agentIds(), CUSTOM_ID])
    expect(written?.[CUSTOM_ID]).toEqual([seededEntry])
    expect(mockWindowManager.broadcastRendererConfigChanged).toHaveBeenCalledWith({ kind: 'agentSuggestions' })
  })
})

describe('三区域字号配置（settings:font-sizes:get / save）', () => {
  const getFontSizes = () => getHandler<{ fontSizes: Record<string, number> }>(CH().SETTINGS_FONT_SIZES_GET)()
  const saveFontSizes = (data: unknown) => getHandler<{ success: boolean; fontSizes: Record<string, number> }>(CH().SETTINGS_FONT_SIZES_SAVE)({}, data)

  it('工作空间未初始化时统一抛错（不静默回默认）', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)
    await expect(getFontSizes()).rejects.toThrow('工作空间未初始化')
    await expect(saveFontSizes({ fontSizes: { sidebar: 14, editor: 14, timeline: 14 } })).rejects.toThrow('工作空间未初始化')
  })

  it('读取：越界钳制、非法值回退出厂默认，缺文件时三键全默认', async () => {
    seedFiles({ [fontSizesSuffix()]: { sidebar: 15, editor: 99999, timeline: 'bad' } })
    const normalized = await getFontSizes()
    expect(normalized.fontSizes).toEqual({
      sidebar: clampFontSize('sidebar', 15),
      editor: clampFontSize('editor', 99999),
      timeline: defaultFontSizes().timeline
    })

    seedFiles({})
    expect((await getFontSizes()).fontSizes).toEqual(defaultFontSizes())
  })

  it('保存入参非法时中文拒绝且不落盘（三键必须齐全，缺失不得被静默回默认覆盖）', async () => {
    await expect(saveFontSizes(null)).rejects.toThrow('字号参数无效')
    await expect(saveFontSizes([1, 2, 3])).rejects.toThrow('字号参数无效')
    await expect(saveFontSizes({})).rejects.toThrow('字号参数无效')
    await expect(saveFontSizes({ fontSizes: 'big' })).rejects.toThrow('字号参数无效')
    await expect(saveFontSizes({ fontSizes: { sidebar: 14, editor: 14 } })).rejects.toThrow('字号参数无效')
    await expect(saveFontSizes({ fontSizes: { sidebar: 14, editor: Number.NaN, timeline: 14 } })).rejects.toThrow('字号参数无效')
    expect(mockWriteJson).not.toHaveBeenCalled()
  })

  it('保存：钳制后落盘三键并广播', async () => {
    const result = await saveFontSizes({ fontSizes: { sidebar: 15, editor: 18, timeline: 13 } })

    expect(result.success).toBe(true)
    expect(result.fontSizes).toEqual({
      sidebar: clampFontSize('sidebar', 15),
      editor: clampFontSize('editor', 18),
      timeline: clampFontSize('timeline', 13)
    })
    expect(writtenTo(fontSizesSuffix())).toEqual(result.fontSizes)
    expect(mockWindowManager.broadcastRendererConfigChanged).toHaveBeenCalledWith({ kind: 'fontSizes' })
  })
})

describe('导出诊断包 IPC（settings:export-diagnostics）', () => {
  type ExportResponse = {
    canceled: boolean
    success?: true
    path?: string
    mode?: 'full' | 'minimal'
    fileCount?: number
    totalBytes?: number
    skippedFiles?: number
  }
  const sender = { id: 1 }
  const invoke = (data?: unknown, event: unknown = { sender }) => {
    const handler = getHandler<ExportResponse>(CH().SETTINGS_EXPORT_DIAGNOSTICS)
    return data === undefined ? handler(event) : handler(event, data)
  }
  const optionsMatcher = () => expect.objectContaining({
    title: '导出诊断包',
    defaultPath: expect.stringMatching(/^InkMind-诊断包-\d{8}-\d{6}\.zip$/),
    filters: [{ name: '墨灵诊断包', extensions: ['zip'] }]
  })

  it('data 缺省或 null 时默认 full；无 parent 走 showSaveDialog(options)，成功返回字段并写日志', async () => {
    mockShowSaveDialog
      .mockResolvedValueOnce({ canceled: false, filePath: '/mock/out/full.zip' })
      .mockResolvedValueOnce({ canceled: false, filePath: '/mock/out/null.zip' })
    mockBuildDiagnosticsArchive.mockResolvedValue({
      fileCount: 9, totalBytes: 9000, skippedFiles: 1, totalEntriesBytes: 700, mode: 'full'
    })

    const omitted = await invoke()
    const nullData = await invoke(null)

    expect(omitted).toEqual({
      canceled: false, success: true, path: '/mock/out/full.zip', mode: 'full', fileCount: 9, totalBytes: 9000, skippedFiles: 1
    })
    expect(nullData).toEqual({
      canceled: false, success: true, path: '/mock/out/null.zip', mode: 'full', fileCount: 9, totalBytes: 9000, skippedFiles: 1
    })
    expect(mockFromWebContents).toHaveBeenCalledWith(sender)
    // 无 parent：dialog.showSaveDialog(options) 单参数重载
    expect(mockShowSaveDialog).toHaveBeenNthCalledWith(1, optionsMatcher())
    expect(mockShowSaveDialog).toHaveBeenNthCalledWith(2, optionsMatcher())
    expect(mockBuildDiagnosticsArchive).toHaveBeenNthCalledWith(1, '/mock/out/full.zip', { mode: 'full' })
    expect(mockBuildDiagnosticsArchive).toHaveBeenNthCalledWith(2, '/mock/out/null.zip', { mode: 'full' })
    expect(mockWriteLog).toHaveBeenCalledWith('info', 'main', expect.stringContaining('诊断包已导出 mode=full files=9 bytes=9000 skipped=1'))
    expect(mockWriteLog).toHaveBeenCalledWith('info', 'main', expect.stringContaining('path=/mock/out/full.zip'))
  }, 60_000)

  it('显式 mode minimal 透传；非法 mode 与非对象 data 抛出校验错误且不弹保存框', async () => {
    mockShowSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: '/mock/out/minimal.zip' })
    mockBuildDiagnosticsArchive.mockResolvedValueOnce({
      fileCount: 3, totalBytes: 300, skippedFiles: 2, totalEntriesBytes: 100, mode: 'minimal'
    })

    const result = await invoke({ mode: 'minimal' })

    expect(result).toEqual({
      canceled: false, success: true, path: '/mock/out/minimal.zip', mode: 'minimal', fileCount: 3, totalBytes: 300, skippedFiles: 2
    })
    expect(mockBuildDiagnosticsArchive).toHaveBeenCalledWith('/mock/out/minimal.zip', { mode: 'minimal' })
    expect(mockWriteLog).toHaveBeenCalledWith('info', 'main', expect.stringContaining('mode=minimal files=3 bytes=300 skipped=2'))

    await expect(invoke({ mode: 'invalid' })).rejects.toMatchObject({ message: '诊断导出参数无效', code: 'EAGENT_CONFIG' })
    await expect(invoke('not-an-object')).rejects.toMatchObject({ message: '诊断导出参数无效', code: 'EAGENT_CONFIG' })
    await expect(invoke([1, 2])).rejects.toMatchObject({ message: '诊断导出参数无效', code: 'EAGENT_CONFIG' })

    // 对象但未携带 mode：回退 full，且前面三次非法入参不得触发保存框/构建
    mockShowSaveDialog.mockResolvedValueOnce({ canceled: true })
    await expect(invoke({})).resolves.toEqual({ canceled: true })
    expect(mockShowSaveDialog).toHaveBeenCalledTimes(2)
    expect(mockBuildDiagnosticsArchive).toHaveBeenCalledTimes(1)
  }, 60_000)

  it('有 parent 且未销毁时带 parent 调用 showSaveDialog；已销毁窗口回退无 parent 重载', async () => {
    const activeParent = { isDestroyed: vi.fn(() => false) }
    const destroyedParent = { isDestroyed: vi.fn(() => true) }
    mockFromWebContents
      .mockReturnValueOnce(activeParent)
      .mockReturnValueOnce(destroyedParent)
    mockShowSaveDialog
      .mockResolvedValueOnce({ canceled: true })
      .mockResolvedValueOnce({ canceled: true })

    await expect(invoke({ mode: 'full' })).resolves.toEqual({ canceled: true })
    await expect(invoke({ mode: 'minimal' })).resolves.toEqual({ canceled: true })

    expect(mockFromWebContents).toHaveBeenNthCalledWith(1, sender)
    expect(mockFromWebContents).toHaveBeenNthCalledWith(2, sender)
    expect(activeParent.isDestroyed).toHaveBeenCalledTimes(1)
    expect(destroyedParent.isDestroyed).toHaveBeenCalledTimes(1)
    expect(mockShowSaveDialog).toHaveBeenNthCalledWith(1, activeParent, optionsMatcher())
    expect(mockShowSaveDialog).toHaveBeenNthCalledWith(2, optionsMatcher())
    expect(mockBuildDiagnosticsArchive).not.toHaveBeenCalled()
  }, 60_000)

  it('用户取消或未选择路径时返回 { canceled: true } 且不构建归档', async () => {
    mockShowSaveDialog
      .mockResolvedValueOnce({ canceled: true })
      .mockResolvedValueOnce({ canceled: false, filePath: '' })

    await expect(invoke({ mode: 'minimal' })).resolves.toEqual({ canceled: true })
    await expect(invoke({ mode: 'minimal' })).resolves.toEqual({ canceled: true })
    expect(mockBuildDiagnosticsArchive).not.toHaveBeenCalled()
    expect(mockWriteLog).not.toHaveBeenCalled()
  }, 60_000)
})
