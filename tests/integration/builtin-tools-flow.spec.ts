/**
 * 内置工具（降得快 humanize_text / 朱雀检测 detect_ai_text）全链集成测试：
 * 工作空间真实文件系统 + 真实官方 dsh-tools 注册表 + 真实 settings 事件热重载。
 *
 * 通道形态：宿主自实现的官方工具（src/main/tools/**），经官方 defineTool 直注 registry，
 * 工具名是裸名（无 mcp__ 前缀）——不再有子进程、stdio 握手与入口产物。
 *
 * 验证面：
 *   B1 开关与密钥齐备：humanize_text 与 detect_ai_text 出现在 registry 且带描述；
 *   B2 单项关闭：只收该工具，另一工具不受影响（热注销，无需重启）；
 *   B3 清除密钥：无密钥即整体注销（注册了却每次调用失败不如缺席）；
 *   B4 工具名与出厂绑定表同源：绑定表里写的名字必须是本通道注册的名字；
 *   B5 dispose 后 registry 不再持有本通道工具（工作空间迁移路径不得留孤儿）。
 *
 * 仅 mock 外部边界（electron / 工作空间根）；不发起任何网络请求。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rmWithRetry } from '../helpers/cleanup'

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => 'C:/inkmind-fake-userdata'),
    getAppPath: vi.fn(() => process.cwd()),
    getVersion: vi.fn(() => '0.1.0'),
    isPackaged: false,
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(`ENC:${value}`, 'utf8'),
    decryptString: (buffer: Buffer) => {
      const text = buffer.toString('utf8')
      if (!text.startsWith('ENC:')) throw new Error('bad ciphertext')
      return text.slice(4)
    },
  },
}))

const mockRoot = vi.hoisted(() => ({ current: '' }))
vi.mock('../../src/main/fs/workspace-init', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/main/fs/workspace-init')>()
  return { ...actual, getWorkspaceRoot: vi.fn(async () => mockRoot.current) }
})

import { Context } from '@deepseek-ai/cordis'
import * as dshPrompt from '@deepseek-ai/dsh-system-prompt'
import * as dshTools from '@deepseek-ai/dsh-tools'
import * as dshSessionDataPersisted from '@deepseek-ai/dsh-session-data-persisted'
import * as dshSessionProjection from '@deepseek-ai/dsh-session-projection'
import * as dshToolRegistryNative from '@deepseek-ai/dsh-tool-registry-native'
import { C } from '../../src/shared/app-config.js'
import {
  attachBuiltinTools,
  disposeBuiltinTools,
  registeredBuiltinToolNames,
  saveBuiltinToolKey,
  builtinToolStatuses,
} from '../../src/main/tools/builtin-tools.js'
import { saveBuiltinToolIntent } from '../../src/main/settings/runtime-settings.js'

interface ToolsRegistry {
  get(name: string): unknown
  getAll(): Array<{ name: string; description?: string; parameters?: unknown }>
}

let root: string
let ctx: Context

function tools(): ToolsRegistry {
  const service = ctx.get('tools' as never) as ToolsRegistry | undefined
  if (!service) throw new Error('tools 服务未就绪')
  return service
}

function registryNames(): string[] {
  return tools().getAll().map(schema => schema.name)
}

/** 密钥 + 开关一起落盘（开关段重写驱动热重载，与 IPC 保存同序） */
async function configure(toolId: string, apiKey: string, enabled = true): Promise<void> {
  await saveBuiltinToolKey(join(root, '.inkmind'), toolId, apiKey)
  await saveBuiltinToolIntent(toolId, enabled)
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-builtin-tool-int-'))
  mockRoot.current = root
  await mkdir(join(root, '.inkmind'), { recursive: true })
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
  // 官方 register 的实际入口：ctx.tools.register（契约与 dsh-runtime 引导期同款）
  const service = ctx.get('tools' as never) as unknown as { register: (definition: never) => () => void }
  await attachBuiltinTools({ register: (definition: never) => service.register(definition) })
}, 60_000)

