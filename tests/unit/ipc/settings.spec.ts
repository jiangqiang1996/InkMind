/**
 * 07-settings IPC 处理器单元测试
 *
 * 覆盖：
 * - 辅助函数：invalidSettingsInput, requireRecord, requireString, validateProvider, normalizeModelId, validateMigrationPath
 * - 出厂代理绑定：defaultAgentBindings()
 * - 本文件覆盖的 settings IPC 处理器（代理配置/template 等其余处理器由 settings-prompts.spec.ts 与集成测试覆盖）
 * - 错误路径：缺少 root、无效参数
 *
 * 审阅/提案车道与按代理的路径权限矩阵已整体退役：permission:* / tool-matrix / capabilities 三族频道
 * 不再存在，文件权限统一为「会话 cwd 围栏 + 用户选择票据」（agent/task-read-grant.ts）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// handler 返回类型不统一（各 IPC 结构不同），测试中按需断言，故保留 any
const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => any>())

const { mockShellOpenPath, mockWriteLog } = vi.hoisted(() => ({
  mockShellOpenPath: vi.fn(),
  mockWriteLog: vi.fn(),
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    })
  },
  app: { getPath: vi.fn(() => join(tmpdir(), 'inkmind-settings-user-data')) },
  shell: { openPath: mockShellOpenPath }
}))

vi.mock('../../../src/main/logger.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/main/logger.js')>(),
  writeLog: mockWriteLog,
}))

const { mockGetWorkspaceRoot, mockReadAppConfig, mockReadAppConfigStrict, mockMigrateWorkspace, mockGetAppConfigDir } = vi.hoisted(() => ({
  mockGetWorkspaceRoot: vi.fn(),
  mockReadAppConfig: vi.fn(),
  mockReadAppConfigStrict: vi.fn(),
  mockMigrateWorkspace: vi.fn(),
  mockGetAppConfigDir: vi.fn()
}))

// settings.ts 的迁移入口走严格读取 readAppConfigStrict（读-改-写路径，损坏/瞬时失败必须抛错）；
// readAppConfig（宽容版）仍由 theme.ts 只读路径导入，两者均需提供
vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot,
  readAppConfig: mockReadAppConfig,
  readAppConfigStrict: mockReadAppConfigStrict,
  migrateWorkspace: mockMigrateWorkspace,
  getAppConfigDir: mockGetAppConfigDir,
  // app-config 的工作空间覆盖读取需要该路径：返回不存在的临时文件 → 无覆盖，回退出厂常量
  getAppConfigPath: () => join(tmpdir(), 'inkmind-settings-spec-config.json')
}))

const { mockSafeStorageHelper } = vi.hoisted(() => ({
  mockSafeStorageHelper: {
    isAvailable: vi.fn(),
    encrypt: vi.fn(),
    decrypt: vi.fn()
  }
}))

vi.mock('../../../src/main/safe-storage.js', () => ({
  SafeStorageHelper: mockSafeStorageHelper
}))

const { mockReadJson, mockWriteJson, mockWriteTextAtomically } = vi.hoisted(() => ({
  mockReadJson: vi.fn(),
  mockWriteJson: vi.fn(),
  // workspace-seed（reseedAgentConfig）与 ipc/settings.ts 的 instructions 落盘都直调 writeTextAtomically，
  // 缺该导出时出厂文件复制整体失败（agent:reset-defaults 用例落盘断言落空）。代理为真实 fs 实现，
  // 使「不经 mockWriteJson 的直写路径」在断言端仍可落盘核查。
  mockWriteTextAtomically: vi.fn(async (filePath: string, content: string) => {
    // vi.hoisted 工厂在模块 import 求值前执行，闭包内不可直接引用顶层 import 绑定
    const { mkdir: mkdirReal } = await import('node:fs/promises')
    const { dirname: dirnameOf } = await import('node:path')
    await mkdirReal(dirnameOf(filePath), { recursive: true })
    const { writeFile: writeFileReal } = await import('node:fs/promises')
    await writeFileReal(filePath, content, 'utf-8')
  })
}))

vi.mock('../../../src/main/fs/json-ops.js', () => ({
  readJson: mockReadJson,
  writeJson: mockWriteJson,
  writeTextAtomically: mockWriteTextAtomically
}))

// node:fs/promises 部分拦截：仅用于控制 model-bindings.json 的磁盘现状（严格读路径），其余调用透传真实实现
const fsState = vi.hoisted(() => ({ readFile: null as unknown as typeof import('node:fs/promises').readFile }))
const { mockReadFile } = vi.hoisted(() => ({ mockReadFile: vi.fn() }))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  fsState.readFile = actual.readFile
  mockReadFile.mockImplementation(((...args: unknown[]) => (actual.readFile as (...a: unknown[]) => Promise<unknown>)(...args)) as never)
  return { ...actual, readFile: mockReadFile }
})

const { mockReloadWebTools, mockTestModelConnection } = vi.hoisted(() => ({
  mockReloadWebTools: vi.fn(),
  mockTestModelConnection: vi.fn(),
}))

vi.mock('../../../src/main/agent/dsh-runtime.js', () => ({
  reloadWebTools: mockReloadWebTools,
  releaseDshRuntimeForWorkspaceChange: vi.fn(async () => {}),
  testModelConnection: mockTestModelConnection,
}))

// 官方目录供应商：单测用可控小目录（真实 pi-ai 全量目录的映射由 provider-catalog.spec.ts 钉住），
// 覆盖 key-only / key 可留空 / 仅 OAuth / 必填端点 / 环境字段五类形态
const { mockCatalogState } = vi.hoisted(() => ({
  mockCatalogState: {
    providers: [
      {
        id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1',
        models: [
          { id: 'or-1', name: 'OR One', api: 'openai-completions', reasoning: true, contextWindow: 200000, maxTokens: 32000, reasoningEfforts: { off: null, high: 'high' } },
          { id: 'or-2', name: 'OR Two', api: 'openai-completions', reasoning: false, contextWindow: 100000, maxTokens: 8000 },
        ],
        keySupported: true, oauthSupported: true, keyOptional: false, requiresBaseUrl: false,
        envFields: [], helpUrl: 'https://openrouter.ai/keys',
      },
      {
        id: 'amazon-bedrock', name: 'Amazon Bedrock',
        models: [{ id: 'br-1', name: 'BR One', api: 'bedrock-converse-stream', reasoning: false, contextWindow: 200000, maxTokens: 4096 }],
        keySupported: true, oauthSupported: false, keyOptional: true, requiresBaseUrl: false, envFields: [],
      },
      {
        id: 'openai-codex', name: 'OpenAI Codex',
        models: [{ id: 'cx-1', name: 'Codex', api: 'openai-codex-responses', reasoning: true, contextWindow: 400000, maxTokens: 128000, reasoningEfforts: { off: null } }],
        keySupported: false, oauthSupported: true, keyOptional: true, requiresBaseUrl: false, envFields: [],
      },
      {
        id: 'azure-openai-responses', name: 'Azure OpenAI',
        models: [{ id: 'az-1', name: 'AZ', api: 'azure-openai-responses', reasoning: false, contextWindow: 100000, maxTokens: 4096 }],
        keySupported: true, oauthSupported: false, keyOptional: false, requiresBaseUrl: true, envFields: [],
      },
      {
        id: 'cloudflare-ai-gateway', name: 'Cloudflare AI Gateway',
        models: [{ id: 'cf-1', name: 'CF', api: 'openai-completions', reasoning: false, contextWindow: 100000, maxTokens: 4096 }],
        keySupported: true, oauthSupported: false, keyOptional: false, requiresBaseUrl: false,
        envFields: [{ name: 'CLOUDFLARE_ACCOUNT_ID', label: '账户 ID' }, { name: 'CLOUDFLARE_GATEWAY_ID', label: '网关 ID' }],
      },
      {
        id: 'vertex-ai', name: 'Vertex AI',
        models: [],
        keySupported: true, oauthSupported: false, keyOptional: true, requiresBaseUrl: false, envFields: [],
      },
    ],
  },
}))
vi.mock('../../../src/main/agent/provider-catalog.js', () => ({
  listCatalogProviders: () => mockCatalogState.providers,
  getCatalogProvider: (id: string) => mockCatalogState.providers.find(provider => provider.id === id),
  catalogModelIds: (id: string) => new Set((mockCatalogState.providers.find(provider => provider.id === id)?.models ?? []).map(model => model.id)),
  // 与真实模块同判据：Key 通道齐备且带模型（仅 OAuth / 零模型条目不可选）
  catalogProviderSelectable: (provider: { keySupported: boolean; models: unknown[] }) => provider.keySupported && provider.models.length > 0,
}))
// Import after mocks
import { registerSettingsIpc, defaultAgentBindings } from '../../../src/main/ipc/settings.js'
import { C } from '../../../src/shared/app-config.js'
import type { WindowManager } from '../../../src/main/window-manager'
import { resolveBundledDefaultsDir } from '../../../src/main/fs/builtin-defaults.js'

const mockListWebContentsSend = vi.fn()
const mockWindowManager = {
  closeNovelWindow: vi.fn(),
  // 迁移路径：getWebContents 返回 null（窗口未打开）时兜底走 closeNovelWindow
  getWebContents: vi.fn(() => null),
  getListWebContents: vi.fn(() => ({ send: mockListWebContentsSend })),
  broadcastRendererConfigChanged: vi.fn(),
} as unknown as WindowManager

function getHandler(channel: string) {
  const h = handlers.get(channel)
  if (!h) throw new Error(`Handler not found for channel: ${channel}`)
  return h
}

/** 设定 model-bindings.json 的磁盘现状（null = 文件缺失，string = 原样内容）：binding:save 走严格读，不再经宽容 readJson */
function stubBindingDisk(current: Record<string, unknown> | string | null) {
  mockReadFile.mockImplementation((async (filePath: unknown, ...args: unknown[]) => {
    if (typeof filePath === 'string' && filePath.replace(/\\/g, '/').endsWith(C().paths.modelBindingsFile)) {
      if (current === null) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return typeof current === 'string' ? current : JSON.stringify(current)
    }
    return (fsState.readFile as (...a: unknown[]) => Promise<unknown>)(filePath, ...args)
  }) as never)
}

// 两个顶层 describe 共用的重置与注册样板（原为两份逐字重复，收敛于此）
function resetAndRegister() {
  handlers.clear()
  vi.clearAllMocks()
  // 重置 readJson/writeJson 的 once 队列与基础实现，避免跨用例泄漏造成执行顺序依赖
  mockReadJson.mockReset()
  mockWriteJson.mockReset()
  mockWriteTextAtomically.mockClear()
  mockReadJson.mockResolvedValue({})
  mockWriteJson.mockResolvedValue(undefined)
  mockWriteTextAtomically.mockClear()
  mockReloadWebTools.mockReset()
  mockReloadWebTools.mockResolvedValue(undefined)
  mockReadFile.mockImplementation(((...args: unknown[]) => (fsState.readFile as (...a: unknown[]) => Promise<unknown>)(...args)) as never)
  mockGetWorkspaceRoot.mockResolvedValue('/mock/root')
  mockGetAppConfigDir.mockReturnValue(join(tmpdir(), 'inkmind-unit-cfg'))
  mockSafeStorageHelper.isAvailable.mockReturnValue(true)
  mockSafeStorageHelper.encrypt.mockReturnValue('encrypted-key')
  mockListWebContentsSend.mockReset()
  registerSettingsIpc(mockWindowManager)
}

