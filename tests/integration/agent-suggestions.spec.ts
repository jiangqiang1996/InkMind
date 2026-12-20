/**
 * 集成测试：代理空态快捷建议配置 IPC（registerSettingsIpc + 真实 fs）
 *
 * 验证：get 返回整表默认/持久化配置、save 逐代理归一化后落盘、自定义代理键随注册表存续
 * （未注册键读/写两侧均裁剪）、无工作空间降级、非法输入拒绝。与 selection-actions 同款真实文件系统模式。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../helpers/cleanup'
import { defaultAgentSuggestionsMap } from '../../src/shared/agent-suggestions'
import { C } from '../../src/shared/app-config.js'
import type { AgentSuggestionsMap } from '../../src/shared/agent-suggestions'

// 默认建议表真源 defaults/constants.json（与被测 IPC 归一回退同源；setup 已填充出厂常量）
const DEFAULT_AGENT_SUGGESTIONS = C().defaultAgentSuggestions

// vi.hoisted：vi.mock 工厂被提升到文件顶部，handlers/mockRoot 必须提前声明（项目约定，消除对求值顺序的隐式依赖）
const { handlers, mockRoot } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  mockRoot: { current: '' },
}))

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn)) },
  app: { getPath: vi.fn(() => 'C:/inkmind-fake-userdata') },
  safeStorage: { isEncryptionAvailable: vi.fn(() => false) },
}))

let root = ''

/** 写入自定义代理注册表（.inkmind/agents/custom-agents.json）：建议表键域裁剪的裁决依据 */
async function writeCustomAgents(ids: string[]): Promise<void> {
  await mkdir(join(root, '.inkmind', 'agents'), { recursive: true })
  await writeFile(join(root, '.inkmind', 'agents', 'custom-agents.json'), JSON.stringify({
    agents: ids.map(id => ({ id, name: `代理${id}`, instructions: `你叫${id}。`, scope: 'both' })),
  }, null, 2), 'utf-8')
}

vi.mock('../../src/main/fs/workspace-init.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/fs/workspace-init')>()
  return { ...actual, getWorkspaceRoot: vi.fn(async () => mockRoot.current || null) }
})

const mockWindowManager = {
  getNovelIdByWebContents: vi.fn(),
  getWebContents: vi.fn(() => ({ send: vi.fn() })),
  broadcastRendererConfigChanged: vi.fn(),
} as unknown as import('../../src/main/window-manager.js').WindowManager

beforeEach(async () => {
  handlers.clear()
  root = await mkdtemp(join(tmpdir(), 'inkmind-int-suggestions-'))
  mockRoot.current = root
  await mkdir(join(root, '.inkmind'), { recursive: true })
  const mod = await import('../../src/main/ipc/settings.js')
  mod.registerSettingsIpc(mockWindowManager)
  // registerSettingsIpc 为同步函数，返回时 get/save 两个通道均已注册；同步断言即可
  expect(handlers.has('settings:agent-suggestions:get') && handlers.has('settings:agent-suggestions:save')).toBe(true)
})

afterEach(async () => {
  await rmWithRetry(root)
})