afterEach(async () => {
  disposeBuiltinTools()
  await ctx.fiber.dispose().catch(() => undefined)
  await rmWithRetry(root)
})

describe('内置工具全链', () => {
  it('B1: 密钥与开关齐备后两个工具出现在 registry（裸名 + 官方描述）', async () => {
    await configure('zhuque', 'sk-test-zhuque')
    await configure('jiang_de_kuai', 'sk-test-jdk')
    await vi.waitFor(() => {
      expect(registryNames()).toContain('humanize_text')
      expect(registryNames()).toContain('detect_ai_text')
    }, { timeout: 30_000, interval: 100 })
    const detect = tools().getAll().find(schema => schema.name === 'detect_ai_text')
    expect(detect?.description).toContain('检测')
    // 裸名即证据：本通道不再是 MCP 服务器
    expect(registryNames().some(name => name.startsWith('mcp__zhuque__'))).toBe(false)
  }, 60_000)

  it('B2: 单项关闭只收该工具，另一工具不受影响', async () => {
    await configure('zhuque', 'sk-test-zhuque')
    await configure('jiang_de_kuai', 'sk-test-jdk')
    await vi.waitFor(() => expect(registryNames()).toContain('detect_ai_text'), { timeout: 30_000, interval: 100 })
    await saveBuiltinToolIntent('zhuque', false)
    await vi.waitFor(() => expect(registryNames()).not.toContain('detect_ai_text'), { timeout: 30_000, interval: 100 })
    expect(registryNames()).toContain('humanize_text')
  }, 60_000)

  it('B3: 清除密钥即整体注销', async () => {
    await configure('zhuque', 'sk-test-zhuque')
    await vi.waitFor(() => expect(registryNames()).toContain('detect_ai_text'), { timeout: 30_000, interval: 100 })
    await saveBuiltinToolKey(join(root, '.inkmind'), 'zhuque', '')
    await saveBuiltinToolIntent('zhuque', true)
    await vi.waitFor(() => expect(registryNames()).not.toContain('detect_ai_text'), { timeout: 30_000, interval: 100 })
    // writing_params 仅为配置项（不注册为模型工具）；其余工具清除密钥后整体无注册项
    expect(registeredBuiltinToolNames()).toEqual([])
  }, 60_000)

  it('B4: 出厂绑定表里的内置工具名与本通道注册名同源', async () => {
    const bindingsPath = fileURLToPath(new URL('../../defaults/agents/tool-bindings.json', import.meta.url))
    const bindings = JSON.parse(await readFile(bindingsPath, 'utf8')) as { bindings: Record<string, string[]> }
    const declared = new Set(C().builtinTools.tools.filter(tool => !tool.configOnly && tool.toolName).map(tool => tool.toolName))
    // 多个代理都绑定了同一批内置工具：去重后必须与声明面完全一致（不许出现表里写了
    // 本通道不注册的名字，也不许声明了却没有任何出厂绑定引用）
    const referenced = new Set(Object.values(bindings.bindings).flat().filter(name => declared.has(name)))
    expect([...referenced].sort()).toEqual([...declared].sort())
  })

  it('B5: dispose 后 registry 不再持有本通道工具', async () => {
    await configure('zhuque', 'sk-test-zhuque')
    await vi.waitFor(() => expect(registryNames()).toContain('detect_ai_text'), { timeout: 30_000, interval: 100 })
    disposeBuiltinTools()
    expect(registryNames()).not.toContain('detect_ai_text')
    expect(registeredBuiltinToolNames()).toEqual([])
  }, 60_000)

  it('B0: 未配置任何密钥时不注册任何内置工具（状态面如实反映）', async () => {
    await saveBuiltinToolIntent('zhuque', true)
    expect(registryNames().filter(name => name === 'humanize_text' || name === 'detect_ai_text')).toEqual([])
    const statuses = await builtinToolStatuses()
    expect(statuses.every(status => status.hasKey === false)).toBe(true)
    expect(statuses.map(status => status.toolName)).toEqual(['humanize_text', 'detect_ai_text', ''])
  }, 60_000)
})
