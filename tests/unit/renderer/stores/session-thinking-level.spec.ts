/**
 * 会话临时思考变体单测（三个对话宿主共享同一口径：会话 > 绑定 > 目录默认档的取值链里，
 * 只有「会话级」是纯内存态——本文件钉住它的四条契约）：
 * 1) 写入归一：'auto' 与 null 同义（清空），其余词表档位原样存；
 * 2) 能力源：档位选择器的能力来自「会话临时模型 ?? 生效模型」在同一次清单里的明细；
 * 3) 不落盘 + 随会话轮换清空：发送请求携带它，但模型绑定文件与历史沉淀都不受影响；
 * 4) 展示值回显生效档位：会话未显式选档时显示该代理最终生效的档位（主进程与请求装配同源解出），
 *    选「默认」即清空会话级偏好、展示值随之回落到生效档位（两者描述同一件事）。
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { C } from '@shared/app-config'
import { useChatStore } from '@/renderer/stores/chat'
import { useGlobalAssistantStore } from '@/renderer/stores/globalAssistant'
import { useFloatingAssistantStore } from '@/renderer/stores/floatingAssistant'

interface StorageStub {
  map: Map<string, string>
  getItem: Mock<(key: string) => string | null>
  setItem: Mock<(key: string, value: string) => void>
  removeItem: Mock<(key: string) => void>
}

function createStorageStub(): StorageStub {
  const map = new Map<string, string>()
  return {
    map,
    getItem: vi.fn((key: string) => map.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { map.set(key, String(value)) }),
    removeItem: vi.fn((key: string) => { map.delete(key) }),
  }
}

const GENERAL_ID = C().agents.novelGeneralId
const WRITER_ID = C().agents.novelWriterId

function makeAgent(agentId: string) {
  return { agentId, name: agentId, description: '', kind: 'builtin' as const, scope: 'novel' as const, skills: [] }
}

/** 两个模型：m1 声明 off/high（能力可知），m2 无声明（能力不可知） */
const MODEL_LIST = {
  models: [
    { id: `p1:m1`, providerId: 'p1', label: 'M1', reasoningEfforts: { off: null, high: 'ultra' } },
    { id: `p1:m2`, providerId: 'p1', label: 'M2' },
  ],
}

function stubInkmind(overrides: Record<string, unknown> = {}) {
  const inkmind = {
    agent: {
      list: vi.fn().mockResolvedValue({ agents: [makeAgent(GENERAL_ID), makeAgent(WRITER_ID)] }),
      chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 't1' }),
      abort: vi.fn().mockResolvedValue({ aborted: true }),
      newSession: vi.fn().mockResolvedValue({ rotated: true }),
      switch: vi.fn().mockResolvedValue({ switched: true }),
      clearSession: vi.fn().mockResolvedValue({ discarded: [] }),
      effectiveModel: vi.fn().mockResolvedValue({ model: null }),
      ...overrides,
    },
    settings: {
      modelList: vi.fn().mockResolvedValue(MODEL_LIST),
      providerList: vi.fn().mockResolvedValue([{ id: 'p1', name: '供应商一' }]),
    },
    skills: { forAgent: vi.fn().mockResolvedValue({ skills: [] }) },
    writing: { onBatchProgress: vi.fn(() => () => {}) },
  }
  vi.stubGlobal('window', { inkmind })
  return inkmind
}

