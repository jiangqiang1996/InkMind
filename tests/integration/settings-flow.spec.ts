/**
 * 集成测试：设置/工作空间/技能 IPC + 真实 fs
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { rmWithRetry } from '../helpers/cleanup'
import type { WindowManager } from '../../src/main/window-manager.js'

// vi.hoisted：mock 工厂引用的变量必须提前声明，消除对求值顺序的隐式依赖（项目约定）
const { handlers, state, registry } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  state: { userData: '', workspaceRoot: '' },
  // 工具绑定面板的两条真源：本次运行注册表（dsh tools.schemas()）。集成环境无引导，
  // 真实 runtimeToolNames() 恒返回空数组，故在此给一份确定的注册面供绑定求交/校验使用。
  registry: {
    tools: ['read', 'write', 'shell', 'web_search', 'mcp__files__read_file', 'mcp__files__write_file'],
  },
}))

// 只覆盖注册面两个读取口，其余具名出口保持真实（importOriginal 展开）
vi.mock('../../src/main/agent/dsh-runtime.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/dsh-runtime.js')>()
  return {
    ...actual,
    runtimeToolNames: vi.fn(() => [...registry.tools]),
    runtimeToolSchemas: vi.fn(() => registry.tools.map(name => ({ name, description: `${name} 工具` }))),
  }
})

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn)) },
  app: { getPath: vi.fn(() => state.userData) },
  // safeStorage 桩：可用加密通道（真实契约——加密不可用时主进程拒绝保存 API Key，
  // 不再回退明文前缀；不可用分支由 unit/safe-storage.spec.ts 单独钉住）。
  // 桩实现做可逆倒序 + base64，使断言「落盘值不含明文 Key」有意义
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => Buffer.from([...value].reverse().join(''), 'utf-8')),
    decryptString: vi.fn((buffer: Buffer) => [...buffer.toString('utf-8')].reverse().join('')),
  },
  // 仅满足 workspace.ts 的模块导入；实例化路径（notification:show）不在本套件触发，补 show 桩防御意外调用
  Notification: class { show = vi.fn() },
  dialog: { showOpenDialog: vi.fn().mockResolvedValue({ canceled: true, filePaths: [] }) },
}))

import { C } from '../../src/shared/app-config.js'
import { writeAppConfig } from '../../src/main/fs/workspace-init.js'
import { readBundledToolBindings } from '../../src/main/fs/builtin-defaults.js'
import { seedWorkspaceDefaults } from '../../src/main/fs/workspace-seed.js'
import { registerSettingsIpc, defaultAgentBindings } from '../../src/main/ipc/settings.js'
import { registerWorkspaceIpc } from '../../src/main/ipc/workspace.js'
import { registerSkillsIpc } from '../../src/main/ipc/skills.js'
import { loadSkillBindings } from '../../src/main/skills/skills-manager.js'
import { registerStatusIpc } from '../../src/main/ipc/status.js'
import { StatusStore } from '../../src/main/fs/status-store.js'

const mockWindowManager = {
  getNovelCwd: vi.fn(() => state.workspaceRoot),
  getNovelCwdByEvent: vi.fn(() => state.workspaceRoot),
  getNovelIdByWebContents: vi.fn(() => 'ws-novel'),
  // sender 归属校验桩（skills.ts requireKnownRenderer）：测试事件恒视为已知窗口
  isKnownRenderer: vi.fn(() => true),
  closeNovelWindow: vi.fn(),
  getListWebContents: vi.fn(() => null),
  broadcastRendererConfigChanged: vi.fn(),
} as unknown as WindowManager

function h(channel: string) {
  const fn = handlers.get(channel)
  if (!fn) throw new Error(`handler missing: ${channel}`)
  return fn
}

beforeEach(async () => {
  handlers.clear()
  state.userData = await mkdtemp(join(tmpdir(), 'inkmind-int-set-user-'))
  state.workspaceRoot = join(await mkdtemp(join(tmpdir(), 'inkmind-int-set-ws-')), 'ws')
  await mkdir(state.workspaceRoot, { recursive: true })
  // 新契约：writeAppConfig 不触发种子（种子在 initWorkspace/setWorkspaceRoot 层）——工作空间从纯出厂状态起步；
  // 矩阵/提示词全量文件缺失时 effectiveXxx 回退出厂捆绑（自愈），技能列表只含用例手工写入的条目
  await writeAppConfig({ workspaceRoot: state.workspaceRoot, novels: [], uiPreferences: {} })
  registerSettingsIpc(mockWindowManager)
  registerWorkspaceIpc(mockWindowManager)
  registerSkillsIpc(mockWindowManager)
  registerStatusIpc(mockWindowManager)
})

afterEach(async () => {
  // 判空守卫：beforeEach 部分失败时字段可能仍为空串，dirname('') 会退化为 '.'；
  // rmWithRetry 侧另有 tmpdir 前缀守卫兜底（helpers/cleanup.ts），此处跳过避免 afterEach 抛错掩盖原始失败
  if (state.userData) await rmWithRetry(state.userData)
  // workspaceRoot 是 mkdtemp 目录下的 ws 子目录，清理整个临时父目录避免残留
  if (state.workspaceRoot) await rmWithRetry(dirname(state.workspaceRoot))
})

describe('供应商与模型管理', () => {
  it('provider save → list → delete 全流程（含 API Key 加密落盘）', async () => {
    await h('settings:provider:save')(undefined, { name: '测试供应商', apiKey: 'sk-secret', baseUrl: 'https://api.test/v1', api: 'openai-completions' })
    const listed = await h('settings:provider:list')(undefined, undefined) as Array<{ id: string; name: string; hasApiKey: boolean; readonly?: boolean }>
    // 全流程断言只针对用户自建条目；目录供应商可能带只读标记
    const providers = listed.filter(p => !p.readonly)
    expect(providers).toHaveLength(1)
    expect(providers[0].hasApiKey).toBe(true)
    // auth.json 迁移到 .inkmind/local/（用户环境绑定，不可跨用户迁移）
    const auth = JSON.parse(await readFile(join(state.workspaceRoot, '.inkmind', 'local', 'auth.json'), 'utf-8'))
    // 密文为 safeStorage 桩的 base64 输出；不再存在 plain: 明文前缀形态
    expect(Object.values(auth)[0]).not.toMatch(/^plain:/)
    expect(Buffer.from(String(Object.values(auth)[0]), 'base64').toString('utf-8')).not.toContain('sk-secret')

    await h('settings:provider:delete')(undefined, { id: providers[0].id })
    expect((((await h('settings:provider:list')(undefined, undefined)) as Array<{ readonly?: boolean }>).filter(p => !p.readonly))).toHaveLength(0)
  })

  it('model save/discover 与 binding 保存', async () => {
    await h('settings:provider:save')(undefined, { name: 'P1', apiKey: 'k', baseUrl: 'https://api.test/v1', api: 'openai-completions' })
    const listedP = await h('settings:provider:list')(undefined, undefined) as Array<{ id: string; readonly?: boolean }>
    const pid = listedP.filter(p => !p.readonly)[0].id
    await h('settings:model:save')(undefined, { providerId: pid, models: [{ id: 'm1', name: 'Model 1' }] })
    // 重复 id 应抛错
    await expect(h('settings:model:save')(undefined, { providerId: pid, models: [{ id: 'm1' }] })).rejects.toThrow()
    // 替换模式
    await h('settings:model:save')(undefined, { providerId: pid, models: [{ id: 'm1', name: 'Model 1' }], replace: true })
    const list = await h('settings:model:list')(undefined, undefined) as { models: Array<{ id: string }> }
    expect(list.models[0].id).toBe(`${pid}:m1`)

    // 绑定保存与读取
    await h('settings:binding:save')(undefined, { defaultModelId: `${pid}:m1`, bindings: [] })
    const bindings = await h('settings:binding:get')(undefined, undefined) as { defaultModelId: string; bindings: unknown[] }
    // 内置代理数量以源码导出的 defaultAgentBindings() 为准，代理清单变化时自动对齐
    expect(bindings.bindings.length).toBe(defaultAgentBindings().length)
  })

  it('tool-bindings get：全部内置代理同表逐项维护，绑定 × 注册表求交后得可见工具', async () => {
    const get = await h('settings:tool-bindings:get')(undefined, undefined) as {
      tools: Array<{ name: string; mcp: boolean; mcpServer?: string }>
      mcpServers: Array<{ name: string; wildcard: string; tools: string[]; connected: boolean }>      agents: Array<{ agentId: string; agentName: string; bindings: string[]; factoryBindings: string[]; allowedTools: string[] }>
    }
    // 工具目录即本次运行注册表（宿主不再持有出厂工具词表）
    expect(get.tools.map(tool => tool.name).sort()).toEqual([...registry.tools].sort())
    expect(get.tools.find(tool => tool.name === 'mcp__files__read_file')).toMatchObject({ mcp: true, mcpServer: 'files' })
    // 每个内置代理一行，行数与代理清单同源
    expect(get.agents.map(row => row.agentId).sort()).toEqual(defaultAgentBindings().map(([agentId]) => agentId).sort())

    const factory = await readBundledToolBindings()
    const generalRow = get.agents.find(row => row.agentId === C().agents.novelGeneralId)!
    // 通用代理与其余内置代理同表逐项维护：出厂即有绑定清单，勾选值全量生效、可逐项取消
    expect(generalRow.factoryBindings).toEqual(factory[C().agents.novelGeneralId])
    expect(generalRow.bindings).toEqual(factory[C().agents.novelGeneralId])
    expect(generalRow.allowedTools.sort()).toEqual(factory[C().agents.novelGeneralId].filter(tool => registry.tools.includes(tool)).sort())
    // 委派族在通用代理的清单内（不再有全集豁免旁路）
    expect(generalRow.bindings).toContain(C().agents.delegationToolName)

    // 具体代理：出厂绑定 × 注册表求交，指向未注册工具的条目静默失效（不产生「配了但看不到」错觉）
    const writerRow = get.agents.find(row => row.agentId === 'novel-writer')!
    expect(writerRow.factoryBindings).toEqual(factory['novel-writer'])
    expect(writerRow.allowedTools.sort()).toEqual(factory['novel-writer'].filter(tool => registry.tools.includes(tool)).sort())
    // 正文事务车道在正文创作代理出厂绑定内
    expect(writerRow.factoryBindings).toContain('chapter_write')
    // 未配置任何 MCP 服务器：mcp__ 前缀工具不进目录行，通配项也无从保存
    expect(get.mcpServers).toEqual([])
  })

  it('tool-bindings save：全量落盘 tool-bindings.json 并即时生效，非法形态整行拒绝', async () => {
    const file = join(state.workspaceRoot, '.inkmind', 'agents', C().paths.toolBindingsFile)
    const saved = await h('settings:tool-bindings:save')(undefined, {
      rows: [{ agentId: 'novel-writer', bindings: ['read', 'write'] }],
    }) as { success: boolean }
    expect(saved.success).toBe(true)
    const onDisk = JSON.parse(await readFile(file, 'utf-8')) as { bindings: Record<string, string[]> }
    expect(onDisk.bindings['novel-writer']).toEqual(['read', 'write'])
    // 全量覆盖语义：未提交的代理保持出厂值（effectiveToolBindings 回落捆绑）
    const factory = await readBundledToolBindings()
    expect(onDisk.bindings['novel-worldview']).toEqual(factory['novel-worldview'])
    // 生效回读：allowedTools 随之收敛到新绑定
    const after = await h('settings:tool-bindings:get')(undefined, undefined) as {
      agents: Array<{ agentId: string; bindings: string[]; allowedTools: string[] }>
    }
    expect(after.agents.find(row => row.agentId === 'novel-writer')!.allowedTools).toEqual(['read', 'write'])

    // 形态校验：精确工具名必须命中本次注册表
    await expect(h('settings:tool-bindings:save')(undefined, { rows: [{ agentId: 'novel-writer', bindings: ['不存在的工具'] }] })).rejects.toThrow('工具不存在或当前不可用')
    // 未知代理 / 非数组 rows 直接拒绝
    await expect(h('settings:tool-bindings:save')(undefined, { rows: [{ agentId: 'no-such-agent', bindings: [] }] })).rejects.toThrow()
    await expect(h('settings:tool-bindings:save')(undefined, { rows: 'nope' })).rejects.toThrow('工具绑定参数无效')
    // 通用代理与其余代理同表逐项维护：勾选值全量生效（保存即收窄到提交清单，无豁免旁路）
    await h('settings:tool-bindings:save')(undefined, { rows: [{ agentId: C().agents.novelGeneralId, bindings: ['read'] }] })
    const withGeneral = await h('settings:tool-bindings:get')(undefined, undefined) as {
      agents: Array<{ agentId: string; bindings: string[]; allowedTools: string[] }>
    }
    expect(withGeneral.agents.find(row => row.agentId === C().agents.novelGeneralId)!.bindings).toEqual(['read'])
    expect(withGeneral.agents.find(row => row.agentId === C().agents.novelGeneralId)!.allowedTools).toEqual(['read'])
    // 失败的保存不得污染既有绑定
    expect(JSON.parse(await readFile(file, 'utf-8')).bindings['novel-writer']).toEqual(['read', 'write'])
  })

  it('tool-bindings save：未注册工具整行拒绝，平台双名（pwsh/bash）保留（真实 fs）', async () => {
    const file = join(state.workspaceRoot, '.inkmind', 'agents', C().paths.toolBindingsFile)
    // 平台双名不在本次注册表也可保存（跨平台设置包不丢目标工具名）
    const saved = await h('settings:tool-bindings:save')(undefined, {
      rows: [{ agentId: 'novel-writer', bindings: ['read', 'pwsh', 'bash'] }],
    }) as { success: boolean }
    expect(saved.success).toBe(true)
    const onDisk = JSON.parse(await readFile(file, 'utf-8')) as { bindings: Record<string, string[]> }
    expect(onDisk.bindings['novel-writer']).toEqual(['read', 'pwsh', 'bash'])
    // 未注册且非平台/内置的可选名整行拒绝，不污染既有绑定
    await expect(h('settings:tool-bindings:save')(undefined, {
      rows: [{ agentId: 'novel-writer', bindings: ['read', 'no-such-tool'] }],
    })).rejects.toThrow('工具不存在或当前不可用')
    const after = JSON.parse(await readFile(file, 'utf-8')) as { bindings: Record<string, string[]> }
    expect(after.bindings['novel-writer']).toEqual(['read', 'pwsh', 'bash'])
  })

  it('workspace get 与 model discover', async () => {
    const ws = await h('settings:workspace:get')(undefined, undefined) as { path: string }
    expect(ws.path).toBe(state.workspaceRoot)
    // discover：供应商不存在
    await expect(h('settings:model:discover')(undefined, { providerId: 'nope' })).rejects.toThrow('供应商不存在')
  })
})

describe('全局设置保存（MCP 结构校验，真实 fs）', () => {
  it('合法配置落 settings.yaml namespace；被 parseMcpConfig 剔除的条目拒绝落盘且不覆盖既有内容', async () => {
    const settingsPath = join(state.workspaceRoot, '.inkmind', 'settings.yaml')
    const readMcpSection = async () => {
      const yaml = await import('yaml')
      const doc = yaml.parse(await readFile(settingsPath, 'utf-8')) as { 'inkmind-mcp'?: { servers?: Record<string, unknown> } } | null
      return doc?.['inkmind-mcp']?.servers ?? {}
    }
    // 合法空 servers：通过校验并落盘（空 servers 不触发任何 MCP 进程 spawn）
    await h('settings:global:save')(undefined, { mcp: JSON.stringify({ servers: {} }) })
    expect(await readMcpSection()).toEqual({})
    // 缺 command 的条目会被 parseMcpConfig 静默剔除（服务器永不启动）：保存入口点名拒绝
    await expect(h('settings:global:save')(undefined, { mcp: JSON.stringify({ servers: { bad: { args: ['-y'] } } }) }))
      .rejects.toThrow('MCP 服务器 bad 配置无效')
    expect(await readMcpSection()).toEqual({})
    // 合法条目落盘 namespace（stdio 传输归一形状）
    await h('settings:global:save')(undefined, { mcp: JSON.stringify({ servers: { ok: { command: 'node', args: ['-v'] } } }) })
    expect(await readMcpSection()).toEqual({ ok: { transport: 'stdio', command: 'node', args: ['-v'], env: {}, disabled: false } })
  })
})

describe('status 跟踪 IPC', () => {
  it('status set 落盘后可经 StatusStore 读回', async () => {
    // cwd 由 getNovelCwdByEvent 解析（本套件 mock 恒为 workspaceRoot），handler 不读 payload 的 novelId；
    // status.json 落在 workspaceRoot/.inkmind（自愈创建），无需预置章节目录/文件。
    // status:get 通道已删除：读回走 StatusStore.load + getChapter 直接断言
    await h('status:set')(undefined, { path: '正文/0001-开端.txt', kind: 'file', status: 'locked' })
    const store = await StatusStore.load(state.workspaceRoot)
    expect(store.getStatus('正文/0001-开端.txt', 'file').status).toBe('locked')
  })

  it('并发状态更新不会丢失任一章节记录', async () => {
    await mkdir(join(state.workspaceRoot, '正文'), { recursive: true })
    await Promise.all([
      h('status:set')(undefined, { path: '正文/第一章.txt', kind: 'file', status: 'locked' }),
      h('status:set')(undefined, { path: '正文/第二章.txt', kind: 'file', status: 'unlocked' }),
    ])

    const status = JSON.parse(await readFile(join(state.workspaceRoot, '.inkmind', 'status.json'), 'utf-8'))
    expect(status.files['正文/第一章.txt'].status).toBe('locked')
    expect(status.files['正文/第二章.txt'].status).toBe('unlocked')
  })
})

describe('skills IPC（真实 fs）', () => {
  it('列出/绑定/卸载（技能仅工作空间单一来源，无内置源）', async () => {
    const skillDir = join(state.workspaceRoot, '.inkmind', 'skills', 'demo')
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, 'skill.json'), JSON.stringify({ id: 'demo', name: '演示技能', description: '演示用技能' }), 'utf-8')
    await writeFile(join(skillDir, 'SKILL.md'), '演示指令', 'utf-8')
    // 工作空间未种子：列表只含手工写入的 demo
    const list = await h('skill:list')({ sender: {} }, undefined) as { skills: Array<{ id: string; source: string }> }
    expect(list.skills.map(s => s.id)).toEqual(['demo'])
    expect(list.skills[0].source).toBe('workspace')
    // 绑定 = 工作空间 agents/skill-bindings.json 全量文件（{ bindings } 形状）：保存后整体落盘并生效
    await h('skill:bindings:save')({ sender: {} }, { bindings: { 'novel-writer': ['demo'] } })
    const bindingsPath = join(state.workspaceRoot, '.inkmind', 'agents', 'skill-bindings.json')
    const defaultBindings = await loadSkillBindings(join(state.workspaceRoot, '.inkmind'))
    const savedBindings = JSON.parse(await readFile(bindingsPath, 'utf-8')) as { bindings: Record<string, string[]> }
    expect(savedBindings.bindings['novel-writer']).toEqual(['demo'])
    expect(savedBindings.bindings['novel-general']).toEqual(defaultBindings['novel-general'])
    // 作用域裁决：writer 为 novel 域代理，经小说窗 sender（windowManager 桩恒反查命中）发起查询
    const forAgent = await h('skill:for-agent')({ sender: {} }, { agentId: 'novel-writer' }) as { skills: Array<{ id: string }> }
    expect(forAgent.skills.map(s => s.id)).toEqual(['demo'])
    // 工作空间技能可卸载，且各代理绑定引用同步清理
    await h('skill:uninstall')({ sender: {} }, { skillId: 'demo' })
    expect(existsSync(skillDir)).toBe(false)
    const afterUninstall = JSON.parse(await readFile(bindingsPath, 'utf-8')) as { bindings: Record<string, string[]> }
    expect(afterUninstall.bindings['novel-writer']).toEqual([])
    expect(afterUninstall.bindings['novel-general']).toEqual(defaultBindings['novel-general'])
  })

  it('种子后出厂技能可卸载（与用户自装技能同权）', async () => {
    // 一次性出厂种子：捆绑技能复制进 .inkmind/skills/，成为普通 workspace 技能
    await seedWorkspaceDefaults(state.workspaceRoot, join(state.workspaceRoot, '.inkmind'))
    const seeded = await h('skill:list')({ sender: {} }, undefined) as { skills: Array<{ id: string; source: string }> }
    expect(seeded.skills.some(s => s.id === 'write-body' && s.source === 'workspace')).toBe(true)
    // 出厂技能无卸载拒绝分支：直接删除成功，列表不再包含
    await h('skill:uninstall')({ sender: {} }, { skillId: 'write-body' })
    expect(existsSync(join(state.workspaceRoot, '.inkmind', 'skills', 'write-body'))).toBe(false)
    const after = await h('skill:list')({ sender: {} }, undefined) as { skills: Array<{ id: string }> }
    expect(after.skills.some(s => s.id === 'write-body')).toBe(false)
  })
})