describe('settings helper functions', () => {
  beforeEach(resetAndRegister)

  describe('requireRecord', () => {
    it('应该拒绝 null', async () => {
      // 探针走 provider:delete：入参校验前只有 readModelsFile/loadAuthMap（mockReadJson 已兜底 {}）
      const handler = getHandler('settings:provider:delete')
      await expect(handler({}, null)).rejects.toThrow('供应商删除参数无效')
    })

    it('应该拒绝数组', async () => {
      const handler = getHandler('settings:provider:delete')
      await expect(handler({}, [])).rejects.toThrow('供应商删除参数无效')
    })

    it('应该拒绝原始类型', async () => {
      const handler = getHandler('settings:provider:delete')
      await expect(handler({}, 'string')).rejects.toThrow('供应商删除参数无效')
    })
  })

  describe('requireString', () => {
    it('应该拒绝空字符串', async () => {
      const handler = getHandler('settings:provider:delete')
      await expect(handler({}, { id: '' })).rejects.toThrow('供应商删除参数无效')
    })

    it('应该拒绝空白字符串', async () => {
      const handler = getHandler('settings:provider:delete')
      await expect(handler({}, { id: '   ' })).rejects.toThrow('供应商删除参数无效')
    })

    it('应该接受有效字符串', async () => {
      // 有效 id 通过 requireString 后走「供应商不存在」分支：证明守卫放行而非误拒
      const handler = getHandler('settings:provider:delete')
      await expect(handler({}, { id: 'provider-1' })).rejects.toThrow('供应商不存在')
    })
  })

  describe('validateProvider', () => {
    it('创建模式缺少 name 时抛出异常', async () => {
      mockReadJson.mockResolvedValue({ providers: [] })
      const handler = getHandler('settings:provider:save')
      await expect(handler({}, { name: '' })).rejects.toThrow('请输入供应商名称')
    })

    it('创建模式不携带 apiKey（免密端点）：成功落盘且不写密文', async () => {
      mockReadJson
        .mockResolvedValueOnce({ providers: [] })
        .mockResolvedValueOnce({})
      const handler = getHandler('settings:provider:save')
      const result = await handler({}, { name: 'test', apiKey: '', baseUrl: 'https://api.example.com', api: 'openai-completions' })
      expect(result.success).toBe(true)
      expect(mockSafeStorageHelper.encrypt).not.toHaveBeenCalled()
    })

    it('baseUrl 非法时抛出异常', async () => {
      const handler = getHandler('settings:provider:save')
      await expect(handler({}, { name: 'test', apiKey: 'key123', baseUrl: 'invalid-url' })).rejects.toThrow('请输入合法 URL')
    })

    it('缺少 baseUrl 时抛出异常', async () => {
      const handler = getHandler('settings:provider:save')
      await expect(handler({}, { name: 'test', apiKey: 'key123' })).rejects.toThrow('请输入 Base URL')
    })

    it('API 类型无效时抛出异常', async () => {
      const handler = getHandler('settings:provider:save')
      await expect(handler({}, {
        name: 'test', apiKey: 'key123',
        baseUrl: 'https://api.example.com',
        api: 'invalid-api-type'
      })).rejects.toThrow('API 类型无效')
    })

    it('Gemini 兼容协议（google-generative-ai）在 apiTypes 白名单内可保存', async () => {
      mockReadJson
        .mockResolvedValueOnce({ providers: [] })
        .mockResolvedValueOnce({})
      const result = await getHandler('settings:provider:save')({}, {
        name: 'Gemini 网关', apiKey: 'key123', baseUrl: 'https://gemini.example', api: 'google-generative-ai'
      })
      expect(result.success).toBe(true)
    })

    it('headers 非对象时抛出异常', async () => {
      const handler = getHandler('settings:provider:save')
      await expect(handler({}, {
        name: 'test', apiKey: 'key123',
        baseUrl: 'https://api.example.com',
        api: 'openai-completions',
        headers: 'not-an-object'
      })).rejects.toThrow('headers 必须是值全为字符串的对象')
    })

    it('baseUrl 非字符串时抛出异常', async () => {
      const handler = getHandler('settings:provider:save')
      await expect(handler({}, { name: 'test', apiKey: 'key123', baseUrl: 123 })).rejects.toThrow('请输入 Base URL')
    })

    it('baseUrl 非 http 协议时抛出异常', async () => {
      const handler = getHandler('settings:provider:save')
      await expect(handler({}, { name: 'test', apiKey: 'key123', baseUrl: 'ftp://example.com' })).rejects.toThrow('请输入合法 URL')
    })

    it('编辑模式不需要 apiKey', async () => {
      mockReadJson.mockResolvedValue({ providers: [{ id: 'provider-1', name: 'old', baseUrl: 'https://old.com', api: 'openai-completions' }] })
      const handler = getHandler('settings:provider:save')
      const result = await handler({}, {
        id: 'provider-1', name: 'updated', baseUrl: 'https://api.example.com', api: 'openai-completions'
      })
      expect(result.success).toBe(true)
    })

    it('headers 值含非字符串时抛出异常', async () => {
      const handler = getHandler('settings:provider:save')
      await expect(handler({}, {
        name: 'test', apiKey: 'key123',
        baseUrl: 'https://api.example.com',
        api: 'openai-completions',
        headers: { 'X-Key': 42 }
      })).rejects.toThrow('headers 必须是值全为字符串的对象')
    })

    it('compat 非对象时抛出异常', async () => {
      const handler = getHandler('settings:provider:save')
      await expect(handler({}, {
        name: 'test', apiKey: 'key123',
        baseUrl: 'https://api.example.com',
        api: 'openai-completions',
        compat: 'thinking'
      })).rejects.toThrow('compat 必须是 JSON 对象')
    })

    it('modelOverrides 值非对象时抛出异常', async () => {
      const handler = getHandler('settings:provider:save')
      await expect(handler({}, {
        name: 'test', apiKey: 'key123',
        baseUrl: 'https://api.example.com',
        api: 'openai-completions',
        modelOverrides: { 'm1': 4096 }
      })).rejects.toThrow('modelOverrides 必须是')
    })

    it('modelOverrides 容量字段非正整数时抛出异常', async () => {
      const handler = getHandler('settings:provider:save')
      // 0/小数无 token 容量语义：主进程口径在渲染侧「必须是数字」之上收紧为正整数
      for (const bad of [0, -1, 1.5, '4096']) {
        await expect(handler({}, {
          name: 'test', apiKey: 'key123',
          baseUrl: 'https://api.example.com',
          api: 'openai-completions',
          modelOverrides: { m1: { contextWindow: bad } }
        })).rejects.toThrow('maxTokens/contextWindow 必须是正整数')
      }
    })

    it('modelOverrides 容量字段为正整数时放行', async () => {
      mockReadJson.mockResolvedValue({ providers: [] })
      const handler = getHandler('settings:provider:save')
      const result = await handler({}, {
        name: 'test', apiKey: 'key123',
        baseUrl: 'https://api.example.com',
        api: 'openai-completions',
        modelOverrides: { m1: { contextWindow: 200000, maxTokens: 4096 } }
      })
      expect(result.success).toBe(true)
    })
  })

  describe('normalizeModelId', () => {
    it('应该去掉 providerId 前缀', async () => {
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'provider-1', models: [] }] })
        .mockResolvedValueOnce({ defaultModelId: null, bindings: [] })
      const handler = getHandler('settings:model:save')
      const result = await handler({}, {
        providerId: 'provider-1',
        models: [{ id: 'provider-1:gpt-4' }],
        replace: true
      })
      expect(result.success).toBe(true)
      // 钉住归一化行为本身：写入 models.json 的 id 必须已剥离 provider 前缀，
      // 播种的 defaultModelId 必须为「providerId:归一后 id」
      const modelsArg = mockWriteJson.mock.calls.find((c: unknown[]) => String(c[0]).endsWith('models.json'))?.[1] as { providers: Array<{ models: Array<{ id: string }> }> } | undefined
      expect(modelsArg?.providers[0].models[0].id).toBe('gpt-4')
      const bindingsArg = mockWriteJson.mock.calls.find((c: unknown[]) => String(c[0]).endsWith('model-bindings.json'))?.[1] as { defaultModelId: string } | undefined
      expect(bindingsArg?.defaultModelId).toBe('provider-1:gpt-4')
    })

    it('空模型 ID 时抛出异常', async () => {
      mockReadJson.mockResolvedValue({ providers: [{ id: 'provider-1', models: [] }] })
      const handler = getHandler('settings:model:save')
      await expect(handler({}, {
        providerId: 'provider-1',
        models: [{ id: '' }],
        replace: true
      })).rejects.toThrow('请输入模型 ID')
    })

    it('模型 ID 段内含冒号可保存（网关模型名形态）', async () => {
      // 真实场景：OpenCode 网关 /models 返回 `commandcode/recursive/flint-v1.0:free`。
      // 引用按首个冒号切分 provider/model，模型段内的冒号不构成歧义，必须能落盘。
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'provider-1', models: [] }] })
        .mockResolvedValueOnce({ defaultModelId: null, bindings: [] })
      const handler = getHandler('settings:model:save')
      const result = await handler({}, {
        providerId: 'provider-1',
        models: [{ id: 'provider-1:commandcode/recursive/flint-v1.0:free' }],
        replace: true
      })
      expect(result.success).toBe(true)
      const modelsArg = mockWriteJson.mock.calls.find((c: unknown[]) => String(c[0]).endsWith('models.json'))?.[1] as { providers: Array<{ models: Array<{ id: string }> }> } | undefined
      expect(modelsArg?.providers[0].models[0].id).toBe('commandcode/recursive/flint-v1.0:free')
      const bindingsArg = mockWriteJson.mock.calls.find((c: unknown[]) => String(c[0]).endsWith('model-bindings.json'))?.[1] as { defaultModelId: string } | undefined
      expect(bindingsArg?.defaultModelId).toBe('provider-1:commandcode/recursive/flint-v1.0:free')
    })

    it('首/尾冒号的模型 ID 仍拒绝（会切出空模型段）', async () => {
      const handler = getHandler('settings:model:save')
      for (const id of ['provider-1::free', 'provider-1:abc:']) {
        mockReadJson.mockResolvedValue({ providers: [{ id: 'provider-1', models: [] }] })
        await expect(handler({}, { providerId: 'provider-1', models: [{ id }], replace: true }))
          .rejects.toThrow('请输入模型 ID')
      }
    })
  })

  describe('validateMigrationPath', () => {
    it('拒绝路径遍历', async () => {
      const handler = getHandler('settings:workspace:migrate')
      await expect(handler({}, { toPath: '../outside' })).rejects.toThrow('工作空间迁移路径不得包含路径遍历')
    })

    it('拒绝空路径', async () => {
      const handler = getHandler('settings:workspace:migrate')
      await expect(handler({}, { toPath: '' })).rejects.toThrow('工作空间迁移参数无效')
    })

    it('拒绝 NUL 字节（requireString 入口即拒，validation.ts 同口径）', async () => {
      const handler = getHandler('settings:workspace:migrate')
      await expect(handler({}, { toPath: 'path\0evil' })).rejects.toThrow('工作空间迁移参数无效')
    })
  })

  describe('出厂目录清单（真源 constants.designCatalog 顶层节点）', () => {
    it('目录树八项齐备（顶层节点名 + 尾斜杠即顶级目录名集合；剧本轨为第八项）', () => {
      const topLevel = C().designCatalog.map(node => `${node.name}/`).sort()
      expect(topLevel).toEqual(expect.arrayContaining(['设计/', '总纲/', '卷纲/', '章纲/', '正文/', '资料库/', '伏笔/']))
      expect(topLevel).toHaveLength(7)
    })
  })
})

describe('settings:global:save MCP 校验', () => {
  beforeEach(resetAndRegister)

  it('非法 JSON 时拒绝落盘', async () => {
    const handler = getHandler('settings:global:save')
    await expect(handler({}, { mcp: '{ broken' })).rejects.toThrow('MCP 配置不是合法 JSON')
  })

  it('缺少 servers 字段时拒绝落盘', async () => {
    const handler = getHandler('settings:global:save')
    await expect(handler({}, { mcp: '{"foo":1}' })).rejects.toThrow('MCP 配置缺少 servers 字段')
  })

  it('servers 非对象时拒绝落盘', async () => {
    const handler = getHandler('settings:global:save')
    await expect(handler({}, { mcp: '{"servers":[]}' })).rejects.toThrow('MCP 配置 servers 必须是对象')
  })

  it('条目缺 command 时点名拒绝（parseMcpConfig 会静默剔除，保存入口不得放行）', async () => {
    const handler = getHandler('settings:global:save')
    await expect(handler({}, { mcp: '{"servers":{"fetch":{"args":["-y"]},"ok":{"command":"npx"}}}' }))
      .rejects.toThrow('MCP 服务器 fetch 配置无效')
  })

  it('条目为非对象时点名拒绝', async () => {
    const handler = getHandler('settings:global:save')
    await expect(handler({}, { mcp: '{"servers":{"fetch":"npx mcp-fetch"}}' }))
      .rejects.toThrow('MCP 服务器 fetch 配置无效')
  })
})