let storage: StorageStub

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  storage = createStorageStub()
  vi.stubGlobal('localStorage', storage)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('chat store：会话临时变体', () => {
  it('写入归一：auto/null 清空，词表档位原样存，重复写入早退', async () => {
    stubInkmind()
    const store = useChatStore()
    await store.loadAgents()

    store.setSessionThinkingLevel('high')
    expect(store.sessionThinkingLevel).toBe('high')
    // 同值重复写入早退（不触发无意义的状态变更）
    store.setSessionThinkingLevel('high')
    expect(store.sessionThinkingLevel).toBe('high')
    // auto 与 null 同义：都表示「跟随模型默认档」
    store.setSessionThinkingLevel('auto')
    expect(store.sessionThinkingLevel).toBeNull()
    store.setSessionThinkingLevel('high')
    store.setSessionThinkingLevel(null)
    expect(store.sessionThinkingLevel).toBeNull()
    // 非法取值按 auto 归一（不发明档位）
    store.setSessionThinkingLevel('turbo')
    expect(store.sessionThinkingLevel).toBeNull()
  })

  it('能力源：会话临时模型优先，否则生效模型；两者都无时为 null', async () => {
    stubInkmind()
    const store = useChatStore()
    await store.loadAgents()
    await store.loadSessionModels()

    // 未选临时模型：能力源取生效模型（此处未绑定 → null）
    expect(store.sessionThinkingModel).toBeNull()

    store.setSessionModelId('p1:m1')
    expect(store.sessionThinkingModel).toMatchObject({ modelId: 'm1', reasoningEfforts: { off: null, high: 'ultra' } })
    // 切到无声明模型：能力不可知（界面只给「默认」）
    store.setSessionModelId('p1:m2')
    expect(store.sessionThinkingModel).toMatchObject({ modelId: 'm2' })
    expect(store.sessionThinkingModel?.reasoningEfforts).toBeUndefined()
  })

  it('展示值：未显式选档时回显生效档位，显式选档后以其为准', async () => {
    const inkmind = stubInkmind()
    inkmind.agent.effectiveModel.mockResolvedValue({
      model: { providerId: 'p1', providerName: '供应商一', modelId: 'm1', contextWindow: 64000, thinkingLevel: 'low' },
    })
    const store = useChatStore()
    await store.loadAgents()
    // 预览带回生效档位：未选档 → 展示值 = 生效档位（界面所见即实际发出）
    await vi.waitFor(() => expect(store.displayedThinkingLevel).toBe('low'))
    // 显式选档覆盖生效档位
    store.setSessionThinkingLevel('high')
    expect(store.displayedThinkingLevel).toBe('high')
    // 选「默认」清空会话级偏好：展示值回落到生效档位，但请求不携带档位（走绑定/目录默认）
    store.setSessionThinkingLevel('auto')
    expect(store.sessionThinkingLevel).toBeNull()
    expect(store.displayedThinkingLevel).toBe('low')
  })

  it('展示值：主进程解不出档位时回显「默认」（null）', async () => {
    const inkmind = stubInkmind()
    inkmind.agent.effectiveModel.mockResolvedValue({ model: { providerId: 'p1', providerName: '供应商一', modelId: 'm1' } })
    const store = useChatStore()
    await store.loadAgents()
    await store.loadSessionModels()
    // 能力不可知/无关闭档 → 主进程不下发档位，展示值回落 null（选择器显示「默认」）
    await vi.waitFor(() => expect(store.effectiveModelRef).toBe('p1:m1'))
    expect(store.displayedThinkingLevel).toBeNull()
  })

  it('发送携带会话临时变体，且会话轮换即清空（不落盘、不跨会话残留）', async () => {
    const { agent } = stubInkmind() as unknown as { agent: { chat: Mock; newSession: Mock } }
    const store = useChatStore()
    await store.loadAgents()
    await store.loadSessionModels()

    store.setSessionModelId('p1:m1')
    store.setSessionThinkingLevel('high')
    await store.sendMessage('你好')
    // 临时模型与临时变体都摊平在请求顶层（AgentChatRequest 形状），不嵌 options
    expect(agent.chat).toHaveBeenCalledWith(expect.objectContaining({
      modelId: 'p1:m1',
      thinkingLevel: 'high',
    }))

    // 轮换会话：临时变体随临时模型一并清空（下一次发送回落绑定级/目录默认档）
    await store.newSession()
    expect(store.sessionThinkingLevel).toBeNull()
  })
})

