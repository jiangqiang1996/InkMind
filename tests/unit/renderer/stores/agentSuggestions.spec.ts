/**
 * 代理空态快捷建议 store 行为单测。
 *
 * 覆盖：load/save 与 settings IPC 的数据流（整表归一化回填/错误降级默认）、
 * saving 并发互斥、loadedOnce 状态翻转、suggestionsFor 按代理取表（含自定义代理）、
 * 空代理兜底、缺键回退出厂表。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useAgentSuggestionsStore } from '../../../../src/renderer/stores/agentSuggestions'
import { defaultAgentSuggestionsMap } from '../../../../src/shared/agent-suggestions'
import { C } from '../../../../src/shared/app-config'
import type { AgentSuggestionsMap } from '../../../../src/shared/agent-suggestions'

// 默认建议表真源 defaults/constants.json（与被测 store 归一回退同源；setup 已填充出厂常量）
const DEFAULT_AGENT_SUGGESTIONS = C().defaultAgentSuggestions

type GetResult = { suggestions: AgentSuggestionsMap }
type SaveResult = { suggestions: AgentSuggestionsMap }

interface SettingsIpc {
  agentSuggestionsGet: () => Promise<GetResult>
  agentSuggestionsSave: (data: unknown) => Promise<SaveResult>
}

/** 注入 store 依赖的 window.inkmind.settings IPC mock */
function mockIpc(get: GetResult, save?: (data: unknown) => SaveResult | Promise<SaveResult>) {
  // 默认实现模拟真实 IPC 行为：归一化后原样回传（真实端返回 { success, suggestions }，
  // store 只消费 suggestions 字段）；避免默认路径返回空表掩盖回填归一化问题。
  const saveMock = vi.fn(async (data: unknown) => (save ? await save(data) : (data as SaveResult)))
  const settings: SettingsIpc = {
    agentSuggestionsGet: vi.fn().mockResolvedValue(get),
    agentSuggestionsSave: saveMock,
  }
  globalThis.window = { inkmind: { settings } } as unknown as Window & typeof globalThis & { inkmind: { settings: SettingsIpc } }
  return { saveMock }
}

function mockFailingGet(error: Error): void {
  const settings = {
    agentSuggestionsGet: vi.fn(async () => {
      throw error
    }),
    agentSuggestionsSave: vi.fn(),
  }
  globalThis.window = { inkmind: { settings } } as unknown as Window & typeof globalThis & {
    inkmind: { settings: SettingsIpc }
  }
}

/** 仅覆盖 writer 代理的自定义表，其余代理留空验证逐代理归一 */
function customMap(): AgentSuggestionsMap {
  const map = defaultAgentSuggestionsMap()
  map['novel-writer'] = [{ id: 'custom-w', text: '用武侠风格续写' }]
  return map
}