describe('registerSettingsIpc', () => {
  beforeEach(resetAndRegister)

  describe('settings:provider:list', () => {
    // 不变式：工作空间未初始化时统一抛「工作空间未初始化」（与 permission:get 同口径），
    // 静默空列表会让渲染端落入误导性的「暂无供应商」空态
    it('root 为 null 时抛出工作空间未初始化', async () => {
      mockGetWorkspaceRoot.mockResolvedValue(null)
      const handler = getHandler('settings:provider:list')
      await expect(handler()).rejects.toThrow('工作空间未初始化')
    })

    it('返回供应商列表含 hasApiKey 标记', async () => {
      // 读取顺序：models.json → local/auth.json（旧 auth.json 不存在时经 existsSync 直接跳过）
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', name: 'Test', baseUrl: 'https://test.com' }] })
        .mockResolvedValueOnce({ p1: 'encrypted-key' })
      const handler = getHandler('settings:provider:list')
      const result = await handler()
      expect(result[0]).toEqual({ id: 'p1', name: 'Test', baseUrl: 'https://test.com', hasApiKey: true })
      expect(result).toHaveLength(1)
    })

    it('无 API Key 时 hasApiKey 为 false', async () => {
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', name: 'Test', baseUrl: 'https://test.com' }] })
        .mockResolvedValueOnce({})
      const handler = getHandler('settings:provider:list')
      const result = await handler()
      expect(result[0].hasApiKey).toBe(false)
    })
  })

  describe('settings:provider:save', () => {
    it('root 为 null 时抛出异常', async () => {
      mockGetWorkspaceRoot.mockResolvedValue(null)
      const handler = getHandler('settings:provider:save')
      // 入参纯校验在锁外先行，工作空间守卫只在锁内触发：给合法入参才抵达守卫
      await expect(handler({}, {
        name: 'New Provider', apiKey: 'key123', baseUrl: 'https://api.new.com', api: 'openai-completions'
      })).rejects.toThrow('工作空间未初始化')
    })

    it('无效参数时抛出异常', async () => {
      const handler = getHandler('settings:provider:save')
      await expect(handler({}, null)).rejects.toThrow('供应商参数无效')
    })

    it('创建新供应商', async () => {
      // provider:save 仅 2 次 readJson（models.json → local/auth.json；legacy 路径 existsSync 为假直接返回）
      mockReadJson
        .mockResolvedValueOnce({ providers: [] })
        .mockResolvedValueOnce({})
      const handler = getHandler('settings:provider:save')
      const result = await handler({}, {
        name: 'New Provider', apiKey: 'key123', baseUrl: 'https://api.new.com', api: 'openai-completions'
      })
      expect(result.success).toBe(true)
      // id 生成规则：provider-${Date.now()}-${randomUUID().slice(0,8)}（同毫秒并发创建不碰撞）
      expect(result.id).toMatch(/^provider-\d+-[0-9a-f]{8}$/)
      expect(mockSafeStorageHelper.encrypt).toHaveBeenCalledWith('key123')
      expect(mockWriteJson).toHaveBeenCalledTimes(2)
    })

    it('编辑已有供应商', async () => {
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', name: 'Old', baseUrl: 'https://old.com', api: 'openai-completions' }] })
        .mockResolvedValueOnce({})
      const handler = getHandler('settings:provider:save')
      const result = await handler({}, {
        id: 'p1', name: 'Updated', baseUrl: 'https://api.new.com', api: 'openai-completions'
      })
      expect(result.success).toBe(true)
      expect(result.id).toBe('p1')
    })

    it('编辑不存在的供应商时抛出异常', async () => {
      mockReadJson
        .mockResolvedValueOnce({ providers: [] })
        .mockResolvedValueOnce({})
      const handler = getHandler('settings:provider:save')
      await expect(handler({}, {
        id: 'nonexistent', name: 'Updated', baseUrl: 'https://api.new.com', api: 'openai-completions'
      })).rejects.toThrow('供应商不存在')
    })

    it('API Key 加密前去除首尾空白', async () => {
      mockReadJson
        .mockResolvedValueOnce({ providers: [] })
        .mockResolvedValueOnce({})
      const handler = getHandler('settings:provider:save')
      await handler({}, {
        name: 'New Provider', apiKey: '  key123  ', baseUrl: 'https://api.new.com', api: 'openai-completions'
      })
      expect(mockSafeStorageHelper.encrypt).toHaveBeenCalledWith('key123')
    })

    it('编辑模式空白 API Key 不覆盖既有凭证', async () => {
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', name: 'Old', baseUrl: 'https://old.com', api: 'openai-completions' }] })
        .mockResolvedValueOnce({ p1: 'old-encrypted' })
      const handler = getHandler('settings:provider:save')
      const result = await handler({}, {
        id: 'p1', name: 'Updated', baseUrl: 'https://api.new.com', api: 'openai-completions', apiKey: '   '
      })
      expect(result.success).toBe(true)
      expect(mockSafeStorageHelper.encrypt).not.toHaveBeenCalled()
      const authCall = mockWriteJson.mock.calls.find((call: unknown[]) => String(call[0]).replace(/\\/g, '/').endsWith('local/auth.json'))
      expect(authCall?.[1]).toEqual({ p1: 'old-encrypted' })
    })
  })

  describe('settings:provider:delete', () => {
    it('root 为 null 时抛出异常', async () => {
      mockGetWorkspaceRoot.mockResolvedValue(null)
      const handler = getHandler('settings:provider:delete')
      await expect(handler({}, { id: 'provider-1' })).rejects.toThrow('工作空间未初始化')
    })
  })

  describe('settings:model:list', () => {
    it('root 为 null 时抛出工作空间未初始化', async () => {
      mockGetWorkspaceRoot.mockResolvedValue(null)
      const handler = getHandler('settings:model:list')
      await expect(handler()).rejects.toThrow('工作空间未初始化')
    })

    it('返回所有供应商的模型列表', async () => {
      mockReadJson.mockResolvedValue({
        providers: [
          { id: 'p1', models: [{ id: 'm1', name: 'Model 1' }] },
          { id: 'p2', models: [{ id: 'm2' }] }
        ]
      })
      const handler = getHandler('settings:model:list')
      const result = await handler()
      expect(result.models).toHaveLength(2)
      expect(result.models[0].id).toBe('p1:m1')
      expect(result.models[0].providerId).toBe('p1')
      expect(result.models[0].label).toBe('Model 1')
      expect(result.models[1].label).toBe('m2')
    })

    it('models 数组中的 null/原始值损坏元素被过滤', async () => {
      mockReadJson.mockResolvedValue({
        providers: [{ id: 'p1', models: [null, 'bad', { id: 'm1' }] }]
      })
      const handler = getHandler('settings:model:list')
      const result = await handler()
      expect(result.models).toHaveLength(1)
      expect(result.models[0].id).toBe('p1:m1')
    })

    it('停用供应商（enabled=false）的模型整组缺席；目录条目停用同样缺席', async () => {
      mockReadJson.mockResolvedValue({
        providers: [
          { id: 'p1', models: [{ id: 'm1' }] },
          { id: 'p2', enabled: false, models: [{ id: 'm2' }] },
          { id: 'openrouter', catalog: true, enabled: false },
        ]
      })
      const handler = getHandler('settings:model:list')
      const result = await handler()
      expect(result.models).toHaveLength(1)
      expect(result.models[0].id).toBe('p1:m1')
    })
  })

  describe('settings:model:test', () => {
    it('成功：调用运行时最小请求，结果写入本次运行期状态并由 MODEL_LIST 下发绿点', async () => {
      mockReadJson.mockResolvedValue({
        providers: [{ id: 'test-provider', models: [{ id: 'm1', name: 'M1' }, { id: 'm2', name: 'M2' }] }]
      })
      mockTestModelConnection.mockResolvedValue('pong')
      const handler = getHandler('settings:model:test')
      const result = await handler({}, { providerId: 'test-provider', modelId: 'test-provider:m1' })
      expect(result).toEqual({ success: true, text: 'pong' })
      expect(mockTestModelConnection).toHaveBeenCalledWith(join('/mock/root', '.inkmind'), 'test-provider', 'test-provider:m1')

      const list = await getHandler('settings:model:list')()
      expect(list.models.find((model: { id: string }) => model.id === 'test-provider:m1')).toMatchObject({ testStatus: 'passed' })
    })

    it('失败：中文原因回执并写入红点；MODEL_LIST 带 testReason', async () => {
      mockReadJson.mockResolvedValue({
        providers: [{ id: 'test-provider', models: [{ id: 'm2', name: 'M2' }] }]
      })
      mockTestModelConnection.mockRejectedValue(new Error('HTTP 401：API Key 无效'))
      const result = await getHandler('settings:model:test')({}, { providerId: 'test-provider', modelId: 'test-provider:m2' })
      expect(result).toEqual({ success: false, reason: 'HTTP 401：API Key 无效' })
      expect(mockWriteLog).toHaveBeenCalledWith('warn', 'settings', expect.stringContaining('模型测试失败'))

      const list = await getHandler('settings:model:list')()
      expect(list.models.find((model: { id: string }) => model.id === 'test-provider:m2')).toMatchObject({
        testStatus: 'failed',
        testReason: 'HTTP 401：API Key 无效',
      })
    })

    it('参数缺失：按设置域错误拒绝（providerId/modelId 必填）', async () => {
      const handler = getHandler('settings:model:test')
      await expect(handler({}, { providerId: 'test-provider' })).rejects.toThrow('模型测试参数无效')
      await expect(handler({}, {})).rejects.toThrow('模型测试参数无效')
    })
  })

  describe('settings:provider-enabled:set', () => {
    it('停用与启用往返写盘（缺省启用：启用方向清掉字段）', async () => {
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', name: 'P1', enabled: false }] })
      const handler = getHandler('settings:provider-enabled:set')
      const result = await handler({}, { id: 'p1', enabled: true })
      expect(result).toEqual({ success: true, enabled: true })
      expect(mockWriteJson).toHaveBeenCalledTimes(1)
      const [, written] = mockWriteJson.mock.calls[0]!
      expect(written.providers[0]).not.toHaveProperty('enabled')

      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', name: 'P1' }] })
      await handler({}, { id: 'p1', enabled: false })
      const [, written2] = mockWriteJson.mock.calls[1]!
      expect(written2.providers[0].enabled).toBe(false)
    })

    it('同值重复开关：幂等不写盘', async () => {
      mockReadJson.mockResolvedValueOnce({ providers: [{ id: 'p1', name: 'P1' }] })
      const handler = getHandler('settings:provider-enabled:set')
      const result = await handler({}, { id: 'p1', enabled: true })
      expect(result).toEqual({ success: true, enabled: true })
      expect(mockWriteJson).not.toHaveBeenCalled()
    })

    it('未知供应商拒绝', async () => {
      mockReadJson.mockResolvedValueOnce({ providers: [] })
      const handler = getHandler('settings:provider-enabled:set')
      await expect(handler({}, { id: 'nope', enabled: false })).rejects.toThrow('供应商不存在')
    })

    it('enabled 非布尔拒绝', async () => {
      const handler = getHandler('settings:provider-enabled:set')
      await expect(handler({}, { id: 'p1', enabled: 'yes' })).rejects.toThrow('供应商停用参数无效')
    })
  })

  describe('settings:api-key:status', () => {
    it('safeStorage 可用时返回 storageAvailable true', async () => {
      mockSafeStorageHelper.isAvailable.mockReturnValue(true)
      const handler = getHandler('settings:api-key:status')
      const result = await handler({})
      expect(result).toEqual({ storageAvailable: true })
    })

    it('safeStorage 不可用时返回 storageAvailable false（渲染层据此展示明文存储警示）', async () => {
      mockSafeStorageHelper.isAvailable.mockReturnValue(false)
      const handler = getHandler('settings:api-key:status')
      const result = await handler({})
      expect(result).toEqual({ storageAvailable: false })
    })

    it('工作空间未初始化时同样可用（全局状态不依赖 root）', async () => {
      mockGetWorkspaceRoot.mockResolvedValue(null)
      const handler = getHandler('settings:api-key:status')
      const result = await handler({})
      expect(result).toEqual({ storageAvailable: true })
    })
  })

  describe('退役频道不再注册（权限矩阵族 / 工具矩阵 / 代理能力 / 联网开关）', () => {
    it('permission:* / tool-matrix / capabilities / websearch 频道一律不存在', () => {
      for (const channel of [
        'settings:permission:get', 'settings:permission:save', 'settings:permission:check-removal',
        'settings:tool-matrix:get', 'settings:tool-matrix:save',
        'settings:capabilities:get', 'settings:capabilities:save',
        'settings:websearch:get', 'settings:websearch:save',
      ]) {
        expect(handlers.has(channel), channel).toBe(false)
      }
      // 新的授权面唯一入口是工具绑定两频道（逐代理勾选注册表工具）
      expect(handlers.has('settings:tool-bindings:get')).toBe(true)
      expect(handlers.has('settings:tool-bindings:save')).toBe(true)
    })
  })

  describe('settings:model:discover', () => {
    it('root 为 null 时抛出异常', async () => {
      mockGetWorkspaceRoot.mockResolvedValue(null)
      const handler = getHandler('settings:model:discover')
      await expect(handler({}, { providerId: 'p1' })).rejects.toThrow('工作空间未初始化')
    })

    it('供应商不存在时抛出异常', async () => {
      mockReadJson
        .mockResolvedValueOnce({ providers: [] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({})
      const handler = getHandler('settings:model:discover')
      await expect(handler({}, { providerId: 'p1' })).rejects.toThrow('供应商不存在')
    })

    it('未配置 API Key 的供应商按匿名请求探测（本地免密端点可测）', async () => {
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', baseUrl: 'https://api.example.com', api: 'openai-completions' }] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({})
      const requests: Array<{ url: string; headers: Record<string, unknown> }> = []
      const fetchStub = vi.fn(async (url: string | URL, init?: { headers?: Record<string, unknown> }) => {
        requests.push({ url: String(url), headers: init?.headers ?? {} })
        return new Response(JSON.stringify({ data: [{ id: 'm1', name: 'M One' }] }), { status: 200 })
      })
      vi.stubGlobal('fetch', fetchStub)
      try {
        const handler = getHandler('settings:model:discover')
        const result = await handler({}, { providerId: 'p1' })
        expect(result.models).toHaveLength(1)
        expect(result.models[0]).toMatchObject({ id: 'p1:m1', providerId: 'p1' })
        // 匿名探测：不携带 Authorization（空 Bearer 是畸形请求），透传头仍随行
        expect(requests).toHaveLength(1)
        expect(requests[0]!.headers).not.toHaveProperty('Authorization')
        expect(requests[0]!.headers).toHaveProperty('Accept')
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('已配置 API Key 的供应商仍携带鉴权头探测', async () => {
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', baseUrl: 'https://api.example.com', api: 'openai-completions' }] })
        .mockResolvedValueOnce({ p1: 'encrypted-key' })
        .mockResolvedValueOnce({})
      const fetchStub = vi.fn(async (_url: string | URL, _init?: { headers?: Record<string, unknown> }) => {
        return new Response(JSON.stringify({ data: [{ id: 'm1' }] }), { status: 200 })
      })
      mockSafeStorageHelper.decrypt.mockReturnValue('decrypted-key')
      vi.stubGlobal('fetch', fetchStub)
      try {
        const handler = getHandler('settings:model:discover')
        await handler({}, { providerId: 'p1' })
        expect(fetchStub).toHaveBeenCalledTimes(1)
        const headers = fetchStub.mock.calls[0]![1]!.headers as Record<string, unknown>
        expect(headers.Authorization).toBe('Bearer decrypted-key')
      } finally {
        vi.unstubAllGlobals()
      }
    })
  })

  describe('settings:model:save', () => {
    it('root 为 null 时抛出异常', async () => {
      mockGetWorkspaceRoot.mockResolvedValue(null)
      const handler = getHandler('settings:model:save')
      // 入参校验在锁外先行：给合法入参才抵达锁内的工作空间守卫
      await expect(handler({}, { providerId: 'p1', models: [{ id: 'm1' }] })).rejects.toThrow('工作空间未初始化')
    })

    it('参数无效时抛出异常', async () => {
      const handler = getHandler('settings:model:save')
      await expect(handler({}, {})).rejects.toThrow('模型保存参数无效')
    })

    it('供应商不存在时抛出异常', async () => {
      mockReadJson.mockResolvedValue({ providers: [] })
      const handler = getHandler('settings:model:save')
      await expect(handler({}, { providerId: 'nonexistent', models: [{ id: 'm1' }] })).rejects.toThrow('供应商不存在')
    })

    it('保存模型列表', async () => {
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', models: [] }] })
        .mockResolvedValueOnce({ defaultModelId: null, bindings: [] })
      const handler = getHandler('settings:model:save')
      const result = await handler({}, {
        providerId: 'p1',
        models: [{ id: 'gpt-4', name: 'GPT-4' }],
        replace: true
      })
      expect(result.success).toBe(true)
    })

    it('合并模型列表（replace=false）', async () => {
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', models: [{ id: 'm1', name: 'Existing' }] }] })
        .mockResolvedValueOnce({ defaultModelId: null, bindings: [] })
      const handler = getHandler('settings:model:save')
      const result = await handler({}, {
        providerId: 'p1',
        models: [{ id: 'm2', name: 'New' }],
        replace: false
      })
      expect(result.success).toBe(true)
      // 写入的 models 应包含原有 m1 和新 m2
      const modelsArg = mockWriteJson.mock.calls.find((c: unknown[]) => String(c[0]).endsWith('models.json'))?.[1] as { providers: Array<{ models: unknown[] }> } | undefined
      expect(modelsArg?.providers[0].models).toHaveLength(2)
    })

    it('已有绑定时校验并清理无效 modelId', async () => {
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', models: [{ id: 'm1', name: 'Model1' }] }] })
        .mockResolvedValueOnce({
          defaultModelId: 'p1:stale',
          bindings: [{ agentId: 'novel-writer', agentName: '写作代理', modelId: 'p1:stale' }]
        })
      const handler = getHandler('settings:model:save')
      const result = await handler({}, {
        providerId: 'p1',
        models: [{ id: 'm1', name: 'Model1' }],
        replace: true
      })
      expect(result.success).toBe(true)
      // 写入的 bindings 应将无效 modelId 置为 null
      const bindingCalls = mockWriteJson.mock.calls.filter((c: unknown[]) => String(c[0]).endsWith('model-bindings.json'))
      expect(bindingCalls.length).toBeGreaterThan(0)
      const bindingArg = bindingCalls[bindingCalls.length - 1][1] as { defaultModelId: string | null; bindings: Array<{ modelId: string | null }> }
      expect(bindingArg.defaultModelId).toBeNull()
      expect(bindingArg.bindings[0].modelId).toBeNull()
    })

    it('默认模型幸存时保留其变体偏好，被解绑条目的悬空代理级变体同步清掉', async () => {
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', models: [{ id: 'm1' }, { id: 'm2' }] }] })
        .mockResolvedValueOnce({
          defaultModelId: 'p1:m2',
          defaultThinkingLevel: 'high',
          bindings: [
            { agentId: 'novel-writer', modelId: 'p1:stale', thinkingLevel: 'off' },
            { agentId: 'cover', modelId: 'p1:m2', thinkingLevel: 'low' }
          ]
        })
      const handler = getHandler('settings:model:save')
      await expect(handler({}, {
        providerId: 'p1',
        models: [{ id: 'm1' }, { id: 'm2' }],
        replace: true
      })).resolves.toMatchObject({ success: true })
      const bindingArg = mockWriteJson.mock.calls.find((c: unknown[]) => String(c[0]).endsWith('model-bindings.json'))?.[1] as {
        defaultModelId: string | null
        defaultThinkingLevel?: string
        bindings: Array<{ agentId: string; modelId: string | null; thinkingLevel?: string }>
      }
      expect(bindingArg.defaultModelId).toBe('p1:m2')
      expect(bindingArg.defaultThinkingLevel).toBe('high')
      expect(bindingArg.bindings.find(b => b.agentId === 'novel-writer')).toEqual({ agentId: 'novel-writer', modelId: null })
      expect(bindingArg.bindings.find(b => b.agentId === 'cover')).toEqual({ agentId: 'cover', modelId: 'p1:m2', thinkingLevel: 'low' })
    })

    it('模型增删不抹掉代理温度（与变体的悬空清清除规则不同）', async () => {
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', models: [{ id: 'm1' }, { id: 'm2' }] }] })
        .mockResolvedValueOnce({
          defaultModelId: 'p1:m1',
          bindings: [
            { agentId: 'novel-writer', modelId: 'p1:stale', thinkingLevel: 'off', temperature: 0.6 },
            { agentId: 'novel-general', modelId: 'p1:m1', temperature: 1.2 }
          ]
        })
      const handler = getHandler('settings:model:save')
      await expect(handler({}, {
        providerId: 'p1',
        models: [{ id: 'm1' }, { id: 'm2' }],
        replace: true
      })).resolves.toMatchObject({ success: true })
      const bindingArg = mockWriteJson.mock.calls.find((c: unknown[]) => String(c[0]).endsWith('model-bindings.json'))?.[1] as {
        bindings: Array<{ agentId: string; modelId: string | null; temperature?: number }>
      }
      // 被解绑（modelId 归 null）的条目变体清掉、温度保留
      expect(bindingArg.bindings.find(b => b.agentId === 'novel-writer')).toEqual({ agentId: 'novel-writer', modelId: null, temperature: 0.6 })
      expect(bindingArg.bindings.find(b => b.agentId === 'novel-general')).toEqual({ agentId: 'novel-general', modelId: 'p1:m1', temperature: 1.2 })
    })

    it('默认模型被删清空时同步清除默认级变体偏好（悬空偏好不落盘）', async () => {
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', models: [{ id: 'm2' }] }] })
        .mockResolvedValueOnce({
          defaultModelId: 'p1:gone',
          defaultThinkingLevel: 'high',
          bindings: [{ agentId: 'novel-writer', modelId: 'p1:gone', thinkingLevel: 'off' }]
        })
      const handler = getHandler('settings:model:save')
      await expect(handler({}, {
        providerId: 'p1',
        models: [{ id: 'm2' }],
        replace: true
      })).resolves.toMatchObject({ success: true })
      const bindingArg = mockWriteJson.mock.calls.find((c: unknown[]) => String(c[0]).endsWith('model-bindings.json'))?.[1] as {
        defaultModelId: string | null
        defaultThinkingLevel?: string
        bindings: Array<{ agentId: string; modelId: string | null; thinkingLevel?: string }>
      }
      expect(bindingArg.defaultModelId).toBeNull()
      expect('defaultThinkingLevel' in bindingArg).toBe(false)
      expect(bindingArg.bindings).toEqual([{ agentId: 'novel-writer', modelId: null }])
    })
  })

  describe('settings:binding:get', () => {
    it('root 为 null 时抛出异常', async () => {
      mockGetWorkspaceRoot.mockResolvedValue(null)
      const handler = getHandler('settings:binding:get')
      await expect(handler()).rejects.toThrow('工作空间未初始化')
    })

    it('返回绑定配置', async () => {
      mockReadJson.mockResolvedValue({ defaultModelId: 'p1:gpt-4', bindings: [{ agentId: 'novel-writer', agentName: '写作代理', modelId: 'p1:gpt-4' }] })
      const handler = getHandler('settings:binding:get')
      const result = await handler()
      expect(result.defaultModelId).toBe('p1:gpt-4')
      expect(result.bindings).toBeDefined()
      expect(result.bindings.length).toBe(defaultAgentBindings().length)
    })

    it('温度随条目不落越界值：合法下发、非法/缺失一律省略键', async () => {
      mockReadJson.mockResolvedValue({
        defaultModelId: 'p1:gpt-4',
        bindings: [
          { agentId: 'novel-writer', modelId: 'p1:gpt-4', temperature: 0.3 },
          { agentId: 'novel-general', modelId: 'p1:gpt-4', temperature: 99 },
          { agentId: 'novel-outline', modelId: 'p1:gpt-4' }
        ]
      })
      const handler = getHandler('settings:binding:get')
      const result = await handler()
      expect(result.bindings.find((b: { agentId: string }) => b.agentId === 'novel-writer').temperature).toBe(0.3)
      expect('temperature' in result.bindings.find((b: { agentId: string }) => b.agentId === 'novel-general')).toBe(false)
      expect('temperature' in result.bindings.find((b: { agentId: string }) => b.agentId === 'novel-outline')).toBe(false)
    })
  })

  describe('settings:binding:save', () => {
    it('root 为 null 时抛出异常', async () => {
      mockGetWorkspaceRoot.mockResolvedValue(null)
      const handler = getHandler('settings:binding:save')
      // bindings 数组校验在锁外先行：给合法入参才抵达锁内的工作空间守卫
      await expect(handler({}, { bindings: [] })).rejects.toThrow('工作空间未初始化')
    })

    it('bindings 非数组时抛出异常', async () => {
      const handler = getHandler('settings:binding:save')
      await expect(handler({}, { bindings: 'not-array' })).rejects.toThrow('模型绑定参数无效')
    })

    it('无效 agentId 时抛出异常', async () => {
      stubBindingDisk(null)
      mockReadJson.mockResolvedValueOnce({ providers: [] })
      const handler = getHandler('settings:binding:save')
      await expect(handler({}, { bindings: [{ agentId: 'invalid', modelId: null }] })).rejects.toThrow('代理模型绑定无效')
    })

    it('保存绑定配置', async () => {
      stubBindingDisk({ defaultModelId: null, bindings: [] })
      mockReadJson.mockResolvedValueOnce({ providers: [{ id: 'p1', models: [{ id: 'gpt-4' }] }] })
      const handler = getHandler('settings:binding:save')
      const result = await handler({}, {
        defaultModelId: 'p1:gpt-4',
        bindings: [{ agentId: 'novel-writer', agentName: '写作代理', modelId: 'p1:gpt-4' }]
      })
      expect(result).toEqual({ success: true })
    })

    it('模型段含冒号的绑定可保存且不被判为悬空引用', async () => {
      // 引用按首个冒号切分：`p1:vendor/x-v1:free` 的模型段是 `vendor/x-v1:free`。
      // 悬空检测若按「最后一个冒号」或整串比对，会把合法绑定误清成 null。
      const colonId = 'commandcode/recursive/flint-v1.0:free'
      const fullRef = `p1:${colonId}`
      stubBindingDisk({ defaultModelId: null, bindings: [] })
      mockReadJson.mockResolvedValueOnce({ providers: [{ id: 'p1', models: [{ id: colonId }] }] })
      const handler = getHandler('settings:binding:save')
      await expect(handler({}, {
        defaultModelId: fullRef,
        bindings: [{ agentId: 'novel-writer', agentName: '写作代理', modelId: fullRef }],
      })).resolves.toEqual({ success: true })

      const bindingArg = mockWriteJson.mock.calls
        .filter((c: unknown[]) => String(c[0]).endsWith('model-bindings.json'))
        .at(-1)?.[1] as { defaultModelId: string | null; bindings: Array<{ modelId: string | null }> } | undefined
      expect(bindingArg?.defaultModelId).toBe(fullRef)
      expect(bindingArg?.bindings[0]?.modelId).toBe(fullRef)
    })

    it('停用供应商：拒绝新增/改绑，保留磁盘旧绑定与目录旧绑定可继续保存', async () => {
      const handler = getHandler('settings:binding:save')
      const providers = [
        { id: 'off', enabled: false, models: [{ id: 'm' }] },
        { id: 'on', models: [{ id: 'm' }] },
        { id: 'openrouter', catalog: true, enabled: false },
      ]
      const setup = (current: { defaultModelId: string | null; bindings: unknown[] }) => {
        stubBindingDisk(current)
        mockReadJson.mockResolvedValueOnce({ providers })
      }
      const disabled = C().settings.form.modelProviderDisabled

      setup({ defaultModelId: null, bindings: [] })
      await expect(handler({}, { defaultModelId: 'off:m', bindings: [] })).rejects.toThrow(disabled)
      setup({ defaultModelId: null, bindings: [] })
      await expect(handler({}, { defaultModelId: 'openrouter:or-1', bindings: [] })).rejects.toThrow(disabled)

      setup({ defaultModelId: 'off:m', bindings: [{ agentId: 'novel-writer', modelId: 'off:m' }] })
      await expect(handler({}, {
        defaultModelId: 'off:m',
        bindings: [{ agentId: 'novel-writer', modelId: 'off:m', temperature: 0.7 }],
      })).resolves.toEqual({ success: true })
      setup({ defaultModelId: null, bindings: [{ agentId: 'novel-general', modelId: 'openrouter:or-1' }] })
      await expect(handler({}, {
        bindings: [{ agentId: 'novel-general', modelId: 'openrouter:or-1', temperature: 0.7 }],
      })).resolves.toEqual({ success: true })

      setup({ defaultModelId: null, bindings: [] })
      await expect(handler({}, { bindings: [{ agentId: 'novel-writer', modelId: 'off:m' }] })).rejects.toThrow(disabled)
      setup({ defaultModelId: null, bindings: [{ agentId: 'novel-writer', modelId: 'on:m' }] })
      await expect(handler({}, { bindings: [{ agentId: 'novel-writer', modelId: 'off:m' }] })).rejects.toThrow(disabled)
    })

    it('温度合法时落盘，未自选模型同样保留（温度与模型绑定解耦）', async () => {
      stubBindingDisk({ defaultModelId: null, bindings: [] })
      mockReadJson.mockResolvedValueOnce({ providers: [{ id: 'p1', models: [{ id: 'gpt-4' }] }] })
      const handler = getHandler('settings:binding:save')
      await expect(handler({}, {
        defaultModelId: 'p1:gpt-4',
        bindings: [
          { agentId: 'novel-writer', modelId: 'p1:gpt-4', temperature: 0.7 },
          { agentId: 'novel-general', modelId: null, temperature: 1.5 }
        ]
      })).resolves.toEqual({ success: true })
      const bindingArg = mockWriteJson.mock.calls.find((c: unknown[]) => String(c[0]).endsWith('model-bindings.json'))?.[1] as {
        bindings: Array<{ agentId: string; temperature?: number }>
      }
      expect(bindingArg.bindings.find(b => b.agentId === 'novel-writer')?.temperature).toBe(0.7)
      // modelId=null 的回退默认模型条目不清温度：温度是代理级采样配置，不像变体那样悬空
      expect(bindingArg.bindings.find(b => b.agentId === 'novel-general')?.temperature).toBe(1.5)
    })

    it('未传温度的条目不落该键（不设置不传入）', async () => {
      stubBindingDisk({ defaultModelId: null, bindings: [] })
      mockReadJson.mockResolvedValueOnce({ providers: [] })
      const handler = getHandler('settings:binding:save')
      await expect(handler({}, {
        bindings: [{ agentId: 'novel-writer', modelId: null }]
      })).resolves.toEqual({ success: true })
      const bindingArg = mockWriteJson.mock.calls.find((c: unknown[]) => String(c[0]).endsWith('model-bindings.json'))?.[1] as {
        bindings: Array<{ agentId: string; temperature?: number }>
      }
      expect('temperature' in bindingArg.bindings[0]).toBe(false)
    })

    it('温度越界/非有限数/null 之外的类型一律拒绝落盘', async () => {
      stubBindingDisk({ defaultModelId: null, bindings: [] })
      mockReadJson.mockResolvedValueOnce({ providers: [] })
      const handler = getHandler('settings:binding:save')
      const { min, max } = C().agents.temperature
      for (const bad of [min - 0.1, max + 0.1, Number.NaN, '0.5', true]) {
        await expect(handler({}, {
          bindings: [{ agentId: 'novel-writer', modelId: null, temperature: bad }]
        })).rejects.toThrow(C().settings.ui.temperatureInvalid)
      }
      // null 是清除语义：放行且不落键
      await expect(handler({}, {
        bindings: [{ agentId: 'novel-writer', modelId: null, temperature: null }]
      })).resolves.toEqual({ success: true })
      const bindingArg = mockWriteJson.mock.calls.find((c: unknown[]) => String(c[0]).endsWith('model-bindings.json'))?.[1] as {
        bindings: Array<{ agentId: string; temperature?: number }>
      }
      expect('temperature' in bindingArg.bindings[0]).toBe(false)
    })

    it('Anthropic 协议模型的温度上限为 1：越界拒绝落盘，边界值放行', async () => {
      stubBindingDisk({ defaultModelId: null, bindings: [] })
      mockReadJson.mockResolvedValue({ providers: [{ id: 'claude', api: 'anthropic-messages', models: [{ id: 'sonnet' }] }] })
      const handler = getHandler('settings:binding:save')
      const expected = C().settings.ui.temperatureInvalidForApi.replace('{max}', '1')
      await expect(handler({}, {
        bindings: [{ agentId: 'novel-writer', modelId: 'claude:sonnet', temperature: 1.5 }]
      })).rejects.toThrow(expected)
      // 未自选模型时按默认模型的协议裁决：默认模型是 Anthropic，同样限 1
      await expect(handler({}, {
        defaultModelId: 'claude:sonnet',
        bindings: [{ agentId: 'novel-general', modelId: null, temperature: 1.5 }]
      })).rejects.toThrow(expected)
      await expect(handler({}, {
        bindings: [{ agentId: 'novel-writer', modelId: 'claude:sonnet', temperature: 1 }]
      })).resolves.toEqual({ success: true })
    })
  })

  describe('settings:workspace:get', () => {
    it('返回工作空间路径', async () => {
      const handler = getHandler('settings:workspace:get')
      const result = await handler()
      expect(result).toEqual({ path: '/mock/root' })
    })
  })

  describe('settings:workspace:migrate', () => {
    it('无效数据时抛出异常', async () => {
      const handler = getHandler('settings:workspace:migrate')
      await expect(handler({}, null)).rejects.toThrow('工作空间迁移参数无效')
    })

    it('拒绝不存在的迁移目标目录', async () => {
      const handler = getHandler('settings:workspace:migrate')
      const destination = join(tmpdir(), `inkmind-settings-missing-${Date.now()}`)
      await expect(handler({}, { toPath: destination })).rejects.toThrow('目标目录不存在')
    })

    it('成功迁移到已存在目录并推送列表窗口刷新', async () => {
      const destination = await mkdtemp(join(tmpdir(), 'inkmind-settings-migrate-'))
      try {
        mockReadAppConfigStrict.mockResolvedValue({ workspaceRoot: '/old', novels: [] })
        const handler = getHandler('settings:workspace:migrate')
        const result = await handler({}, { toPath: destination })
        expect(result).toEqual({ success: true })
        expect(mockMigrateWorkspace).toHaveBeenCalledWith('/old', destination)
        // 迁移成功后经 getListWebContents 向列表窗口推送 settings:workspace-changed
        expect(mockListWebContentsSend).toHaveBeenCalledWith('settings:workspace-changed')
      } finally {
        await rm(destination, { recursive: true, force: true })
      }
    })
  })

  describe('settings:open-logs-dir', () => {
    // handler 内 mkdir 与 resolveLogsDir 的路径守卫均为真实 fs 调用：工作空间根用真实存在的
    // 临时目录（守卫要求根存在且 logs 位于根内），避免在盘符根留下 \mock\root
    const wsRoot = join(tmpdir(), 'inkmind-open-logs-root')
    const logsDir = join(wsRoot, 'logs')
    const appConfigDir = join(tmpdir(), 'inkmind-unit-cfg')

    beforeEach(async () => {
      await mkdir(wsRoot, { recursive: true })
      await mkdir(appConfigDir, { recursive: true })
    })

    afterEach(async () => {
      await rm(wsRoot, { recursive: true, force: true })
      await rm(appConfigDir, { recursive: true, force: true })
    })

    it('打开工作空间 logs 目录并返回路径', async () => {
      mockGetWorkspaceRoot.mockResolvedValue(wsRoot)
      mockShellOpenPath.mockResolvedValue('')
      const handler = getHandler('settings:open-logs-dir')
      const result = await handler({})
      expect(result).toEqual({ success: true, path: logsDir })
      expect(mockShellOpenPath).toHaveBeenCalledWith(logsDir)
    })

    it('openPath 失败时软返回 reason（不抛 rejection）', async () => {
      mockGetWorkspaceRoot.mockResolvedValue(wsRoot)
      mockShellOpenPath.mockResolvedValue('The system cannot find the file specified.')
      const handler = getHandler('settings:open-logs-dir')
      const result = await handler({})
      expect(result.success).toBe(false)
      expect(result.reason).toContain('The system cannot find the file specified.')
    })

    it('未配置工作空间时回退应用配置目录 logs', async () => {
      mockGetWorkspaceRoot.mockResolvedValue(null)
      mockGetAppConfigDir.mockReturnValue(appConfigDir)
      mockShellOpenPath.mockResolvedValue('')
      const handler = getHandler('settings:open-logs-dir')
      const result = await handler({})
      expect(result).toEqual({ success: true, path: join(appConfigDir, 'logs') })
    })
  })

  describe('handler registration', () => {
    it('应该注册本文件覆盖的 settings handler（含工具绑定两频道）', () => {
      const channels = [
        'settings:provider:list', 'settings:provider:save', 'settings:provider:delete',
        'settings:provider-enabled:set',
        'settings:model:list', 'settings:model:discover', 'settings:model:save',
        'settings:binding:get', 'settings:binding:save',
        'settings:tool-bindings:get', 'settings:tool-bindings:save',
        'settings:api-key:status', 'settings:workspace:get', 'settings:workspace:migrate',
        'settings:open-logs-dir'
      ]
      for (const channel of channels) {
        expect(handlers.has(channel), channel).toBe(true)
      }
    })
  })

  describe('safeStorage not available', () => {
    it('safeStorage 不可用时拒绝带 Key 的保存（不落盘明文凭据）', async () => {
      mockSafeStorageHelper.isAvailable.mockReturnValue(false)
      const handler = getHandler('settings:provider:save')
      // 授权安全不降级：明文落盘 API Key 一律拒绝，入口在锁外即抛中文错误
      await expect(handler({}, {
        name: 'test', apiKey: 'test-key', baseUrl: 'https://api.example.com', api: 'openai-completions'
      })).rejects.toThrow('系统安全存储不可用，无法保存 API Key')
      // 入口拒绝发生在读写之前：不进入锁、不读盘、不写盘
      expect(mockReadJson).not.toHaveBeenCalled()
      expect(mockWriteJson).not.toHaveBeenCalled()
    })

    it('safeStorage 不可用时编辑已有供应商（不带 Key）仍可保存', async () => {
      mockSafeStorageHelper.isAvailable.mockReturnValue(false)
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', name: 'Old', baseUrl: 'https://old.com', api: 'openai-completions' }] })
        .mockResolvedValueOnce({})
      const handler = getHandler('settings:provider:save')
      // 拒绝口径只针对携带 Key 的保存：保留既有密文（不经 SafeStorageHelper）的编辑路径照常放行
      const result = await handler({}, {
        id: 'p1', name: 'Updated', baseUrl: 'https://api.new.com', api: 'openai-completions'
      })
      expect(result.success).toBe(true)
      expect(mockSafeStorageHelper.encrypt).not.toHaveBeenCalled()
    })
  })

  describe('validateMigrationPath root', () => {
    it('迁移路径指向根目录时抛出异常', async () => {
      // 注意：根目录判断先于 readAppConfigStrict 发生，readAppConfigStrict 不会被调用
      const handler = getHandler('settings:workspace:migrate')
      await expect(handler({}, { toPath: '/' })).rejects.toThrow('根目录')
    })
  })

  describe('provider:delete', () => {
    it('删除不存在的供应商抛出异常', async () => {
      mockReadJson.mockResolvedValue({ providers: [] })
      const handler = getHandler('settings:provider:delete')
      await expect(handler({}, { id: 'nonexistent' })).rejects.toThrow('供应商不存在')
    })

    it('删除有模型的供应商', async () => {
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', models: [{ id: 'm1' }] }] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ defaultModelId: null, bindings: [{ agentId: 'novel-writer', agentName: '写作代理', modelId: 'p1:m1' }] })
      const handler = getHandler('settings:provider:delete')
      const result = await handler({}, { id: 'p1' })
      expect(result.success).toBe(true)
    })

    it('删除含冒号模型 ID 的供应商时连带清空悬空绑定', async () => {
      // 引用集合按 `${providerId}:${model.id}` 拼接，模型段内的冒号必须原样参与比对：
      // 若按「最后一个冒号」或截断形态派生引用，删除后绑定会残留一条指向已删供应商的条目。
      const colonId = 'commandcode/recursive/flint-v1.0:free'
      const fullRef = `p1:${colonId}`
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', models: [{ id: colonId }] }] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({
          defaultModelId: fullRef,
          bindings: [{ agentId: 'novel-writer', agentName: '写作代理', modelId: fullRef }],
        })
      const handler = getHandler('settings:provider:delete')
      await expect(handler({}, { id: 'p1' })).resolves.toMatchObject({ success: true })

      const bindingArg = mockWriteJson.mock.calls
        .filter((c: unknown[]) => String(c[0]).endsWith('model-bindings.json'))
        .at(-1)?.[1] as { defaultModelId: string | null; bindings: Array<{ modelId: string | null }> } | undefined
      expect(bindingArg?.defaultModelId).toBeNull()
      expect(bindingArg?.bindings[0]?.modelId).toBeNull()
    })

    it('删除供应商不误伤前缀相同但供应商不同的绑定', async () => {
      // 反向守卫：删 `p1` 不得误伤 `p10:x:free`（前缀比对必须带冒号边界）
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', models: [{ id: 'x:free' }] }, { id: 'p10', models: [{ id: 'x:free' }] }] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({
          defaultModelId: 'p10:x:free',
          bindings: [{ agentId: 'novel-writer', agentName: '写作代理', modelId: 'p10:x:free' }],
        })
      const handler = getHandler('settings:provider:delete')
      await expect(handler({}, { id: 'p1' })).resolves.toMatchObject({ success: true })

      const bindingArg = mockWriteJson.mock.calls
        .filter((c: unknown[]) => String(c[0]).endsWith('model-bindings.json'))
        .at(-1)?.[1] as { defaultModelId: string | null; bindings: Array<{ modelId: string | null }> } | undefined
      expect(bindingArg?.defaultModelId).toBe('p10:x:free')
      expect(bindingArg?.bindings[0]?.modelId).toBe('p10:x:free')
    })
  })

  describe('settings:model:discover', () => {
    it('成功发现模型列表', async () => {
      mockSafeStorageHelper.decrypt.mockReturnValue('decrypted-key')
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', baseUrl: 'https://api.example.com' }] })
        .mockResolvedValueOnce({ p1: 'encrypted-key' })
      vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({
        ok: true,
        text: async () => JSON.stringify({ data: [{ id: 'm1' }, { id: 'm2' }] })
      })))
      try {
        const handler = getHandler('settings:model:discover')
        const result = await handler({}, { providerId: 'p1' })
        expect(result).toEqual({
          models: [
            expect.objectContaining({ id: 'p1:m1', providerId: 'p1' }),
            expect.objectContaining({ id: 'p1:m2', providerId: 'p1' })
          ]
        })
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('HTTP 错误时抛出异常', async () => {
      mockSafeStorageHelper.decrypt.mockReturnValue('decrypted-key')
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', baseUrl: 'https://api.example.com' }] })
        .mockResolvedValueOnce({ p1: 'encrypted-key' })
      vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({
        ok: false,
        status: 401
      })))
      try {
        const handler = getHandler('settings:model:discover')
        await expect(handler({}, { providerId: 'p1' })).rejects.toThrow('身份验证失败（HTTP 401）')
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('本地/内网模型端点正常发现（Ollama 等本地服务是合法目标）', async () => {
      mockSafeStorageHelper.decrypt.mockReturnValue('decrypted-key')
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', baseUrl: 'http://127.0.0.1:11434/v1' }] })
        .mockResolvedValueOnce({ p1: 'encrypted-key' })
      const fetchSpy = vi.fn((_url: string, _init: { headers: Record<string, string> }) => Promise.resolve({
        ok: true,
        text: async () => JSON.stringify({ data: [{ id: 'qwen2.5' }] })
      }))
      vi.stubGlobal('fetch', fetchSpy)
      try {
        const handler = getHandler('settings:model:discover')
        const result = await handler({}, { providerId: 'p1' })
        expect(fetchSpy.mock.calls[0][0]).toBe('http://127.0.0.1:11434/v1/models')
        expect(result).toEqual({
          models: [expect.objectContaining({ id: 'p1:qwen2.5', providerId: 'p1' })]
        })
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('anthropic 供应商走 /v1/models + x-api-key', async () => {
      mockSafeStorageHelper.decrypt.mockReturnValue('decrypted-key')
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', baseUrl: 'https://api.anthropic.example', api: 'anthropic-messages' }] })
        .mockResolvedValueOnce({ p1: 'encrypted-key' })
      const fetchSpy = vi.fn((_url: string, _init: { headers: Record<string, string> }) => Promise.resolve({
        ok: true,
        text: async () => JSON.stringify({ data: [{ id: 'claude-x' }] })
      }))
      vi.stubGlobal('fetch', fetchSpy)
      try {
        const handler = getHandler('settings:model:discover')
        const result = await handler({}, { providerId: 'p1' })
        expect(fetchSpy.mock.calls[0][0]).toBe('https://api.anthropic.example/v1/models')
        expect(fetchSpy.mock.calls[0][1].headers).toMatchObject({ 'x-api-key': 'decrypted-key', 'anthropic-version': '2023-06-01' })
        expect(result.models[0].id).toBe('p1:claude-x')
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('google 供应商走 /v1beta/models + x-goog-api-key 并归一 models/ 前缀', async () => {
      mockSafeStorageHelper.decrypt.mockReturnValue('decrypted-key')
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', baseUrl: 'https://api.google.example/', api: 'google-generative-ai' }] })
        .mockResolvedValueOnce({ p1: 'encrypted-key' })
      const fetchSpy = vi.fn((_url: string, _init: { headers: Record<string, string> }) => Promise.resolve({
        ok: true,
        text: async () => JSON.stringify({ models: [{ name: 'models/gemini-pro', displayName: 'Gemini Pro' }] })
      }))
      vi.stubGlobal('fetch', fetchSpy)
      try {
        const handler = getHandler('settings:model:discover')
        const result = await handler({}, { providerId: 'p1' })
        // baseUrl 尾斜杠剔除后拼接协议端点
        expect(fetchSpy.mock.calls[0][0]).toBe('https://api.google.example/v1beta/models')
        expect(fetchSpy.mock.calls[0][1].headers).toMatchObject({ 'x-goog-api-key': 'decrypted-key' })
        expect(result.models[0]).toEqual(expect.objectContaining({ id: 'p1:gemini-pro', label: 'Gemini Pro' }))
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('bedrock 供应商抛明确中文错误且不发起请求', async () => {
      mockSafeStorageHelper.decrypt.mockReturnValue('decrypted-key')
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', baseUrl: 'https://bedrock.example', api: 'bedrock-converse-stream' }] })
        .mockResolvedValueOnce({ p1: 'encrypted-key' })
      const fetchSpy = vi.fn()
      vi.stubGlobal('fetch', fetchSpy)
      try {
        const handler = getHandler('settings:model:discover')
        await expect(handler({}, { providerId: 'p1' })).rejects.toThrow('该供应商类型不支持自动发现，请手动填写模型 ID')
        expect(fetchSpy).not.toHaveBeenCalled()
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('provider.headers 透传到发现请求，非字符串值剔除', async () => {
      mockSafeStorageHelper.decrypt.mockReturnValue('decrypted-key')
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', baseUrl: 'https://api.example.com', api: 'openai-completions', headers: { 'X-Custom': 'v', 'X-Bad': 42 } }] })
        .mockResolvedValueOnce({ p1: 'encrypted-key' })
      const fetchSpy = vi.fn((_url: string, _init: { headers: Record<string, string> }) => Promise.resolve({
        ok: true,
        text: async () => JSON.stringify({ data: [] })
      }))
      vi.stubGlobal('fetch', fetchSpy)
      try {
        const handler = getHandler('settings:model:discover')
        await handler({}, { providerId: 'p1' })
        expect(fetchSpy.mock.calls[0][1].headers).toMatchObject({ 'X-Custom': 'v', Authorization: 'Bearer decrypted-key' })
        expect(fetchSpy.mock.calls[0][1].headers['X-Bad']).toBeUndefined()
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('网关按协议族分目录时：族目录端点 404 后回退族根清单端点并取回清单', async () => {
      mockSafeStorageHelper.decrypt.mockReturnValue('decrypted-key')
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', baseUrl: 'https://gateway.example.com/inference/go/openai/v1', api: 'openai-completions' }] })
        .mockResolvedValueOnce({ p1: 'encrypted-key' })
      const fetchSpy = vi.fn((url: string) => Promise.resolve(
        url.endsWith('/inference/go/v1/models')
          ? { ok: true, text: async () => JSON.stringify({ data: [{ id: 'm1' }] }) }
          : { ok: false, status: 404, body: { cancel: vi.fn(() => Promise.resolve()) } },
      ))
      vi.stubGlobal('fetch', fetchSpy)
      try {
        const handler = getHandler('settings:model:discover')
        const result = await handler({}, { providerId: 'p1' })
        expect(fetchSpy.mock.calls.map(call => call[0])).toEqual([
          'https://gateway.example.com/inference/go/openai/v1/models',
          'https://gateway.example.com/inference/go/v1/models',
        ])
        expect(result).toEqual({ models: [expect.objectContaining({ id: 'p1:m1', providerId: 'p1' })] })
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('候选端点全 404 时抛中文错误（网关不提供清单端点）', async () => {
      mockSafeStorageHelper.decrypt.mockReturnValue('decrypted-key')
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', baseUrl: 'https://gateway.example.com/inference/go/openai/v1', api: 'openai-completions' }] })
        .mockResolvedValueOnce({ p1: 'encrypted-key' })
      const fetchSpy = vi.fn(() => Promise.resolve({ ok: false, status: 404, body: { cancel: vi.fn(() => Promise.resolve()) } }))
      vi.stubGlobal('fetch', fetchSpy)
      try {
        const handler = getHandler('settings:model:discover')
        await expect(handler({}, { providerId: 'p1' })).rejects.toThrow('地址无效（HTTP 404）')
        expect(fetchSpy).toHaveBeenCalledTimes(2)
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('鉴权类状态码不回退候选端点（401 即时报错，不做路径试探）', async () => {
      mockSafeStorageHelper.decrypt.mockReturnValue('decrypted-key')
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', baseUrl: 'https://gateway.example.com/inference/go/openai/v1', api: 'openai-completions' }] })
        .mockResolvedValueOnce({ p1: 'encrypted-key' })
      const fetchSpy = vi.fn(() => Promise.resolve({ ok: false, status: 401 }))
      vi.stubGlobal('fetch', fetchSpy)
      try {
        const handler = getHandler('settings:model:discover')
        await expect(handler({}, { providerId: 'p1' })).rejects.toThrow('身份验证失败（HTTP 401）')
        expect(fetchSpy).toHaveBeenCalledTimes(1)
      } finally {
        vi.unstubAllGlobals()
      }
    })
  })

  describe('model:save duplicate', () => {
    it('replace 模式下重复 modelId 抛出异常', async () => {
      mockReadJson
        .mockResolvedValueOnce({ providers: [{ id: 'p1', models: [] }] })
      const handler = getHandler('settings:model:save')
      await expect(handler({}, { providerId: 'p1', models: [{ id: 'm1' }, { id: 'm1' }], replace: true })).rejects.toThrow('该模型 ID 已存在')
    })

    it('合并模式下重复 modelId 抛出异常', async () => {
      mockReadJson.mockResolvedValueOnce({ providers: [{ id: 'p1', models: [{ id: 'm1', name: 'Existing' }] }] })
      const handler = getHandler('settings:model:save')
      await expect(handler({}, { providerId: 'p1', models: [{ id: 'm1' }] })).rejects.toThrow('该模型 ID 已存在')
    })
  })

  describe('binding:save', () => {
    it('默认模型不存在时抛出异常', async () => {
      stubBindingDisk({ defaultModelId: null, bindings: [] })
      mockReadJson.mockResolvedValueOnce({ providers: [{ id: 'p1', models: [{ id: 'm1' }] }] })
      const handler = getHandler('settings:binding:save')
      await expect(handler({}, { defaultModelId: 'p1:nonexistent', bindings: [{ agentId: 'novel-writer', agentName: '写作代理', modelId: null }] })).rejects.toThrow('默认模型不存在')
    })

    it('显式传 null 清除磁盘默认模型', async () => {
      stubBindingDisk({ defaultModelId: 'p1:gpt-4', bindings: [] })
      mockReadJson.mockResolvedValueOnce({ providers: [{ id: 'p1', models: [{ id: 'gpt-4' }] }] })
      const handler = getHandler('settings:binding:save')
      const result = await handler({}, { defaultModelId: null, bindings: [] })
      expect(result).toEqual({ success: true })
      const writeCall = mockWriteJson.mock.calls.find((c: unknown[]) => String(c[0]).endsWith('model-bindings.json'))
      expect(writeCall?.[1]).toMatchObject({ defaultModelId: null })
    })

    it('defaultModelId 字段缺省时保留磁盘旧值', async () => {
      stubBindingDisk({ defaultModelId: 'p1:gpt-4', bindings: [] })
      mockReadJson.mockResolvedValueOnce({ providers: [{ id: 'p1', models: [{ id: 'gpt-4' }] }] })
      const handler = getHandler('settings:binding:save')
      await handler({}, { bindings: [] })
      const writeCall = mockWriteJson.mock.calls.find((c: unknown[]) => String(c[0]).endsWith('model-bindings.json'))
      expect(writeCall?.[1]).toMatchObject({ defaultModelId: 'p1:gpt-4' })
    })

    it('磁盘文件损坏：保留备份机会并拒绝覆盖（不写盘）', async () => {
      stubBindingDisk('{坏 JSON')
      const handler = getHandler('settings:binding:save')
      await expect(handler({}, { defaultModelId: null, bindings: [] })).rejects.toThrow(/模型绑定文件损坏，已保留备份并拒绝覆盖/)
      expect(mockWriteJson.mock.calls.filter((c: unknown[]) => String(c[0]).endsWith('model-bindings.json'))).toHaveLength(0)
    })

    it('磁盘文件形态无效：非对象/defaultModelId 非字符串/bindings 非数组均拒绝覆盖', async () => {
      const handler = getHandler('settings:binding:save')
      stubBindingDisk('[1,2]')
      await expect(handler({}, { defaultModelId: null, bindings: [] })).rejects.toThrow('模型绑定文件形态无效（须为 JSON 对象），拒绝覆盖')
      stubBindingDisk({ defaultModelId: 7, bindings: [] })
      await expect(handler({}, { defaultModelId: null, bindings: [] })).rejects.toThrow('模型绑定文件 defaultModelId 形态无效，拒绝覆盖')
      stubBindingDisk({ defaultModelId: null, bindings: 'not-array' })
      await expect(handler({}, { defaultModelId: null, bindings: [] })).rejects.toThrow('模型绑定文件 bindings 形态无效（须为数组），拒绝覆盖')
      expect(mockWriteJson.mock.calls.filter((c: unknown[]) => String(c[0]).endsWith('model-bindings.json'))).toHaveLength(0)
    })

    it('磁盘非缺失读取故障（EACCES）：原样拒绝不降级为空结构覆盖', async () => {
      const permissionError = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
      mockReadFile.mockRejectedValueOnce(permissionError)
      const handler = getHandler('settings:binding:save')
      await expect(handler({}, { defaultModelId: null, bindings: [] })).rejects.toThrow('EACCES: permission denied')
      expect(mockWriteJson.mock.calls.filter((c: unknown[]) => String(c[0]).endsWith('model-bindings.json'))).toHaveLength(0)
    })
  })

  describe('binding:save 思考变体', () => {
    it('白名单落盘：自选模型的代理保留词表变体；未自选（modelId=null）清掉悬空变体', async () => {
      stubBindingDisk({ defaultModelId: 'p1:m1', bindings: [] })
      mockReadJson.mockResolvedValueOnce({ providers: [{ id: 'p1', models: [{ id: 'm1' }] }] })
      const handler = getHandler('settings:binding:save')
      await handler({}, {
        defaultModelId: 'p1:m1',
        defaultThinkingLevel: 'high',
        bindings: [
          { agentId: 'novel-writer', agentName: '正文创作代理', modelId: 'p1:m1', thinkingLevel: 'off' },
          { agentId: 'novel-research', agentName: '创意研究代理', modelId: 'p1:m1', thinkingLevel: 'auto' },
          // 未自选模型却带着变体：悬空偏好，落盘即清（变体随默认模型）
          { agentId: 'novel-publish', agentName: '发版与封面代理', modelId: null, thinkingLevel: 'high' }
        ]
      })
      const writeCall = mockWriteJson.mock.calls.find((c: unknown[]) => String(c[0]).endsWith('model-bindings.json'))
      // mockWriteJson 入参签名为 unknown，此处已知为 binding:save 的落盘结构
      const written = writeCall?.[1] as { defaultThinkingLevel?: string; bindings: Array<{ agentId: string; thinkingLevel?: string }> }
      expect(written.defaultThinkingLevel).toBe('high')
      expect(written.bindings.find(b => b.agentId === 'novel-writer')?.thinkingLevel).toBe('off')
      // auto 与缺失一律归一到「未设置」：不得把 auto 当成具体档位搬进文件
      expect('thinkingLevel' in (written.bindings.find(b => b.agentId === 'novel-research') ?? {})).toBe(false)
      expect('thinkingLevel' in (written.bindings.find(b => b.agentId === 'novel-publish') ?? {})).toBe(false)
    })

    it('显式 null 清除磁盘默认变体（缺键才保留旧值）', async () => {
      stubBindingDisk({ defaultModelId: 'p1:m1', defaultThinkingLevel: 'high', bindings: [] })
      mockReadJson.mockResolvedValueOnce({ providers: [{ id: 'p1', models: [{ id: 'm1' }] }] })
      const handler = getHandler('settings:binding:save')
      await handler({}, { defaultModelId: 'p1:m1', defaultThinkingLevel: null, bindings: [] })
      const writeCall = mockWriteJson.mock.calls.find((c: unknown[]) => String(c[0]).endsWith('model-bindings.json'))
      const written = writeCall?.[1] as { defaultThinkingLevel?: string }
      expect('defaultThinkingLevel' in written).toBe(false)
    })

    it('默认模型变体非字符串（类型错误）拒绝落盘', async () => {
      stubBindingDisk({ defaultModelId: 'p1:m1', bindings: [] })
      mockReadJson.mockResolvedValueOnce({ providers: [{ id: 'p1', models: [{ id: 'm1' }] }] })
      const handler = getHandler('settings:binding:save')
      await expect(handler({}, {
        defaultModelId: 'p1:m1',
        defaultThinkingLevel: 7,
        bindings: []
      })).rejects.toThrow('默认模型思考档位设置无效')
      const bindingWrites = mockWriteJson.mock.calls.filter((c: unknown[]) => String(c[0]).endsWith('model-bindings.json'))
      expect(bindingWrites).toHaveLength(0)
    })

    it('默认模型变体非法取值拒绝落盘（未知变体会让 dsh-llm 拒整轮请求）', async () => {
      stubBindingDisk({ defaultModelId: 'p1:m1', bindings: [] })
      mockReadJson.mockResolvedValueOnce({ providers: [{ id: 'p1', models: [{ id: 'm1' }] }] })
      const handler = getHandler('settings:binding:save')
      await expect(handler({}, {
        defaultModelId: 'p1:m1',
        defaultThinkingLevel: 'turbo',
        bindings: []
      })).rejects.toThrow('默认模型思考档位设置无效')
      const bindingWrites = mockWriteJson.mock.calls.filter((c: unknown[]) => String(c[0]).endsWith('model-bindings.json'))
      expect(bindingWrites).toHaveLength(0)
    })

    it('thinkingLevel 非词表取值时拒绝落盘（未知档位会让 dsh-llm 拒整轮请求）', async () => {
      stubBindingDisk({ defaultModelId: null, bindings: [] })
      mockReadJson.mockResolvedValueOnce({ providers: [{ id: 'p1', models: [{ id: 'm1' }] }] })
      const handler = getHandler('settings:binding:save')
      await expect(handler({}, {
        defaultModelId: null,
        bindings: [{ agentId: 'novel-writer', agentName: '写作代理', modelId: null, thinkingLevel: 'turbo' }]
      })).rejects.toThrow('思考档位设置无效')
      const bindingWrites = mockWriteJson.mock.calls.filter((c: unknown[]) => String(c[0]).endsWith('model-bindings.json'))
      expect(bindingWrites).toHaveLength(0)
    })
  })

  describe('binding:get 思考变体', () => {
    it('磁盘档位原样返回（默认级与代理级各归各键），缺失/非法按未设置', async () => {
      mockGetWorkspaceRoot.mockResolvedValue('/root')
      mockReadJson.mockResolvedValue({
        defaultModelId: 'p1:m1',
        defaultThinkingLevel: 'high',
        bindings: [
          { agentId: 'novel-writer', agentName: '正文创作代理', modelId: 'p1:m1', thinkingLevel: 'off' },
          { agentId: 'novel-publish', agentName: '发版与封面代理', modelId: 'p1:m1', thinkingLevel: 'turbo' }
        ]
      })
      const handler = getHandler('settings:binding:get')
      // handler 返回值在测试中按已知响应结构消费
      const result = await handler() as { defaultThinkingLevel?: string; bindings: Array<{ agentId: string; thinkingLevel?: string }> }
      expect(result.defaultThinkingLevel).toBe('high')
      expect(result.bindings.find(b => b.agentId === 'novel-writer')?.thinkingLevel).toBe('off')
      expect('thinkingLevel' in (result.bindings.find(b => b.agentId === 'novel-publish') ?? {})).toBe(false)
      expect('thinkingLevel' in (result.bindings.find(b => b.agentId === 'novel-research') ?? {})).toBe(false)
    })
  })

  describe('workspace:migrate with novels', () => {
    it('迁移时关闭所有小说窗口', async () => {
      const destination = await mkdtemp(join(tmpdir(), 'inkmind-settings-migrate-'))
      try {
        mockReadAppConfigStrict.mockResolvedValue({ workspaceRoot: '/old', novels: [{ id: 'novel-1' }] })
        mockReadJson.mockResolvedValue({})
        const handler = getHandler('settings:workspace:migrate')
        const result = await handler({}, { toPath: destination })
        expect(result.success).toBe(true)
        expect(mockWindowManager.closeNovelWindow).toHaveBeenCalledWith('novel-1')
      } finally {
        await rm(destination, { recursive: true, force: true })
      }
    })
  })

  describe('agent:reset-defaults', () => {
    it('恢复默认 = 从出厂捆绑重种子代理配置域文件，模型供应商与工作流模板保留用户配置', async () => {
      // 真实临时工作空间：reseedAgentConfig 走 node:fs（rm/readFile/writeFile，不经 mockWriteJson），落盘断言直接查文件系统
      const wsRoot = await mkdtemp(join(tmpdir(), 'inkmind-settings-reset-'))
      const inkmindDir = join(wsRoot, '.inkmind')
      try {
        mockGetWorkspaceRoot.mockResolvedValue(wsRoot)
        await mkdir(join(inkmindDir, 'agents'), { recursive: true })
        // 重种子范围 = RESEED_FILES：代理配置四矩阵 + agent-presets.yml（general 人设已并入该文件）
        // （permission-matrix / tool-matrix / capabilities 已随路径权限与能力开关退役）
        const reseedFiles = [
          join('agents', C().paths.toolBindingsFile),
          join('agents', C().paths.skillBindingsFile),
          join('agents', C().paths.directoryMappingFile),
          join('agents', C().paths.scopeMatrixFile),
          C().paths.agentPresetsFile,
        ]
        // 用户凭据资产与有独立恢复入口的文件：供应商配置清空会让全部对话/工作流/浮窗不可用，
        // 工作流模板有面板内独立「恢复内置模板」，两者均不得被代理配置页的恢复按钮连带重置
        const preservedFiles = [C().paths.modelsFile]
        // 用户修改过的工作空间副本（运行时真源，可自由改动）
        for (const rel of [...reseedFiles, ...preservedFiles]) {
          await writeFile(join(inkmindDir, rel), '{"用户定制":true}', 'utf-8')
        }

        const handler = getHandler('settings:agent:reset-defaults')
        const result = await handler({}, undefined)
        expect(result).toEqual({ success: true })

        // 重种子副本逐文件 = 出厂捆绑内容（文本原样复制，保留 YAML 注释）
        const bundledDir = resolveBundledDefaultsDir()
        for (const rel of reseedFiles) {
          const restored = await readFile(join(inkmindDir, rel), 'utf-8')
          expect(restored, rel).not.toBe('{"用户定制":true}')
          expect(restored, rel).toBe(await readFile(join(bundledDir, rel), 'utf-8'))
        }
        // 排除项逐文件原样保留用户定制内容
        for (const rel of preservedFiles) {
          expect(await readFile(join(inkmindDir, rel), 'utf-8'), rel).toBe('{"用户定制":true}')
        }
        // 已退役的路径权限 / 工具矩阵 / 能力开关文件既不会被恢复，也不会被凭空创建
        for (const rel of ['permission-matrix.json', 'tool-matrix.json', 'capabilities.json']) {
          expect(existsSync(join(inkmindDir, 'agents', rel)), rel).toBe(false)
        }
      } finally {
        await rm(wsRoot, { recursive: true, force: true })
      }
    })
  })

})

// ============================================================
// 官方目录供应商（catalog）：选择器、创建/编辑、模型清单、绑定并集、发现/保存守卫
// ============================================================
describe('settings 官方目录供应商（catalog）', () => {
  beforeEach(resetAndRegister)

  /** 读 mockWriteJson 中某一目标文件的写载荷 */
  function writtenFile(suffix: string): Record<string, unknown> | undefined {
    const call = mockWriteJson.mock.calls.find((entry: unknown[]) => String(entry[0]).replace(/\\/g, '/').endsWith(suffix))
    return call?.[1] as Record<string, unknown> | undefined
  }

  it('settings:provider:catalog：仅下发可用条目（Key 通道齐备且带模型）+ configured 标记 + 环境字段 + 官方端点', async () => {
    mockReadJson.mockResolvedValueOnce({ providers: [{ id: 'openrouter', catalog: true }] })
    const result = await getHandler('settings:provider:catalog')({})
    // 不可选条目不出现在选择器：openai-codex（仅 OAuth）、vertex-ai（零模型）
    expect(result.providers.map((provider: { id: string }) => provider.id)).toEqual([
      'openrouter', 'amazon-bedrock', 'azure-openai-responses', 'cloudflare-ai-gateway',
    ])
    expect(result.providers[0]).toMatchObject({
      id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', modelCount: 2,
      keySupported: true, oauthSupported: true, keyOptional: false, requiresBaseUrl: false,
      configured: true, helpUrl: 'https://openrouter.ai/keys',
    })
    const cloudflare = result.providers.find((provider: { id: string }) => provider.id === 'cloudflare-ai-gateway')
    // 目录未声明端点时不伪造字段：表单占位符回退通用示例
    expect('baseUrl' in cloudflare).toBe(false)
    expect(cloudflare.envFields).toEqual([
      { name: 'CLOUDFLARE_ACCOUNT_ID', label: '账户 ID' },
      { name: 'CLOUDFLARE_GATEWAY_ID', label: '网关 ID' },
    ])
    expect(result.providers.find((provider: { id: string }) => provider.id === 'amazon-bedrock')).toMatchObject({ keyOptional: true, configured: false })
  })

  it('provider:list：无端点目录条目下发空串（渲染契约要求字符串），目录条目携带 Key 可选性', async () => {
    mockReadJson.mockResolvedValueOnce({ providers: [
      { id: 'openrouter', catalog: true, name: 'OpenRouter' },
      { id: 'amazon-bedrock', catalog: true, name: 'Amazon Bedrock' },
      { id: 'p1', name: '手工供应商', baseUrl: 'https://x', api: 'openai-completions' },
    ] }).mockResolvedValueOnce({})
    const result = await getHandler('settings:provider:list')({})
    const openrouter = result.find((provider: { id: string }) => provider.id === 'openrouter')
    const bedrock = result.find((provider: { id: string }) => provider.id === 'amazon-bedrock')
    const manual = result.find((provider: { id: string }) => provider.id === 'p1')
    expect(openrouter).toMatchObject({ baseUrl: '', catalog: true, hasApiKey: false, keyOptional: false })
    // Key 可留空目录：卡片据此显示「免 Key」而非「未配置」
    expect(bedrock).toMatchObject({ keyOptional: true })
    // 手工条目不下发该字段（不引入目录语义）
    expect('keyOptional' in manual).toBe(false)
  })

  it('provider:save 目录创建：key-only 带 Key 成功，条目为最小形态且凭据加密落盘', async () => {
    mockReadJson.mockResolvedValueOnce({ providers: [] }).mockResolvedValueOnce({})
    const result = await getHandler('settings:provider:save')({}, { id: 'openrouter', catalog: true, name: 'OpenRouter', apiKey: 'sk-or', baseUrl: '' })
    expect(result).toEqual({ success: true, id: 'openrouter' })
    const models = writtenFile(C().paths.modelsFile)
    const entry = (models?.providers as Array<Record<string, unknown>>)[0]
    expect(entry).toMatchObject({ id: 'openrouter', name: 'OpenRouter', catalog: true })
    expect(entry.baseUrl).toBeUndefined()
    expect(entry.api).toBeUndefined()
    expect(entry.models).toBeUndefined()
    expect(mockSafeStorageHelper.encrypt).toHaveBeenCalledWith('sk-or')
  })

  it('provider:save 目录创建：Key 可留空（云凭据链）放行；仅 OAuth 条目拒绝保存', async () => {
    mockReadJson.mockResolvedValueOnce({ providers: [] }).mockResolvedValueOnce({})
    await expect(getHandler('settings:provider:save')({}, { id: 'amazon-bedrock', catalog: true, name: 'Amazon Bedrock', apiKey: '', baseUrl: '' }))
      .resolves.toEqual({ success: true, id: 'amazon-bedrock' })
    expect(mockSafeStorageHelper.encrypt).not.toHaveBeenCalled()
    // 不可选条目（仅 OAuth、无 Key 通道）选择器不展示，直调保存同样中文拒绝
    await expect(getHandler('settings:provider:save')({}, { id: 'openai-codex', catalog: true, name: 'OpenAI Codex', apiKey: '', baseUrl: '' }))
      .rejects.toThrow(C().settings.form.catalogUnsupported)
  })

  it('provider:save 目录创建：未知 id 中文拒绝；必需 Key 缺失在锁内拒绝', async () => {
    const handler = getHandler('settings:provider:save')
    await expect(handler({}, { id: 'ghost', catalog: true, name: 'Ghost', apiKey: 'k', baseUrl: '' })).rejects.toThrow(C().settings.form.catalogUnknown)
    mockReadJson.mockResolvedValueOnce({ providers: [] }).mockResolvedValueOnce({})
    await expect(handler({}, { id: 'openrouter', catalog: true, name: 'OpenRouter', apiKey: '', baseUrl: '' }))
      .rejects.toThrow(C().settings.form.catalogKeyRequired)
    expect(mockSafeStorageHelper.encrypt).not.toHaveBeenCalled()
  })

  it('provider:save 目录创建：同 id 重复提交按更新处理（保留既有模型条目）', async () => {
    mockReadJson.mockResolvedValueOnce({ providers: [{ id: 'openrouter', catalog: true, name: 'OpenRouter', models: [{ id: 'or-1' }] }] }).mockResolvedValueOnce({})
    const result = await getHandler('settings:provider:save')({}, { id: 'openrouter', catalog: true, name: 'OpenRouter（改名）', apiKey: 'sk-new', baseUrl: '' })
    expect(result).toEqual({ success: true, id: 'openrouter' })
    const models = writtenFile(C().paths.modelsFile)
    const entry = (models?.providers as Array<Record<string, unknown>>)[0]
    expect(entry).toMatchObject({ name: 'OpenRouter（改名）', models: [{ id: 'or-1' }] })
  })

  it('provider:save 目录创建：requiresBaseUrl 缺端点/非法端点/非字符串端点分别拒绝，合法端点落盘', async () => {
    const handler = getHandler('settings:provider:save')
    const base = { id: 'azure-openai-responses', catalog: true, name: 'Azure OpenAI', apiKey: 'az-key' }
    await expect(handler({}, { ...base, baseUrl: '' })).rejects.toThrow(C().settings.form.catalogBaseUrlRequired)
    await expect(handler({}, { ...base, baseUrl: 'not-a-url' })).rejects.toThrow(C().settings.form.urlInvalid)
    await expect(handler({}, { ...base, baseUrl: 42 })).rejects.toThrow(C().settings.form.baseUrlRequired)
    mockReadJson.mockResolvedValueOnce({ providers: [] }).mockResolvedValueOnce({})
    await expect(handler({}, { ...base, baseUrl: 'https://res.openai.azure.com/' })).resolves.toEqual({ success: true, id: 'azure-openai-responses' })
    const models = writtenFile(C().paths.modelsFile)
    expect((models?.providers as Array<Record<string, unknown>>)[0].baseUrl).toBe('https://res.openai.azure.com/')
  })

  it('provider:save 目录创建：非 requiresBaseUrl 条目也可自定义端点（留空则继承官方端点），非法端点仍拒绝', async () => {
    const handler = getHandler('settings:provider:save')
    await expect(handler({}, { id: 'openrouter', catalog: true, name: 'OpenRouter', apiKey: 'k', baseUrl: 'ftp://proxy.example.com' }))
      .rejects.toThrow(C().settings.form.urlInvalid)
    mockReadJson.mockResolvedValueOnce({ providers: [] }).mockResolvedValueOnce({})
    await expect(handler({}, { id: 'openrouter', catalog: true, name: 'OpenRouter', apiKey: 'k', baseUrl: 'https://proxy.example.com/v1' }))
      .resolves.toEqual({ success: true, id: 'openrouter' })
    const models = writtenFile(C().paths.modelsFile)
    expect((models?.providers as Array<Record<string, unknown>>)[0].baseUrl).toBe('https://proxy.example.com/v1')
  })

  it('provider:save 目录创建：环境值形状非法拒绝，合法环境值消毒落盘', async () => {
    const handler = getHandler('settings:provider:save')
    const base = { id: 'cloudflare-ai-gateway', catalog: true, name: 'CF', apiKey: 'cf-key', baseUrl: '' }
    await expect(handler({}, { ...base, env: 'bad' })).rejects.toThrow(C().settings.form.envInvalid)
    await expect(handler({}, { ...base, env: { CLOUDFLARE_ACCOUNT_ID: 1 } })).rejects.toThrow(C().settings.form.envInvalid)
    mockReadJson.mockResolvedValueOnce({ providers: [] }).mockResolvedValueOnce({})
    await handler({}, { ...base, env: { CLOUDFLARE_ACCOUNT_ID: 'acct', ' ': '' } })
    const models = writtenFile(C().paths.modelsFile)
    expect((models?.providers as Array<Record<string, unknown>>)[0].env).toEqual({ CLOUDFLARE_ACCOUNT_ID: 'acct' })
  })

  it('provider:save 目录创建：容量覆盖必须命中目录模型', async () => {
    const handler = getHandler('settings:provider:save')
    const base = { id: 'openrouter', catalog: true, name: 'OpenRouter', apiKey: 'k', baseUrl: '' }
    await expect(handler({}, { ...base, modelOverrides: { ghost: { contextWindow: 1000 } } })).rejects.toThrow(C().settings.form.catalogOverrideUnknown)
    mockReadJson.mockResolvedValueOnce({ providers: [] }).mockResolvedValueOnce({})
    await expect(handler({}, { ...base, modelOverrides: { 'or-1': { contextWindow: 1000 } } })).resolves.toEqual({ success: true, id: 'openrouter' })
  })

  it('provider:save 目录编辑：名称/环境值/端点/高级字段更新且不引入 api/models', async () => {
    mockReadJson
      .mockResolvedValueOnce({ providers: [{ id: 'azure-openai-responses', catalog: true, name: 'Old', models: [] }] })
      .mockResolvedValueOnce({})
    await getHandler('settings:provider:save')({}, {
      id: 'azure-openai-responses', catalog: true, name: 'New',
      apiKey: '', baseUrl: 'https://res.openai.azure.com', env: { EXTRA: 'x' }, headers: { h: 'v' },
    })
    const models = writtenFile(C().paths.modelsFile)
    const entry = (models?.providers as Array<Record<string, unknown>>)[0]
    expect(entry).toMatchObject({
      id: 'azure-openai-responses', catalog: true, name: 'New',
      baseUrl: 'https://res.openai.azure.com', env: { EXTRA: 'x' }, headers: { h: 'v' },
    })
    expect(entry.api).toBeUndefined()
  })

  it('provider:save 目录编辑：清空环境值与端点即删键（回到目录默认）', async () => {
    mockReadJson
      .mockResolvedValueOnce({ providers: [{ id: 'cloudflare-ai-gateway', catalog: true, name: 'CF', env: { A: '1' }, baseUrl: 'https://x' }] })
      .mockResolvedValueOnce({})
    await getHandler('settings:provider:save')({}, { id: 'cloudflare-ai-gateway', catalog: true, name: 'CF', apiKey: '', baseUrl: '', env: {} })
    const models = writtenFile(C().paths.modelsFile)
    const entry = (models?.providers as Array<Record<string, unknown>>)[0]
    expect(entry.env).toBeUndefined()
    expect(entry.baseUrl).toBeUndefined()
  })

  it('provider:save 目录编辑：不存在的手工条目仍报「供应商不存在」；手工条目切换为目录拒绝', async () => {
    const handler = getHandler('settings:provider:save')
    mockReadJson.mockResolvedValueOnce({ providers: [] }).mockResolvedValueOnce({})
    await expect(handler({}, { id: 'ghost-manual', name: 'X', apiKey: 'k', baseUrl: 'https://x', api: 'openai-completions' })).rejects.toThrow('供应商不存在')
    // 手工条目占用目录同名 id：validateProvider 按目录键放行，保存分支以类型不可变拒绝
    mockReadJson.mockResolvedValueOnce({ providers: [{ id: 'openrouter', name: '手工同名', baseUrl: 'https://x', api: 'openai-completions' }] }).mockResolvedValueOnce({})
    await expect(handler({}, { id: 'openrouter', catalog: true, name: 'OpenRouter', apiKey: 'k', baseUrl: '' })).rejects.toThrow(C().settings.form.catalogImmutable)
  })

  it('provider:save 目录编辑：提交未携带 catalog 标志也不跳过目录专属校验（锁内按存量条目裁决）', async () => {
    const handler = getHandler('settings:provider:save')
    // 覆盖键必须命中目录模型：直调 IPC 不带 catalog 标志时锁外只跑手工条目分支，锁内按存量条目补跑
    mockReadJson
      .mockResolvedValueOnce({ providers: [{ id: 'openrouter', catalog: true, name: 'OpenRouter' }] })
      .mockResolvedValueOnce({})
    await expect(handler({}, {
      id: 'openrouter', name: 'OpenRouter',
      api: 'openai-completions', baseUrl: 'https://x.example',
      modelOverrides: { ghost: { contextWindow: 1000 } },
    })).rejects.toThrow(C().settings.form.catalogOverrideUnknown)
    // 环境值形状校验同口径
    mockReadJson
      .mockResolvedValueOnce({ providers: [{ id: 'openrouter', catalog: true, name: 'OpenRouter' }] })
      .mockResolvedValueOnce({})
    await expect(handler({}, {
      id: 'openrouter', name: 'OpenRouter',
      api: 'openai-completions', baseUrl: 'https://x.example',
      env: 'bad',
    })).rejects.toThrow(C().settings.form.envInvalid)
    expect(writtenFile(C().paths.modelsFile)).toBeUndefined()
  })

  it('module:list：目录模型并入只读清单（能力档位与绑定门控同源）', async () => {
    mockReadJson.mockResolvedValueOnce({ providers: [
      { id: 'p1', models: [{ id: 'm1', name: 'M1' }] },
      { id: 'openrouter', catalog: true },
    ] })
    const result = await getHandler('settings:model:list')({})
    const catalogModels = result.models.filter((model: { providerId: string }) => model.providerId === 'openrouter')
    expect(catalogModels).toHaveLength(2)
    expect(catalogModels[0]).toMatchObject({ id: 'openrouter:or-1', label: 'OR One', readonly: true, reasoningEfforts: { off: null, high: 'high' } })
    // 能力（档位表）与偏好（thinkingLevel）分字段：未设置偏好时不得凭空下发 thinkingLevel
    expect('thinkingLevel' in catalogModels[0]).toBe(false)
    expect(result.models.some((model: { id: string }) => model.id === 'p1:m1')).toBe(true)
  })

  it('model:save：目录条目拒绝手动维护；普通保存的绑定清理并集包含目录模型', async () => {
    const handler = getHandler('settings:model:save')
    mockReadJson.mockResolvedValueOnce({ providers: [{ id: 'openrouter', catalog: true }] })
    await expect(handler({}, { providerId: 'openrouter', models: [{ id: 'or-1' }] })).rejects.toThrow(C().settings.form.catalogModelManaged)
    mockReadJson
      .mockResolvedValueOnce({ providers: [
        { id: 'p1', baseUrl: 'https://x', api: 'openai-completions', models: [{ id: 'm1' }] },
        { id: 'openrouter', catalog: true },
      ] })
      .mockResolvedValueOnce({ defaultModelId: 'openrouter:or-1', bindings: [{ agentId: 'novel-general', modelId: 'openrouter:or-1' }] })
    await handler({}, { providerId: 'p1', models: [{ id: 'm2', name: 'M2' }] })
    const binding = writtenFile(C().paths.modelBindingsFile)
    expect(binding).toMatchObject({ defaultModelId: 'openrouter:or-1' })
  })

  it('binding:save：目录模型合法（并集口径）；陈旧目录模型拒绝', async () => {
    const handler = getHandler('settings:binding:save')
    stubBindingDisk({ defaultModelId: null, bindings: [] })
    mockReadJson.mockResolvedValueOnce({ providers: [{ id: 'openrouter', catalog: true }] })
    await expect(handler({}, { defaultModelId: 'openrouter:or-1', bindings: [{ agentId: 'novel-general', modelId: 'openrouter:or-1' }] }))
      .resolves.toEqual({ success: true })
    stubBindingDisk({ defaultModelId: null, bindings: [] })
    mockReadJson.mockResolvedValueOnce({ providers: [{ id: 'openrouter', catalog: true }] })
    await expect(handler({}, { defaultModelId: 'openrouter:ghost', bindings: [] })).rejects.toThrow('默认模型不存在')
  })

  it('model:discover：目录条目明确拒绝（目录清单随依赖自动更新，无发现面）', async () => {
    mockReadJson.mockResolvedValueOnce({ providers: [{ id: 'openrouter', catalog: true }] }).mockResolvedValueOnce({ openrouter: 'enc' })
    await expect(getHandler('settings:model:discover')({}, { providerId: 'openrouter' })).rejects.toThrow(C().settings.ui.catalogDiscoverUnsupported)
  })

  it('provider:save：目录条目的端点字段逐条校验（非字符串 / 超长或含 NUL / 非 http(s)）', async () => {
    const handler = getHandler('settings:provider:save')
    // 非字符串端点
    await expect(handler({}, { name: 'OpenRouter', catalog: true, baseUrl: 123 })).rejects.toThrow()
    // 超长端点
    await expect(handler({}, { name: 'OpenRouter', catalog: true, baseUrl: `https://x.test/${'a'.repeat(C().validation.providerUrlMaxLength)}` })).rejects.toThrow()
    // 端点含 NUL
    await expect(handler({}, { name: 'OpenRouter', catalog: true, baseUrl: 'https://x.test/\0' })).rejects.toThrow()
    // 非 http(s) 端点
    await expect(handler({}, { name: 'OpenRouter', catalog: true, baseUrl: 'ftp://x.test' })).rejects.toThrow()
  })

  it('provider:save：编辑的存量目录条目已不在目录清单 → 拒绝（不按普通供应商落盘）', async () => {
    const handler = getHandler('settings:provider:save')
    mockReadJson
      .mockResolvedValueOnce({ providers: [{ id: 'openrouter', catalog: true, name: 'OpenRouter' }] })
      .mockResolvedValueOnce({})
    // 目录清单已不含该条目（依赖升级后条目消失）：按「不在当前官方目录中」拒绝
    const providers = mockCatalogState.providers
    mockCatalogState.providers = []
    try {
      await expect(handler({}, { id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://x.test', api: 'openai-completions' }))
        .rejects.toThrow(C().settings.form.catalogUnknown)
    } finally {
      mockCatalogState.providers = providers
    }
  })

  describe('settings:tray:get|set（最小化到托盘）', () => {
    let trayRoot = ''
    beforeEach(async () => {
      trayRoot = await mkdtemp(join(tmpdir(), 'inkmind-settings-tray-'))
      await mkdir(join(trayRoot, '.inkmind'), { recursive: true })
      mockGetWorkspaceRoot.mockResolvedValue(trayRoot)
    })
    afterEach(async () => {
      if (trayRoot) await rm(trayRoot, { recursive: true, force: true }).catch(() => undefined)
      mockGetWorkspaceRoot.mockResolvedValue('/mock/root')
    })

    it('get：段缺失返回出厂缺省（关闭）', async () => {
      await expect(getHandler('settings:tray:get')({})).resolves.toEqual({ enabled: false })
    })

    it('root 未就绪：get/set 都拒绝（工作空间未初始化）', async () => {
      mockGetWorkspaceRoot.mockResolvedValue(null)
      await expect(getHandler('settings:tray:get')({})).rejects.toThrow('工作空间未初始化')
      await expect(getHandler('settings:tray:set')({}, { enabled: true })).rejects.toThrow('工作空间未初始化')
    })

    it('set：布尔意图落盘 settings.yaml 托盘段，get 读回一致', async () => {
      await expect(getHandler('settings:tray:set')({}, { enabled: true })).resolves.toEqual({ success: true, enabled: true })
      await expect(getHandler('settings:tray:get')({})).resolves.toEqual({ enabled: true })
      // 磁盘事实：settings.yaml 落了托盘段（namespace 与键名经 constants 真源）
      const raw = await readFile(join(trayRoot, '.inkmind', C().paths.settingsFile), 'utf-8')
      expect(raw).toContain(`${C().tray.settingsNamespace}:`)
      expect(raw).toContain('enabled: true')
    })

    it('set：enabled 非布尔 → 中文拒绝且不落盘（get 仍为缺省）', async () => {
      await expect(getHandler('settings:tray:set')({}, { enabled: 'yes' })).rejects.toThrow(C().tray.ui.saveFailed)
      await expect(getHandler('settings:tray:set')({}, null)).rejects.toThrow(C().tray.ui.saveFailed)
      await expect(getHandler('settings:tray:get')({})).resolves.toEqual({ enabled: false })
    })
  })
})