describe('globalAssistant store：会话临时变体', () => {
  it('写入归一、能力源与轮换清空同 chat 口径', async () => {
    stubInkmind()
    const store = useGlobalAssistantStore()
    await store.loadAgents()
    await store.loadSessionModels()

    store.setSessionThinkingLevel('high')
    expect(store.sessionThinkingLevel).toBe('high')
    store.setSessionThinkingLevel('auto')
    expect(store.sessionThinkingLevel).toBeNull()

    store.setSessionModelId('p1:m1')
    expect(store.sessionThinkingModel).toMatchObject({ modelId: 'm1' })
    await store.newSession()
    expect(store.sessionThinkingLevel).toBeNull()
  })

  it('展示值：未显式选档时回显生效档位（全局助手同款口径）', async () => {
    const inkmind = stubInkmind()
    inkmind.agent.effectiveModel.mockResolvedValue({
      model: { providerId: 'p1', providerName: '供应商一', modelId: 'm1', thinkingLevel: 'high' },
    })
    const store = useGlobalAssistantStore()
    await store.loadAgents()
    await store.loadSessionModels()
    await vi.waitFor(() => expect(store.effectiveModelRef).toBe('p1:m1'))
    expect(store.displayedThinkingLevel).toBe('high')
    store.setSessionThinkingLevel('off')
    expect(store.displayedThinkingLevel).toBe('off')
    store.setSessionThinkingLevel('auto')
    expect(store.displayedThinkingLevel).toBe('high')
  })

  it('发送携带会话临时变体（GLOBAL_CHAT 顶层 thinkingLevel，不静默丢弃）', async () => {
    const inkmind = stubInkmind() as unknown as Record<string, unknown>
    const chat = vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'g1' })
    inkmind.globalAssistant = {
      listAgents: vi.fn().mockResolvedValue({ agents: [makeAgent(C().globalAssistant.agentId)] }),
      chat,
      newSession: vi.fn().mockResolvedValue({ rotated: true }),
    }
    const store = useGlobalAssistantStore()
    await store.loadAgents()
    store.setSessionThinkingLevel('high')

    await store.sendMessage('你好')

    expect(chat).toHaveBeenCalledWith(expect.objectContaining({ thinkingLevel: 'high' }))
  })
})

describe('floatingAssistant store：按路径分槽的会话临时变体', () => {
  it('写入归一 + 能力源随绑定路径；清除会话即删槽（不随文件消失残留）', async () => {
    stubInkmind()
    const store = useFloatingAssistantStore()
    await store.loadSessionModels()

    // 未绑定路径：无槽位（读写都无副作用）
    store.setSessionThinkingLevel('high')
    expect(store.sessionThinkingLevel).toBeNull()

    await store.bindToTab('章节/0001-开端.txt')
    store.setSessionThinkingLevel('high')
    expect(store.sessionThinkingLevel).toBe('high')
    store.setSessionThinkingLevel('auto')
    expect(store.sessionThinkingLevel).toBeNull()

    store.setSessionThinkingLevel('high')
    store.setSessionModelId('p1:m1')
    expect(store.sessionThinkingModel).toMatchObject({ modelId: 'm1' })
    // 会话轮换：临时模型与临时变体一并删槽（不随旧会话残留）
    await store.newSession()
    expect(store.sessionThinkingLevel).toBeNull()
  })

  it('展示值：未显式选档时回显生效档位（浮窗同款口径，按路径预览）', async () => {
    const inkmind = stubInkmind()
    const store = useFloatingAssistantStore()
    await store.loadSessionModels()
    // 未绑定文件时无预览 → 回显「默认」
    expect(store.displayedThinkingLevel).toBeNull()
    inkmind.agent.effectiveModel.mockResolvedValue({
      model: { providerId: 'p1', providerName: '供应商一', modelId: 'm1', thinkingLevel: 'high' },
    })
    await store.bindToTab('章节/0002-开局.txt')
    await vi.waitFor(() => expect(store.displayedThinkingLevel).toBe('high'))
    // 显式选档覆盖；选「默认」回落到生效档位
    store.setSessionThinkingLevel('low')
    expect(store.displayedThinkingLevel).toBe('low')
    store.setSessionThinkingLevel('auto')
    expect(store.displayedThinkingLevel).toBe('high')
  })
})