describe('代理空态快捷建议 IPC', () => {
  it('未配置时 get 返回整表默认建议', async () => {
    const get = handlers.get('settings:agent-suggestions:get')!
    const result = await get() as { suggestions: AgentSuggestionsMap }
    expect(result.suggestions['novel-writer']).toEqual(DEFAULT_AGENT_SUGGESTIONS['novel-writer'])
    expect(result.suggestions['novel-outline']).toEqual(DEFAULT_AGENT_SUGGESTIONS['novel-outline'])
  })

  it('save 持久化后 get 返回保存的配置（单代理覆盖、其余代理保持默认）', async () => {
    const save = handlers.get('settings:agent-suggestions:save')!
    const get = handlers.get('settings:agent-suggestions:get')!
    const payload = defaultAgentSuggestionsMap()
    payload['novel-writer'] = [
      { id: 'custom-1', text: '用武侠风格续写' },
      { id: 'builtin-writer-polish', text: '极简化润色' },
    ]
    const saved = await save(null, { suggestions: payload }) as { success: boolean }
    expect(saved.success).toBe(true)

    const result = await get() as { suggestions: AgentSuggestionsMap }
    expect(result.suggestions['novel-writer']).toHaveLength(2)
    expect(result.suggestions['novel-writer'][0]).toMatchObject({ id: 'custom-1', text: '用武侠风格续写' })
    expect(result.suggestions['novel-writer'][1]).toMatchObject({ id: 'builtin-writer-polish', text: '极简化润色' })
    expect(result.suggestions['novel-general']).toEqual(DEFAULT_AGENT_SUGGESTIONS['novel-general'])

    // 真实落盘验证
    const onDisk = JSON.parse(await readFile(join(root, '.inkmind', 'agent-suggestions.json'), 'utf-8')) as AgentSuggestionsMap
    expect(onDisk['novel-writer']).toHaveLength(2)
    expect(onDisk['novel-writer'][0].text).toBe('用武侠风格续写')
  })

  it('save 过滤非法项（空白文案）并逐代理归一', async () => {
    const save = handlers.get('settings:agent-suggestions:save')!
    const result = await save(null, {
      suggestions: {
        'novel-writer': [
          { id: 'ok', text: '有效' },
          { id: 'bad', text: '   ' },
        ],
      },
    }) as { suggestions: AgentSuggestionsMap }
    expect(result.suggestions['novel-writer']).toHaveLength(1)
    expect(result.suggestions['novel-writer'][0].id).toBe('ok')
  })

  it('save 单代理全空时该代理回退默认配置', async () => {
    const save = handlers.get('settings:agent-suggestions:save')!
    const result = await save(null, { suggestions: { 'novel-writer': [{ text: '' }] } }) as { suggestions: AgentSuggestionsMap }
    expect(result.suggestions['novel-writer']).toEqual(DEFAULT_AGENT_SUGGESTIONS['novel-writer'])
  })

  it('自定义代理键随注册表存续：save 保留已注册键并落盘，get 原样返回', async () => {
    await writeCustomAgents(['my-agent'])
    const save = handlers.get('settings:agent-suggestions:save')!
    const get = handlers.get('settings:agent-suggestions:get')!
    // 尚未配置过的新注册代理：get 按通用代理种子补齐（键集 = 内置 ∪ 注册表），用户打开面板即有可编辑起点
    const seeded = await get() as { suggestions: AgentSuggestionsMap }
    expect(seeded.suggestions['my-agent']).toEqual(DEFAULT_AGENT_SUGGESTIONS['novel-general'])

    const saved = await save(null, {
      suggestions: { ...defaultAgentSuggestionsMap(), 'my-agent': [{ id: 'c1', text: '按我的规格改写' }] },
    }) as { suggestions: AgentSuggestionsMap }
    expect(saved.suggestions['my-agent']).toEqual([{ id: 'c1', text: '按我的规格改写' }])

    const onDisk = JSON.parse(await readFile(join(root, '.inkmind', 'agent-suggestions.json'), 'utf-8')) as AgentSuggestionsMap
    expect(onDisk['my-agent']).toEqual([{ id: 'c1', text: '按我的规格改写' }])

    const result = await get() as { suggestions: AgentSuggestionsMap }
    expect(result.suggestions['my-agent']).toEqual([{ id: 'c1', text: '按我的规格改写' }])
  })

  it('未注册的自定义代理键（代理已删除）读/写两侧均裁剪，磁盘不留残留键', async () => {
    await writeCustomAgents(['my-agent'])
    const save = handlers.get('settings:agent-suggestions:save')!
    const get = handlers.get('settings:agent-suggestions:get')!
    const saved = await save(null, {
      suggestions: { ...defaultAgentSuggestionsMap(), 'my-agent': [{ id: 'c1', text: '保留' }], 'ghost-agent': [{ id: 'g1', text: '幽灵' }] },
    }) as { suggestions: AgentSuggestionsMap }
    expect(saved.suggestions['my-agent']).toEqual([{ id: 'c1', text: '保留' }])
    expect('ghost-agent' in saved.suggestions).toBe(false)

    const onDisk = JSON.parse(await readFile(join(root, '.inkmind', 'agent-suggestions.json'), 'utf-8')) as AgentSuggestionsMap
    expect('ghost-agent' in onDisk).toBe(false)

    // 磁盘上残留的未注册键（手工编辑）读侧同样裁剪
    onDisk['ghost-agent'] = [{ id: 'g2', text: '手工塞入' }]
    await writeFile(join(root, '.inkmind', 'agent-suggestions.json'), JSON.stringify(onDisk, null, 2), 'utf-8')
    const result = await get() as { suggestions: AgentSuggestionsMap }
    expect('ghost-agent' in result.suggestions).toBe(false)
  })

  it('save 参数无效时抛错', async () => {
    const save = handlers.get('settings:agent-suggestions:save')!
    await expect(save(null, null)).rejects.toThrow('代理快捷建议参数无效')
    await expect(save(null, { notSuggestions: true })).rejects.toThrow('代理快捷建议参数无效')
    await expect(save(null, { suggestions: [] })).rejects.toThrow('代理快捷建议参数无效')
  })

  it('配置文件损坏时 get 回退默认（自愈）', async () => {
    await writeFile(join(root, '.inkmind', 'agent-suggestions.json'), 'not-json{{', 'utf-8')
    const get = handlers.get('settings:agent-suggestions:get')!
    const result = await get() as { suggestions: AgentSuggestionsMap }
    expect(result.suggestions['novel-general']).toEqual(DEFAULT_AGENT_SUGGESTIONS['novel-general'])
  })

  it('无工作空间时 get 与 save 均抛错（口径统一，避免可编辑不可保存的死路）', async () => {
    mockRoot.current = ''
    const get = handlers.get('settings:agent-suggestions:get')!
    const save = handlers.get('settings:agent-suggestions:save')!
    await expect(get()).rejects.toThrow('工作空间未初始化')
    await expect(save(null, { suggestions: defaultAgentSuggestionsMap() })).rejects.toThrow('工作空间未初始化')
  })
})