describe('代理空态快捷建议 store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('初始状态：默认整表、未加载', () => {
    mockIpc({ suggestions: customMap() })
    const store = useAgentSuggestionsStore()
    expect(store.loadedOnce).toBe(false)
    expect(store.suggestions['novel-writer']).toEqual(DEFAULT_AGENT_SUGGESTIONS['novel-writer'])
  })

  it('load 拉取并归一化远端整表，翻转 loadedOnce', async () => {
    mockIpc({ suggestions: customMap() })
    const store = useAgentSuggestionsStore()
    await store.load()
    expect(store.loadedOnce).toBe(true)
    expect(store.suggestions['novel-writer']).toEqual([{ id: 'custom-w', text: '用武侠风格续写' }])
    // 未覆盖的代理回退默认
    expect(store.suggestions['novel-general']).toEqual(DEFAULT_AGENT_SUGGESTIONS['novel-general'])
  })

  it('load 失败降级默认整表并记录错误，loadedOnce 不置位（允许重试）', async () => {
    mockFailingGet(new Error('IPC 断开'))
    const store = useAgentSuggestionsStore()
    await store.load()
    expect(store.loadedOnce).toBe(false)
    expect(store.error).toBe('IPC 断开')
    expect(store.suggestions['novel-writer']).toEqual(DEFAULT_AGENT_SUGGESTIONS['novel-writer'])
  })

  it('load 非法响应归一化回退默认（自愈）', async () => {
    mockIpc({ suggestions: 'not-a-map' as unknown as AgentSuggestionsMap })
    const store = useAgentSuggestionsStore()
    await store.load()
    expect(store.suggestions).toEqual(defaultAgentSuggestionsMap())
  })

  it('save 成功：保存并回填归一化结果，返回 true', async () => {
    const remote = customMap()
    const { saveMock } = mockIpc({ suggestions: defaultAgentSuggestionsMap() }, async () => ({ suggestions: remote }))
    const store = useAgentSuggestionsStore()
    const ok = await store.save(remote)
    expect(ok).toBe(true)
    expect(saveMock).toHaveBeenCalledWith({ suggestions: remote })
    expect(store.suggestions['novel-writer']).toEqual(remote['novel-writer'])
  })

  it('save 失败：记录错误返回 false，保持原配置', async () => {
    mockIpc({ suggestions: defaultAgentSuggestionsMap() }, async () => {
      throw new Error('工作空间未初始化')
    })
    const store = useAgentSuggestionsStore()
    const ok = await store.save(customMap())
    expect(ok).toBe(false)
    expect(store.error).toBe('工作空间未初始化')
    expect(store.suggestions).toEqual(defaultAgentSuggestionsMap())
  })

  it('save 并发互斥：saving 期间第二次调用直接拒绝', async () => {
    let release: (() => void) | null = null
    mockIpc({ suggestions: defaultAgentSuggestionsMap() }, () => new Promise<SaveResult>(resolve => {
      release = () => resolve({ suggestions: customMap() })
    }))
    const store = useAgentSuggestionsStore()
    const first = store.save(customMap())
    const second = await store.save(customMap())
    expect(second).toBe(false)
    release!()
    expect(await first).toBe(true)
  })

  it('suggestionsFor 按代理取表；空代理返回空列表', async () => {
    mockIpc({ suggestions: customMap() })
    const store = useAgentSuggestionsStore()
    await store.load()
    expect(store.suggestionsFor('novel-writer')).toEqual([{ id: 'custom-w', text: '用武侠风格续写' }])
    expect(store.suggestionsFor(null)).toEqual([])
  })

  it('自定义代理与内置代理同表：切换到自定义代理取其专属集合', async () => {
    const map = customMap()
    map['my-agent'] = [{ id: 'c1', text: '按我的规格改写' }]
    mockIpc({ suggestions: map })
    const store = useAgentSuggestionsStore()
    await store.load()
    expect(store.suggestionsFor('my-agent')).toEqual([{ id: 'c1', text: '按我的规格改写' }])
    // 与内置代理互不串台：换回内置代理仍是自己的集合
    expect(store.suggestionsFor('novel-writer')).toEqual([{ id: 'custom-w', text: '用武侠风格续写' }])
  })

  it('load 在途期间 save 成功：迟到的 load 响应过期丢弃，不覆盖已保存的表', async () => {
    // 复现竞态：面板挂载触发 load，响应晚于设置页 save 返回——旧实现会用远端旧表覆盖用户刚保存的表
    let resolveGet: ((value: GetResult) => void) | null = null
    const settings = {
      agentSuggestionsGet: vi.fn(() => new Promise<GetResult>(resolve => { resolveGet = resolve })),
      agentSuggestionsSave: vi.fn(async (data: unknown) => data as SaveResult),
    }
    globalThis.window = { inkmind: { settings } } as unknown as Window & typeof globalThis & { inkmind: { settings: SettingsIpc } }
    const store = useAgentSuggestionsStore()
    const loading = store.load()
    const saved = customMap()
    expect(await store.save(saved)).toBe(true)
    // load 响应迟到：返回过期旧表
    resolveGet!({ suggestions: defaultAgentSuggestionsMap() })
    await loading
    expect(store.suggestions['novel-writer']).toEqual(saved['novel-writer'])
    expect(store.loadedOnce).toBe(true)
    expect(store.loading).toBe(false)
  })

  it('load 在途期间 save 成功后 load 失败：过期失败静默丢弃，不置 error 也不回退保存的表', async () => {
    let rejectGet: ((error: Error) => void) | null = null
    const settings = {
      agentSuggestionsGet: vi.fn(() => new Promise<GetResult>((_resolve, reject) => { rejectGet = reject })),
      agentSuggestionsSave: vi.fn(async (data: unknown) => data as SaveResult),
    }
    globalThis.window = { inkmind: { settings } } as unknown as Window & typeof globalThis & { inkmind: { settings: SettingsIpc } }
    const store = useAgentSuggestionsStore()
    const loading = store.load()
    const saved = customMap()
    expect(await store.save(saved)).toBe(true)
    rejectGet!(new Error('读取失败'))
    await loading
    // 版本守卫（C11）：save 已推进 saveVersion，在途 load 的失败属过期请求——
    // 置 error 会把「保存成功」的面板打回错误态，降级默认表会覆盖用户刚保存的表
    expect(store.error).toBeNull()
    expect(store.suggestions['novel-writer']).toEqual(saved['novel-writer'])
    expect(store.loading).toBe(false)
  })
})
