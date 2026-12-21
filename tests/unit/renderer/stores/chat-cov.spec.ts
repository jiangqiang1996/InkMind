/**
 * chat store 覆盖率补充单测（chat-extra.spec.ts 同款测法：discrete 整体 mock + window.inkmind 桩 + 真实 Pinia）。
 *
 * 覆盖既有 spec 未触及的路径：
 * - 会话标识持久化：setNovelId 注入/同 id 幂等/按小说键恢复、localStorage 读写异常兜底
 * - loadAgents 空列表兜底为 null、reloadSkills 有/无当前代理两态
 * - sendMessage 手势正文透传（技能清单不再是请求字段）、陈旧响应（一致性检查/普通对话）双分支分道：会话轮换仍受理返回、
 *   本地中止则定向中止任务 + 撤销本次 user 气泡并拒绝受理、IPC 失败与会话轮换/本地中止并发时丢弃错误气泡
 * - newSession 后端拒绝（task_running / 其他原因）时不轮换会话
 * - switchAgent 快速连切的世代守卫（陈旧成功丢弃 / 陈旧失败静默）
 * - 消息操作（回退 / 编辑 / 重新生成 / 分支 / 文件影响面板）：统一入口 requestUserAction 的
 *   拒绝面与忙判定、planDiscardedFiles 逆序执行序与聚合、面板挂起/确认/取消与回滚执行器注入、
 *   会话切换清空面板、首条消息全部动作可用
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { discreteMessage, discreteWarnThrottled } from '../../../../src/renderer/composables/discrete'
import { useChatStore } from '../../../../src/renderer/stores/chat'
import { useAiModeStore } from '../../../../src/renderer/stores/aiMode'
import type { ChatMessage, PendingQueueItem } from '../../../../src/shared/types'
import type { AgentId, AgentMeta } from '../../../../src/shared/types/agent'
import { C } from '../../../../src/shared/app-config'

vi.mock('../../../../src/renderer/composables/discrete', () => ({
  discreteMessage: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn() },
  discreteWarnThrottled: vi.fn(),
}))

// 会话键前缀与默认代理 id（取值真源 defaults/constants.json；setup 已填充出厂常量）
const SESSION_PREFIX = C().storageKeys.chatSessionPrefix
const GENERAL_ID = C().agents.novelGeneralId
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

interface StorageStub {
  map: Map<string, string>
  getItem: Mock
  setItem: Mock
}

/** 内存版 localStorage 桩（node 环境无 DOM；store 仅消费 getItem/setItem） */
function createStorageStub(): StorageStub {
  const map = new Map<string, string>()
  return {
    map,
    getItem: vi.fn((key: string) => map.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { map.set(key, String(value)) }),
  }
}

let storage: StorageStub

function makeAgent(agentId: AgentId): AgentMeta {
  return {
    agentId,
    label: agentId,
    directory: null,
    trigger: 'manual',
    kind: 'builtin',
    domain: agentId.startsWith('screenplay-') ? 'screenplay' : agentId === 'global' ? 'global' : 'novel',
  }
}

let msgSeq = 0
function makeMessage(role: 'user' | 'assistant', content: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id: `m-${++msgSeq}`, role, content, timestamp: new Date().toISOString(), streamState: 'done', ...extra }
}

/** 从 chat IPC 调用载荷（mock 参数为 unknown）取出 sessionId：in 守卫收窄后读取 */
function sessionIdOf(payload: unknown): string {
  if (payload && typeof payload === 'object' && 'sessionId' in payload && typeof payload.sessionId === 'string') {
    return payload.sessionId
  }
  throw new Error('chat 调用载荷缺少 sessionId')
}

/** window.inkmind 桩（agent 命名空间可按用例覆盖；skills/writing 为 store 依赖的最小面） */
function stubInkmind(agentOverrides: Record<string, unknown> = {}) {
  const inkmind = {
    agent: {
      list: vi.fn().mockResolvedValue({ agents: [makeAgent('novel-general'), makeAgent('novel-writer'), makeAgent('novel-character')] }),
      chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 't1', accepted: true }),
      switch: vi.fn().mockImplementation(async (req: { agentId: AgentId }) => ({ switched: true, agentId: req.agentId })),
      abort: vi.fn().mockResolvedValue({ aborted: true }),
      clearSession: vi.fn().mockResolvedValue({ discarded: [] }),
      newSession: vi.fn().mockResolvedValue({ rotated: true }),
      effectiveModel: vi.fn().mockResolvedValue({ model: null }),
      ...agentOverrides,
    },
    skills: { forAgent: vi.fn().mockResolvedValue({ skills: [{ id: 'novel-outline', name: '大纲', description: '' }] }) },
    workspace: {
      prepareContextSelection: vi.fn(async ({ paths }: { paths: string[] }) => ({ files: paths, skipped: [], selectionId: 'selection-1' })),
    },
    writing: { onBatchProgress: vi.fn(() => () => {}) },
  }
  vi.stubGlobal('window', { inkmind })
  return inkmind
}

/** 就绪态：代理列表与技能均已落定（currentAgent=general） */
async function freshChat(agentOverrides: Record<string, unknown> = {}) {
  const inkmind = stubInkmind(agentOverrides)
  const store = useChatStore()
  await store.loadAgents()
  await vi.waitFor(() => expect(store.skillsForAgent.length).toBeGreaterThan(0))
  return { store, inkmind }
}

describe('chat store — 会话标识持久化', () => {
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

  it('setNovelId 首次注入：按小说键生成并持久化会话，同 id 重注入无操作', async () => {
    const inkmind = stubInkmind()
    const store = useChatStore()
    // 注入前的占位会话不落盘：全局键下不留垃圾条目
    expect(storage.map.size).toBe(0)

    store.setNovelId('novel-1')
    const key = `${SESSION_PREFIX}novel-1`
    const persisted = storage.map.get(key)
    expect(persisted).toMatch(UUID_RE)

    // 同一 store 实例服务单一小说窗口：同 id 重注入不重新生成/重写
    store.setNovelId('novel-1')
    expect(storage.setItem).toHaveBeenCalledTimes(1)
    expect(storage.map.get(key)).toBe(persisted)

    // 会话标识的可观察出口：发送请求携带该持久化值（重启可恢复上下文契约）
    await store.loadAgents()
    await store.sendMessage('你好')
    expect(inkmind.agent.chat).toHaveBeenCalledWith(expect.objectContaining({ sessionId: persisted }))
  })

  it('setNovelId 切换小说：恢复该小说已持久化的会话标识，不再生成新值', async () => {
    const preset = 'preset-session-id'
    storage.map.set(`${SESSION_PREFIX}novel-9`, preset)
    const inkmind = stubInkmind()
    const store = useChatStore()

    store.setNovelId('novel-9')

    await store.loadAgents()
    await store.sendMessage('继续上次对话')
    expect(inkmind.agent.chat).toHaveBeenCalledWith(expect.objectContaining({ sessionId: preset }))
    expect(storage.setItem).not.toHaveBeenCalled()
  })

  it('localStorage 读写异常：回退全新会话且轮换仍在内存中生效', async () => {
    const failing = {
      getItem: vi.fn(() => { throw new Error('storage denied') }),
      setItem: vi.fn(() => { throw new Error('storage denied') }),
    }
    vi.stubGlobal('localStorage', failing)
    const inkmind = stubInkmind()
    const store = useChatStore()
    store.setNovelId('novel-x')
    await store.loadAgents()

    await store.sendMessage('第一条')
    const sid1 = sessionIdOf(inkmind.agent.chat.mock.calls[0][0])
    expect(sid1).toMatch(UUID_RE)

    // 新建会话轮换：持久化失败不阻断内存态会话切换
    await store.newSession()
    await store.sendMessage('第二条')
    const sid2 = sessionIdOf(inkmind.agent.chat.mock.calls[1][0])
    expect(sid2).toMatch(UUID_RE)
    expect(sid2).not.toBe(sid1)
  })
})

describe('chat store — 代理/技能加载补充', () => {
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

  it('loadAgents 空列表：currentAgent 兜底为 null，不加载技能也不请求模型预览', async () => {
    const inkmind = stubInkmind({ list: vi.fn().mockResolvedValue({ agents: [] }) })
    const store = useChatStore()

    await store.loadAgents()

    expect(store.agents).toEqual([])
    expect(store.currentAgent).toBeNull()
    expect(store.agentsError).toBeNull()
    expect(inkmind.skills.forAgent).not.toHaveBeenCalled()
    expect(inkmind.agent.effectiveModel).not.toHaveBeenCalled()

    // 无当前代理：技能重载为 no-op
    await store.reloadSkills()
    expect(inkmind.skills.forAgent).not.toHaveBeenCalled()

    // 无代理可发：拒绝受理（调用方保留输入）
    await expect(store.sendMessage('你好')).resolves.toBe(false)
    expect(inkmind.agent.chat).not.toHaveBeenCalled()
  })

  it('reloadSkills：重载当前代理技能并覆盖旧列表', async () => {
    const { store, inkmind } = await freshChat()
    expect(store.skillsForAgent).toEqual([{ id: 'novel-outline', name: '大纲', description: '' }])

    const rebound = [{ id: 'foreshadow', name: '伏笔', description: '' }]
    inkmind.skills.forAgent = vi.fn().mockResolvedValue({ skills: rebound })
    await store.reloadSkills()

    expect(inkmind.skills.forAgent).toHaveBeenCalledWith({ agentId: GENERAL_ID })
    expect(store.skillsForAgent).toEqual(rebound)
  })

  it('sendMessage：技能清单不再是请求字段，手势正文逐字透传（官方手势入口）', async () => {
    const { store, inkmind } = await freshChat()

    await store.sendMessage('/build-outline 这段文本保持原样')

    // 手势未被剥离即官方 dsh-tool-skill 监听器可识别并注入技能正文
    expect(inkmind.agent.chat).toHaveBeenCalledWith(expect.objectContaining({
      text: '/build-outline 这段文本保持原样',
    }))
    expect(inkmind.agent.chat.mock.calls[0][0]).not.toHaveProperty('skillIds')
  })
})

describe('chat store — 发送竞态与陈旧响应', () => {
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

  it('一致性检查陈旧响应（本地中止）：定向中止失败仍被静默吞掉，撤销气泡并拒绝受理', async () => {
    const { store, inkmind } = await freshChat()
    inkmind.agent.abort = vi.fn().mockRejectedValue(new Error('abort channel down'))
    store.currentAgent = { agentId: 'consistency', label: '一致性检查代理', directory: null, trigger: 'manual', kind: 'builtin' } as unknown as AgentMeta
    inkmind.agent.chat = vi.fn(async () => {
      // sending 窗口期用户点了停止：中止世代递增，响应返回即陈旧
      await store.abortChat()
      return { kind: 'consistency', taskId: 'c-stale', accepted: true }
    })

    const accepted = await store.sendMessage('检查一致性')

    // 与普通对话分支同口径：本地中止 = 本次未受理（调用方保留输入），user 气泡一并撤销
    expect(accepted).toBe(false)
    // 已受理任务被定向中止（abort 拒绝经 catch 静默吞掉，不产生未处理拒绝）
    expect(inkmind.agent.abort).toHaveBeenCalledWith({ taskId: 'c-stale' })
    expect(store.messages).toEqual([])
    expect(store.chatState).toBe('aborted')
    expect(store.activeTaskId).toBeNull()
  })

  it('一致性检查陈旧响应（会话轮换）：保留 user 气泡并受理返回，与本地中止分支分道', async () => {
    const { store, inkmind } = await freshChat()
    store.currentAgent = { agentId: 'consistency', label: '一致性检查代理', directory: null, trigger: 'manual', kind: 'builtin' } as unknown as AgentMeta
    inkmind.agent.chat = vi.fn(async () => {
      // 请求在途时会话被轮换（newSession/switchAgent 的净效应：会话标识换新、状态回 idle）
      store.sessionId = 'rotated-session'
      store.chatState = 'idle'
      return { kind: 'consistency', taskId: 'c-rotated', accepted: true }
    })

    const accepted = await store.sendMessage('检查一致性')

    // 轮换分支：未受理返回 false（调用方保留输入），气泡随新会话清空；撤稿只属本地中止分支
    expect(accepted).toBe(false)
    expect(inkmind.agent.abort).toHaveBeenCalledWith({ taskId: 'c-rotated' })
    expect(store.messages).toHaveLength(1)
    expect(store.messages[0]).toMatchObject({ role: 'user', content: '检查一致性' })
    // 陈旧响应不改写轮换后的终态与任务登记
    expect(store.chatState).toBe('idle')
    expect(store.activeTaskId).toBeNull()
  })

  it('普通对话陈旧响应：定向中止失败被静默吞掉，撤销 user 气泡并拒绝受理', async () => {
    const { store, inkmind } = await freshChat()
    inkmind.agent.abort = vi.fn().mockRejectedValue(new Error('abort channel down'))
    inkmind.agent.chat = vi.fn(async () => {
      // sending 窗口期用户点了停止：中止世代递增，响应返回即陈旧
      await store.abortChat()
      return { taskId: 'stale-1' }
    })

    const accepted = await store.sendMessage('你好')

    // 本地中止优先：本次发送不算受理（调用方保留输入），本次 user 气泡一并撤销
    expect(accepted).toBe(false)
    // sending 期全量中止（不带 taskId，失败经内部 catch 留痕）+ 定向中止已受理任务（拒绝静默吞掉）
    expect(inkmind.agent.abort).toHaveBeenCalledWith({})
    expect(inkmind.agent.abort).toHaveBeenCalledWith({ taskId: 'stale-1' })
    // 既不推失败气泡，也不留孤儿 user 气泡：输入框与历史不出现同一段文字
    expect(store.messages).toEqual([])
    expect(store.chatState).toBe('aborted')
    expect(store.activeTaskId).toBeNull()
  })

  it('IPC 失败与会话轮换并发：错误气泡被丢弃，不污染新会话', async () => {
    const { store, inkmind } = await freshChat()
    inkmind.agent.chat = vi.fn(async () => {
      // 请求在途时用户新建会话：会话标识轮换，随后 IPC 失败
      await store.newSession()
      throw new Error('ipc down')
    })

    const accepted = await store.sendMessage('你好')

    // 会话已轮换且请求失败：未受理，返回 false 保留输入
    expect(accepted).toBe(false)
    // 轮换已清空对话：失败气泡不得进入新会话，状态停在轮换后的 idle 而非 error
    expect(store.messages).toHaveLength(0)
    expect(store.chatState).toBe('idle')
  })

  it('IPC 失败与 sending 期本地中止并发：错误气泡不覆盖 aborted 终态', async () => {
    const { store, inkmind } = await freshChat()
    inkmind.agent.chat = vi.fn(async () => {
      await store.abortChat()
      throw new Error('ipc down')
    })

    const accepted = await store.sendMessage('你好')

    // 本地中止优先于 IPC 失败：拒绝受理并撤销 user 气泡（调用方保留输入）
    expect(accepted).toBe(false)
    expect(store.chatState).toBe('aborted')
    expect(store.messages).toEqual([])
    // 世代守卫早退：未走错误气泡分支（不落失败留痕、不污染列表）
    expect(console.error).not.toHaveBeenCalledWith('发送消息失败:', expect.anything())
    expect(store.activeTaskId).toBeNull()
  })
})

describe('chat store — newSession/switchAgent 拒绝与世代守卫', () => {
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

  it('newSession 被后端拒绝（task_running）：提示稍后重试，会话与消息保持现场', async () => {
    const { store, inkmind } = await freshChat()
    store.setNovelId('novel-ns')
    const persisted = storage.map.get(`${SESSION_PREFIX}novel-ns`)
    store.messages = [makeMessage('user', '保留我')]
    inkmind.agent.newSession = vi.fn().mockResolvedValue({ rotated: false, reason: 'task_running' })

    await store.newSession()

    expect(discreteMessage.warning).toHaveBeenCalledWith('上一个任务尚未完全中止，请稍后重试新建会话。')
    expect(store.messages).toHaveLength(1)
    // 会话标识未轮换：历史键与主进程保持连续
    expect(storage.map.get(`${SESSION_PREFIX}novel-ns`)).toBe(persisted)
  })

  it('newSession 被后端拒绝（非 task_running）：兜底提示且不轮换', async () => {
    const { store, inkmind } = await freshChat()
    store.setNovelId('novel-ns2')
    const persisted = storage.map.get(`${SESSION_PREFIX}novel-ns2`)
    store.messages = [makeMessage('user', '保留我')]
    inkmind.agent.newSession = vi.fn().mockResolvedValue({ rotated: false })

    await store.newSession()

    // 契约漂移兜底：主进程当前仅产出 task_running，其余拒绝不得静默——可见提示且现场保持
    expect(discreteMessage.warning).toHaveBeenCalledWith('后端会话暂时无法轮换，请稍后重试新建会话。')
    expect(store.messages).toHaveLength(1)
    expect(store.chatState).toBe('idle')
    expect(storage.map.get(`${SESSION_PREFIX}novel-ns2`)).toBe(persisted)
  })

  it('快速连切代理：陈旧成功响应经世代守卫丢弃，仅最新切换落地', async () => {
    const { store, inkmind } = await freshChat()

    const p1 = store.switchAgent('novel-writer')
    const p2 = store.switchAgent('novel-character')
    await Promise.all([p1, p2])

    expect(inkmind.agent.switch).toHaveBeenCalledTimes(2)
    // 陈旧响应不得把 currentAgent 回写为 writer
    expect(store.currentAgent?.agentId).toBe('novel-character')
  })

  it('快速连切代理：陈旧切换失败不弹错，避免误导用户', async () => {
    const { store, inkmind } = await freshChat()
    let rejectWriter: ((e: Error) => void) | undefined
    inkmind.agent.switch = vi.fn((req: { agentId: AgentId }) => {
      if (req.agentId !== 'novel-writer') return Promise.resolve({ switched: true, agentId: req.agentId })
      // 陈旧请求门闩：待最新切换落地后由测试主体手动置败
      const gate = Promise.withResolvers<{ switched: boolean; agentId: AgentId }>()
      rejectWriter = gate.reject
      return gate.promise
    })

    const p1 = store.switchAgent('novel-writer')
    const p2 = store.switchAgent('novel-character')
    await p2
    // 最新切换已落地后，陈旧请求才失败
    rejectWriter!(new Error('ipc down'))
    await p1

    expect(discreteMessage.error).not.toHaveBeenCalled()
    expect(store.currentAgent?.agentId).toBe('novel-character')
  })
})

describe('chat store — 诊断日志门控与防御分支', () => {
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
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('DEV 关闭时编排诊断日志静默（生产语义），发送照常受理', async () => {
    vi.stubEnv('DEV', false)
    const { store, inkmind } = await freshChat()

    await store.sendMessage('你好')

    expect(inkmind.agent.chat).toHaveBeenCalled()
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('[chat:store]'))
  })

  it('主进程中止失败：本地已终态不回滚，仅留痕并释放任务登记', async () => {
    const { store, inkmind } = await freshChat()
    inkmind.agent.abort = vi.fn().mockRejectedValue(new Error('abort channel down'))
    // 任务已登记但消息列表已被清空的防御态（如会话内容被清后迟到的中止）
    store.chatState = 'streaming'
    store.activeTaskId = 'ghost-task'
    store.messages = []

    await store.abortChat()

    expect(inkmind.agent.abort).toHaveBeenCalledWith({ taskId: 'ghost-task' })
    // 本地终态先行：abort IPC 失败不回滚 aborted 终态（与 globalAssistant/floatingAssistant 同口径）
    expect(store.chatState).toBe('aborted')
    expect(store.activeTaskId).toBeNull()
    expect(store.messages).toHaveLength(0)
    expect(console.warn).toHaveBeenCalledWith('[chat] 主进程中止失败（本地已终态）:', expect.any(Error))
  })

  it('switchAgent 被拒且原因非 task_running：兜底 error 提示，现场保持', async () => {
    const { store, inkmind } = await freshChat()
    inkmind.agent.switch = vi.fn().mockResolvedValue({ switched: false, reason: 'workspace_locked' })

    await store.switchAgent('novel-writer')

    // reason 缺失或未知拒绝原因兜底：切换失败必须可见（点了没反应即误导）
    expect(discreteMessage.error).toHaveBeenCalledWith(C().uiMessages.switchAgentFailed)
    expect(store.currentAgent?.agentId).toBe(GENERAL_ID)
  })
})

describe('chat store — 内置命令互斥槽', () => {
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

  it('空闲期可占用：hasActiveCommand 随占用翻转，endCommand 释放', async () => {
    const { store } = await freshChat()
    expect(store.hasActiveCommand).toBe(false)

    expect(store.beginCommand()).toBe(true)
    expect(store.hasActiveCommand).toBe(true)

    store.endCommand()
    expect(store.hasActiveCommand).toBe(false)
    // 释放后可再次占用（互斥槽非一次性）
    expect(store.beginCommand()).toBe(true)
    store.endCommand()
  })

  it('命令在途时二次占用被拒：同一持久会话不得并行执行', async () => {
    const { store } = await freshChat()
    expect(store.beginCommand()).toBe(true)

    expect(store.beginCommand()).toBe(false)
    expect(store.hasActiveCommand).toBe(true)
  })

  it('对话流式中不可占用命令：两个互斥槽共享同一会话', async () => {
    const { store } = await freshChat()
    store.chatState = 'streaming'
    expect(store.beginCommand()).toBe(false)
    expect(store.hasActiveCommand).toBe(false)
  })

  it('命令在途：sendMessage 被节流提示拒绝，不发起对话 IPC', async () => {
    const { store, inkmind } = await freshChat()
    store.setNovelId('novel-cmd')
    await store.loadAgents()
    store.beginCommand()

    expect(await store.sendMessage('你好')).toBe(false)

    expect(discreteWarnThrottled).toHaveBeenCalledWith('chat-busy', C().uiMessages.aiMutexBusy)
    expect(inkmind.agent.chat).not.toHaveBeenCalled()
  })

  it('命令在途：newSession 与 switchAgent 均以可见提示拒绝且不动现场', async () => {
    const { store, inkmind } = await freshChat()
    store.setNovelId('novel-cmd2')
    await store.loadAgents()
    const persisted = storage.map.get(`${SESSION_PREFIX}novel-cmd2`)
    store.messages = [makeMessage('user', '保留我')]
    store.beginCommand()

    await store.newSession()
    expect(discreteMessage.warning).toHaveBeenCalledWith('当前命令仍在执行，完成后再新建会话。')
    expect(store.messages).toHaveLength(1)
    expect(storage.map.get(`${SESSION_PREFIX}novel-cmd2`)).toBe(persisted)

    await store.switchAgent('novel-writer')
    expect(discreteMessage.warning).toHaveBeenCalledWith('当前命令仍在执行，完成后再切换代理。')
    expect(store.currentAgent?.agentId).toBe(GENERAL_ID)
    expect(inkmind.agent.switch).not.toHaveBeenCalled()
  })

  it('命令在途：retryMessage 与消息动作均被节流提示拒绝', async () => {
    const { store, inkmind } = await freshChat()
    store.setNovelId('novel-cmd3')
    const sid = storage.map.get(`${SESSION_PREFIX}novel-cmd3`)!
    const ask = makeMessage('user', '重试的问题', { forkTargetId: 'p-1' })
    const failed = makeMessage('assistant', '', {
      streamState: 'error',
      retryContext: { text: '重试的问题', agentId: GENERAL_ID, sessionId: sid, fileScope: [] },
    })
    store.messages = [ask, failed]
    store.beginCommand()

    store.retryMessage(failed)
    expect(discreteWarnThrottled).toHaveBeenCalledWith('chat-busy', C().uiMessages.aiMutexBusy)

    await store.requestUserAction('rewind', ask)
    // 拒绝即不改历史：消息保留在原位，也不触达对话 IPC
    expect(store.messages.map(m => m.id)).toEqual([ask.id, failed.id])
    expect(store.pendingImpact).toBeNull()
    expect(inkmind.agent.chat).not.toHaveBeenCalled()
  })
})

describe('chat store — 选区 ticket 与历史产物销毁', () => {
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

  it('setContextSelectionId：写入与清除一次性选区 ticket', async () => {
    const { store } = await freshChat()
    store.setNovelId('novel-sel')
    expect(store.contextSelectionId).toBeUndefined()

    store.setContextSelectionId('selection-9')
    expect(store.contextSelectionId).toBe('selection-9')

    store.setContextSelectionId(undefined)
    expect(store.contextSelectionId).toBeUndefined()
  })

  it('replaceFileScope：全量替换为快照副本并同拍还原票据', async () => {
    const { store } = await freshChat()
    store.setNovelId('novel-replace-scope')
    const item = { path: '正文/回滚.txt', source: 'workspace' as const, kind: 'file' as const, label: '回滚.txt' }
    store.replaceFileScope([item], 'selection-rollback')
    item.label = '被外部改动'
    expect(store.fileScope).toEqual([{ ...item, label: '回滚.txt' }])
    expect(store.contextSelectionId).toBe('selection-rollback')
    store.replaceFileScope([], undefined)
    expect(store.fileScope).toEqual([])
    expect(store.contextSelectionId).toBeUndefined()
  })

  it('容量淘汰：被淘汰的历史条目同步通知主进程销毁其持久产物', async () => {
    const { store, inkmind } = await freshChat()
    store.setNovelId('novel-evict')
    const clearSession = vi.fn().mockResolvedValue({ discarded: [] })
    inkmind.agent.clearSession = clearSession
    const max = C().globalAssistant.historyMaxSessions

    // 逐轮 newSession：每轮把当前消息沉淀为历史条目并轮换会话键（超上限后触发淘汰）
    for (let i = 0; i < max + 2; i += 1) {
      store.messages = [makeMessage('user', `第 ${i} 轮`)]
      await store.newSession()
    }
    store.messages = [makeMessage('user', '触发淘汰的一轮')]
    store.flushPersistTranscript()

    // 淘汰发生时主进程被通知销毁对应会话的 dsh 产物
    await vi.waitFor(() => expect(clearSession).toHaveBeenCalled())
    const payload = clearSession.mock.calls[0][0] as { sessionIds: string[] }
    expect(Array.isArray(payload.sessionIds)).toBe(true)
    expect(payload.sessionIds.length).toBeGreaterThan(0)
  })

  it('历史产物销毁失败：仅留痕不抛出（转录已删，残留产物对用户不可见）', async () => {
    const { store, inkmind } = await freshChat()
    store.setNovelId('novel-discard-fail')
    inkmind.agent.clearSession = vi.fn().mockRejectedValue(new Error('销毁通道断开'))
    const max = C().globalAssistant.historyMaxSessions

    for (let i = 0; i < max + 2; i += 1) {
      store.messages = [makeMessage('user', `第 ${i} 轮`)]
      await store.newSession()
    }
    store.messages = [makeMessage('user', '触发淘汰的一轮')]
    expect(() => store.flushPersistTranscript()).not.toThrow()

    await vi.waitFor(() => expect(console.warn).toHaveBeenCalled())
    expect(vi.mocked(console.warn).mock.calls.some(call => String(call[0]).includes('历史会话产物销毁失败'))).toBe(true)
  })

  it('markTranscriptDirty 标脏并触发当前会话防抖落盘', async () => {
    const { store } = await freshChat()
    store.setNovelId('novel-dirty')
    await store.loadAgents()
    storage.setItem.mockClear()
    vi.useFakeTimers()
    try {
      store.messages = [makeMessage('user', '需要落盘的内容')]
      store.markTranscriptDirty()
      await vi.advanceTimersByTimeAsync(1000)
      expect(storage.setItem).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('openHistory 未绑定小说时早退：不打开历史面板', async () => {
    const { store } = await freshChat()
    // 未 setNovelId：历史台账键无从派生
    store.openHistory()
    expect(store.historyOpen).toBe(false)
  })

  it('切回当前会话：关面板并原地接管（不新建会话键）', async () => {
    const { store, inkmind } = await freshChat()
    store.setNovelId('novel-self')
    const sid = storage.map.get(`${SESSION_PREFIX}novel-self`)!
    store.openHistory()
    expect(store.historyOpen).toBe(true)

    await expect(store.switchHistorySession(sid)).resolves.toBe(true)

    // 面板关闭、会话键不变（原地接管当前会话，不产生新的历史条目）
    expect(store.historyOpen).toBe(false)
    expect(store.sessionId).toBe(sid)
    expect(inkmind.agent.newSession).not.toHaveBeenCalled()
  })
})

describe('chat store — 消息操作在途发送闸门', () => {
  it('动作执行中（回退/编辑/重新生成/文件回滚）外部发送被拒且不发起 IPC', async () => {
    const { store, inkmind } = await freshChat()
    store.actionInFlight = true
    try {
      await expect(store.sendMessage('动作进行中的新消息')).resolves.toBe(false)
      expect(inkmind.agent.chat).not.toHaveBeenCalled()
    } finally {
      store.actionInFlight = false
    }
  })
})

describe('chat store — 消息操作（回退 / 编辑 / 重新生成 / 分支 / 文件影响面板）', () => {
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

  function queueItem(id: string): PendingQueueItem {
    return {
      id,
      text: `排队 ${id}`,
      createdAt: new Date().toISOString(),
      retryContext: { text: `排队 ${id}`, agentId: GENERAL_ID, sessionId: 'sess-queue', fileScope: [] },
    }
  }

  /** 版本化写入条目：planDiscardedFiles 只统计 versionId 非空项 */
  function fileChange(versionId: string, filePath: string, added = 1, removed = 0) {
    return {
      versionId,
      filePath,
      lineChanges: added + removed,
      operation: 'replace' as const,
      addedLines: added,
      removedLines: removed,
    }
  }

  it('回退：截断到目标之前 + 提示词回填输入框 + rewindDone（无版本化写入不弹面板）', async () => {
    // 执行期间忙标记为真（UI 据此置灰全部动作入口）
    let inFlightDuringFork: boolean | null = null
    const forkSession = vi.fn(async () => {
      inFlightDuringFork = store.actionInFlight
      return { success: true, boundary: 1 }
    })
    const { store } = await freshChat({ forkSession })
    store.setNovelId('novel-act-rewind')
    const first = makeMessage('user', '旧问题', { forkTargetId: 'p-old' })
    const answer = makeMessage('assistant', '旧回答', { taskId: 't-old' })
    const second = makeMessage('user', '后续提问', { forkTargetId: 'p-new' })
    // 被丢弃范围内只有非版本化变更（versionId 为空）：不弹影响面板
    const third = makeMessage('assistant', '附带非版本化变更', {
      taskId: 't-new',
      fileChanges: [fileChange('', '临时/草稿.md', 1, 0)],
    })
    store.messages = [first, answer, second, third]
    store.pendingQueue = [queueItem('q-1')]

    await store.requestUserAction('rewind', second)

    expect(store.pendingImpact).toBeNull()
    expect(forkSession).toHaveBeenCalledWith({ targetId: 'p-new', sessionId: store.sessionId })
    // 回退=移除目标及其后；排队区随回退清空（旧上下文不再续用）
    expect(store.messages.map(m => m.id)).toEqual([first.id, answer.id])
    expect(store.pendingQueue).toEqual([])
    expect(store.prefillRequest).toMatchObject({ text: '后续提问' })
    expect(discreteMessage.success).toHaveBeenCalledWith(C().ui.chatMessageActions.rewindDone)
    // 直接流：执行期间忙标记为真，结束回落
    expect(inFlightDuringFork).toBe(true)
    expect(store.actionInFlight).toBe(false)
  })

  it('回退（首条）：空前缀截到空对话（转录条目撤下）+ 回填原文', async () => {
    const forkSession = vi.fn().mockResolvedValue({ success: true, boundary: -1 })
    const { store } = await freshChat({ forkSession })
    store.setNovelId('novel-act-rewind-first')
    const first = makeMessage('user', '首条', { forkTargetId: 'p-1' })
    const answer = makeMessage('assistant', '首答', { taskId: 't-1' })
    store.messages = [first, answer]
    store.flushPersistTranscript()

    await store.requestUserAction('rewind', first)

    expect(forkSession).toHaveBeenCalledWith({ targetId: 'p-1', sessionId: store.sessionId })
    expect(store.messages).toEqual([])
    expect(store.prefillRequest?.text).toBe('首条')
    // 截到空 = 转录槽与历史索引一并撤下
    store.openHistory()
    expect(store.historyEntries.some(entry => entry.sessionId === store.sessionId)).toBe(false)
  })

  it('编辑：以内联新文本重发（trim 后），旧对话被截掉', async () => {
    const forkSession = vi.fn().mockResolvedValue({ success: true, boundary: 0 })
    const { store, inkmind } = await freshChat({ forkSession })
    store.setNovelId('novel-act-edit')
    await store.loadAgents()
    const first = makeMessage('user', '旧文本', { forkTargetId: 'p-1' })
    const answer = makeMessage('assistant', '旧回答', { taskId: 't-old' })
    store.messages = [first, answer]

    await store.requestUserAction('edit', first, '  新文本  ')

    expect(forkSession).toHaveBeenCalledWith({ targetId: 'p-1', sessionId: store.sessionId })
    // 新文本取代原消息（含助手占位）；旧回答不再保留
    expect(store.messages.map(m => m.content)).toEqual(['新文本', ''])
    expect(inkmind.agent.chat).toHaveBeenCalledTimes(1)
    expect((inkmind.agent.chat.mock.calls[0][0] as { text: string }).text).toBe('新文本')
  })

  it('编辑：空文本 / 仅空白拒绝（零副作用，不触达 fork）', async () => {
    const forkSession = vi.fn()
    const { store } = await freshChat({ forkSession })
    const target = makeMessage('user', '原文', { forkTargetId: 'p-1' })
    store.messages = [target]

    await store.requestUserAction('edit', target)
    await store.requestUserAction('edit', target, '   ')

    expect(forkSession).not.toHaveBeenCalled()
    expect(store.messages.map(m => m.id)).toEqual([target.id])
    expect(store.pendingImpact).toBeNull()
  })

  it('编辑：发送未受理（互斥被占）时恢复被截掉的原对话', async () => {
    const forkSession = vi.fn().mockResolvedValue({ success: true, boundary: 2 })
    const { store, inkmind } = await freshChat({ forkSession })
    store.setNovelId('novel-act-edit-restore')
    const first = makeMessage('user', '旧文本', { forkTargetId: 'p-1' })
    const answer = makeMessage('assistant', '旧回答', { taskId: 't-old' })
    const second = makeMessage('user', '旧文本二', { forkTargetId: 'p-2' })
    store.messages = [first, answer, second]
    // 全局互斥被工作流占用：sendMessage 在建消息前被拒 → 恢复原对话，编辑文本不静默丢失
    useAiModeStore().activate('workflow')

    await store.requestUserAction('edit', second, '新文本二')

    expect(store.messages.map(m => m.id)).toEqual([first.id, answer.id, second.id])
    expect(inkmind.agent.chat).not.toHaveBeenCalled()
  })

  it('重新生成：以原文（不 trim）自动重发，用户消息只保留一条', async () => {
    const forkSession = vi.fn().mockResolvedValue({ success: true, boundary: -1 })
    const { store, inkmind } = await freshChat({ forkSession })
    store.setNovelId('novel-act-regenerate')
    await store.loadAgents()
    const first = makeMessage('user', '  保留首尾空格的原文  ', { forkTargetId: 'p-1' })
    const answer = makeMessage('assistant', '旧回答', { taskId: 't-old' })
    store.messages = [first, answer]

    await store.requestUserAction('regenerate', first)

    expect(forkSession).toHaveBeenCalledWith({ targetId: 'p-1', sessionId: store.sessionId })
    expect(inkmind.agent.chat).toHaveBeenCalledTimes(1)
    expect((inkmind.agent.chat.mock.calls[0][0] as { text: string }).text).toBe('  保留首尾空格的原文  ')
    expect(store.messages.filter(m => m.role === 'user').map(m => m.content)).toEqual(['  保留首尾空格的原文  '])
    // 重新生成不占用输入框：不产生回填
    expect(store.prefillRequest).toBeNull()
  })

  it('分支：切到新会话 + 前缀转录 + 新会话输入框回填 + 历史索引刷新 + branchDone', async () => {
    const forkSession = vi.fn().mockResolvedValue({ success: true, boundary: 2 })
    const { store } = await freshChat({ forkSession })
    store.setNovelId('novel-act-branch')
    const first = makeMessage('user', '问一', { forkTargetId: 'p-1' })
    const answer1 = makeMessage('assistant', '答一', { taskId: 't-1' })
    const second = makeMessage('user', '问二', { forkTargetId: 'p-2' })
    store.messages = [first, answer1, second]
    store.pendingQueue = [queueItem('q-1')]
    const oldSession = store.sessionId

    await store.requestUserAction('branch', second)

    const call = forkSession.mock.calls[0][0] as { targetId: string; sessionId: string; targetSessionId: string }
    expect(call.targetId).toBe('p-2')
    expect(call.sessionId).toBe(oldSession)
    expect(call.targetSessionId).toMatch(UUID_RE)
    expect(call.targetSessionId).not.toBe(oldSession)
    // 视图切到新会话：前缀保留（不含目标消息）、排队区清空、提示词回填新会话输入框
    expect(store.sessionId).toBe(call.targetSessionId)
    expect(store.messages.map(m => m.id)).toEqual([first.id, answer1.id])
    expect(store.pendingQueue).toEqual([])
    expect(store.prefillRequest?.text).toBe('问二')
    // 历史索引同步刷新：分支条目与源条目都可回看
    expect(store.historyEntries.some(entry => entry.sessionId === call.targetSessionId)).toBe(true)
    expect(store.historyEntries.some(entry => entry.sessionId === oldSession)).toBe(true)
    expect(discreteMessage.success).toHaveBeenCalledWith(C().ui.chatMessageActions.branchDone)
  })

  it('分支（首条）：空前缀 = 新空会话（不占历史索引条目）+ 回填原文', async () => {
    const forkSession = vi.fn().mockResolvedValue({ success: true, boundary: -1 })
    const { store } = await freshChat({ forkSession })
    store.setNovelId('novel-act-branch-first')
    const first = makeMessage('user', '首条', { forkTargetId: 'p-1' })
    store.messages = [first]
    const oldSession = store.sessionId

    await store.requestUserAction('branch', first)

    expect(store.messages).toEqual([])
    expect(store.sessionId).not.toBe(oldSession)
    expect(store.prefillRequest?.text).toBe('首条')
    // 空分支首次发送前不占历史索引条目（与「新建会话」同口径）
    expect(store.historyEntries.some(entry => entry.sessionId === store.sessionId)).toBe(false)
  })

  it('拒绝面：非 user / 目标不在列表 / 缺锚点 / 待送达 / busy（在途与命令面）均零副作用', async () => {
    const forkSession = vi.fn()
    const { store } = await freshChat({ forkSession })
    const target = makeMessage('user', '在列表里', { forkTargetId: 'p-1' })
    const anchorless = makeMessage('user', '无锚点')
    const pendingOne = makeMessage('user', '待送达', {
      forkTargetId: 'p-y',
      pending: { id: 'p-y', delivery: 'steer' },
    })
    store.messages = [target, anchorless, pendingOne]

    // 非 user：静默忽略（动作只从用户消息发起）
    await store.requestUserAction('rewind', makeMessage('assistant', '助手', { taskId: 't-1' }))
    // 目标不在列表 / 缺锚点 / 待送达：无可定位的历史边界，警告后拒绝
    await store.requestUserAction('rewind', makeMessage('user', '不在列表', { forkTargetId: 'p-x' }))
    await store.requestUserAction('rewind', anchorless)
    await store.requestUserAction('rewind', pendingOne)
    expect(discreteMessage.warning).toHaveBeenCalledWith(C().uiMessages.forkNoHistory)

    // busy：会话在途（第一道守卫；UI 置灰只是第一道表现）
    store.chatState = 'streaming'
    await store.requestUserAction('rewind', target)
    expect(discreteWarnThrottled).toHaveBeenCalledWith('chat-busy', C().uiMessages.aiMutexBusy)
    // busy：命令面占用
    store.chatState = 'idle'
    expect(store.beginCommand()).toBe(true)
    await store.requestUserAction('rewind', target)
    store.endCommand()

    expect(forkSession).not.toHaveBeenCalled()
    expect(store.messages.map(m => m.id)).toEqual([target.id, anchorless.id, pendingOne.id])
    expect(store.pendingImpact).toBeNull()
  })

  it('fork IPC 拒绝：错误 toast 且本地视图不动（回退失败不截断）', async () => {
    const forkSession = vi.fn().mockRejectedValue(new Error('目标消息无可回退锚点'))
    const { store } = await freshChat({ forkSession })
    const first = makeMessage('user', '问一', { forkTargetId: 'p-1' })
    const second = makeMessage('user', '问二', { forkTargetId: 'p-2' })
    store.messages = [first, second]

    await store.requestUserAction('rewind', second)

    expect(store.messages.map(m => m.id)).toEqual([first.id, second.id])
    expect(store.prefillRequest).toBeNull()
    expect(discreteMessage.error).toHaveBeenCalledWith('目标消息无可回退锚点')
  })

  it('planDiscardedFiles：范围与条数、逆时间执行序（同消息内逆序）、按路径聚合（首次出现序）', async () => {
    const { store } = await freshChat()
    const m1 = makeMessage('user', '问一', { forkTargetId: 'p-1' })
    const m2 = makeMessage('assistant', '答一', {
      taskId: 't-1',
      fileChanges: [fileChange('v-a1', '正文/0001-开端.txt', 10, 1), fileChange('v-b', '设计/角色设计/林霄.md', 2, 0)],
    })
    const m3 = makeMessage('user', '问二', { forkTargetId: 'p-2' })
    const m4 = makeMessage('assistant', '答二', {
      taskId: 't-2',
      fileChanges: [fileChange('v-a2', '正文/0001-开端.txt', 5, 3)],
    })
    store.messages = [m1, m2, m3, m4]

    const plan = store.planDiscardedFiles(m1)

    expect(plan.messageCount).toBe(4)
    // 执行序 = 逆时间：最新消息在前；同一条消息内 fileChanges 逆序
    expect(plan.entries.map(entry => entry.versionId)).toEqual(['v-a2', 'v-b', 'v-a1'])
    expect(plan.entries[0]).toEqual({ versionId: 'v-a2', filePath: '正文/0001-开端.txt', addedLines: 5, removedLines: 3 })
    // 展示聚合：同文件多次写入合并为一条（首次出现序）
    expect(plan.files).toEqual([
      { path: '正文/0001-开端.txt', added: 15, removed: 4 },
      { path: '设计/角色设计/林霄.md', added: 2, removed: 0 },
    ])
    // 起点在中间：范围从目标消息起算
    expect(store.planDiscardedFiles(m3).messageCount).toBe(2)
    // 目标不在列表：空计划（宿主入口已拒绝，此处钉住纯函数语义）
    expect(store.planDiscardedFiles(makeMessage('user', '不在列表'))).toEqual({ messageCount: 0, entries: [], files: [] })
  })

  it('文件影响面板：有版本化写入 → 挂起且不截断；面板独占；取消零副作用', async () => {
    const forkSession = vi.fn().mockResolvedValue({ success: true })
    const { store } = await freshChat({ forkSession })
    store.setNovelId('novel-act-panel')
    const first = makeMessage('user', '问一', { forkTargetId: 'p-1' })
    const answer = makeMessage('assistant', '答一', {
      taskId: 't-1',
      fileChanges: [fileChange('v-1', '正文/0001-开端.txt', 120, 8)],
    })
    store.messages = [first, answer]

    await store.requestUserAction('rewind', first)

    expect(store.pendingImpact?.kind).toBe('rewind')
    expect(store.pendingImpact?.plan.files).toEqual([{ path: '正文/0001-开端.txt', added: 120, removed: 8 }])
    // 挂起期间不执行、不截断；第二次动作请求被面板独占忽略（不覆盖挂起项）
    expect(forkSession).not.toHaveBeenCalled()
    expect(store.messages).toHaveLength(2)
    await store.requestUserAction('edit', first, '新文本')
    expect(store.pendingImpact?.kind).toBe('rewind')

    store.cancelPendingImpact()

    expect(store.pendingImpact).toBeNull()
    expect(forkSession).not.toHaveBeenCalled()
    expect(store.messages.map(m => m.id)).toEqual([first.id, answer.id])
    expect(store.actionInFlight).toBe(false)
  })

  it('面板确认（回滚）：执行器收到逆序 entries → 动作执行（执行期间 actionInFlight 为真）', async () => {
    let inFlightDuringFork: boolean | null = null
    const forkSession = vi.fn(async () => {
      inFlightDuringFork = store.actionInFlight
      return { success: true, boundary: -1 }
    })
    const executor = vi.fn().mockResolvedValue(true)
    const { store } = await freshChat({ forkSession })
    store.setFileRollbackExecutor(executor)
    expect(store.fileRollbackAvailable).toBe(true)
    const first = makeMessage('user', '问一', { forkTargetId: 'p-1' })
    const answer = makeMessage('assistant', '答一', {
      taskId: 't-1',
      fileChanges: [fileChange('v-1', '正文/0001-开端.txt', 3, 1), fileChange('v-2', '总纲/总纲.md', 1, 0)],
    })
    store.messages = [first, answer]

    await store.requestUserAction('rewind', first)
    expect(store.pendingImpact).not.toBeNull()
    await store.resolvePendingImpact(true)

    expect(executor).toHaveBeenCalledTimes(1)
    expect(executor).toHaveBeenCalledWith([
      { versionId: 'v-2', filePath: '总纲/总纲.md', addedLines: 1, removedLines: 0 },
      { versionId: 'v-1', filePath: '正文/0001-开端.txt', addedLines: 3, removedLines: 1 },
    ])
    // 对话动作照常执行：截断 + 回填；执行期间忙标记为真，结束后回落
    expect(inFlightDuringFork).toBe(true)
    expect(store.messages).toEqual([])
    expect(store.prefillRequest?.text).toBe('问一')
    expect(store.pendingImpact).toBeNull()
    expect(store.actionInFlight).toBe(false)
    // 回滚成功不给「保留文件」提示
    expect(discreteMessage.info).not.toHaveBeenCalled()
  })

  it('面板确认（保留文件）：不调用执行器 + impactKeptFiles 提示 + 动作照常执行', async () => {
    const executor = vi.fn().mockResolvedValue(true)
    const forkSession = vi.fn().mockResolvedValue({ success: true, boundary: -1 })
    const { store } = await freshChat({ forkSession })
    store.setFileRollbackExecutor(executor)
    const first = makeMessage('user', '问一', { forkTargetId: 'p-1' })
    const answer = makeMessage('assistant', '答一', { taskId: 't-1', fileChanges: [fileChange('v-1', '正文/1.txt', 2, 1)] })
    store.messages = [first, answer]

    await store.requestUserAction('rewind', first)
    await store.resolvePendingImpact(false)

    expect(executor).not.toHaveBeenCalled()
    expect(forkSession).toHaveBeenCalled()
    expect(discreteMessage.info).toHaveBeenCalledWith(
      C().ui.chatMessageActions.impactKeptFiles.replaceAll('{files}', '1'),
    )
  })

  it('回滚执行器整体异常：错误提示后动作仍执行（独立结算）', async () => {
    const executor = vi.fn().mockRejectedValue(new Error('回滚通道断开'))
    const forkSession = vi.fn().mockResolvedValue({ success: true, boundary: -1 })
    const { store } = await freshChat({ forkSession })
    store.setFileRollbackExecutor(executor)
    const first = makeMessage('user', '问一', { forkTargetId: 'p-1' })
    const answer = makeMessage('assistant', '答一', { taskId: 't-1', fileChanges: [fileChange('v-1', '正文/1.txt')] })
    store.messages = [first, answer]

    await store.requestUserAction('rewind', first)
    await store.resolvePendingImpact(true)

    expect(discreteMessage.error).toHaveBeenCalledWith('文件回滚失败：回滚通道断开')
    expect(forkSession).toHaveBeenCalled()
    expect(store.messages).toEqual([])
    expect(store.prefillRequest?.text).toBe('问一')
  })

  it('回滚执行器部分失败（返回 false）：留痕 + 动作仍执行，不误报保留提示', async () => {
    const executor = vi.fn().mockResolvedValue(false)
    const forkSession = vi.fn().mockResolvedValue({ success: true, boundary: -1 })
    const { store } = await freshChat({ forkSession })
    store.setFileRollbackExecutor(executor)
    const first = makeMessage('user', '问一', { forkTargetId: 'p-1' })
    const answer = makeMessage('assistant', '答一', { taskId: 't-1', fileChanges: [fileChange('v-1', '正文/1.txt')] })
    store.messages = [first, answer]

    await store.requestUserAction('rewind', first)
    await store.resolvePendingImpact(true)

    expect(console.warn).toHaveBeenCalledWith('[chat] 文件回滚部分失败，继续执行对话动作')
    expect(discreteMessage.info).not.toHaveBeenCalled()
    expect(forkSession).toHaveBeenCalled()
  })

  it('无回滚执行器时选择回滚：按保留处理并留痕 + impactKeptFiles', async () => {
    const forkSession = vi.fn().mockResolvedValue({ success: true, boundary: -1 })
    const { store } = await freshChat({ forkSession })
    const first = makeMessage('user', '问一', { forkTargetId: 'p-1' })
    const answer = makeMessage('assistant', '答一', { taskId: 't-1', fileChanges: [fileChange('v-1', '正文/1.txt')] })
    store.messages = [first, answer]

    await store.requestUserAction('rewind', first)
    await store.resolvePendingImpact(true)

    expect(store.fileRollbackAvailable).toBe(false)
    expect(console.warn).toHaveBeenCalledWith('[chat] 未注册文件回滚执行器，按保留文件处理')
    expect(discreteMessage.info).toHaveBeenCalledWith(
      C().ui.chatMessageActions.impactKeptFiles.replaceAll('{files}', '1'),
    )
    expect(forkSession).toHaveBeenCalled()
  })

  it('resolvePendingImpact：无挂起项时为 no-op；setFileRollbackExecutor 置 null 清除可用位', async () => {
    const { store } = await freshChat()
    await store.resolvePendingImpact(true)
    expect(store.actionInFlight).toBe(false)

    const executor = vi.fn().mockResolvedValue(true)
    store.setFileRollbackExecutor(executor)
    expect(store.fileRollbackAvailable).toBe(true)
    store.setFileRollbackExecutor(null)
    expect(store.fileRollbackAvailable).toBe(false)
  })

  it('actionBlocked：执行期间与面板确认流为真；会话在途与命令面占用同样为真', async () => {
    let blockedDuringExec: boolean | null = null
    const executor = vi.fn(async () => {
      blockedDuringExec = store.actionBlocked
      return true
    })
    const forkSession = vi.fn().mockResolvedValue({ success: true, boundary: -1 })
    const { store } = await freshChat({ forkSession })
    expect(store.actionBlocked).toBe(false)

    store.setFileRollbackExecutor(executor)
    const first = makeMessage('user', '问一', { forkTargetId: 'p-1' })
    const answer = makeMessage('assistant', '答一', { taskId: 't-1', fileChanges: [fileChange('v-1', '正文/1.txt')] })
    store.messages = [first, answer]

    await store.requestUserAction('rewind', first)
    await store.resolvePendingImpact(true)
    expect(blockedDuringExec).toBe(true)
    expect(store.actionBlocked).toBe(false)

    store.chatState = 'streaming'
    expect(store.actionBlocked).toBe(true)
    store.chatState = 'idle'
    expect(store.beginCommand()).toBe(true)
    expect(store.actionBlocked).toBe(true)
    store.endCommand()
    expect(store.actionBlocked).toBe(false)
  })

  it('会话切换（setNovelId / newSession / switchHistorySession）清空挂起面板', async () => {
    const forkSession = vi.fn().mockResolvedValue({ success: true })
    const { store } = await freshChat({ forkSession })
    store.setNovelId('novel-act-clear')

    function seedPending(): Promise<void> {
      const first = makeMessage('user', '问一', { forkTargetId: 'p-1' })
      const answer = makeMessage('assistant', '答一', { taskId: 't-1', fileChanges: [fileChange('v-1', '正文/1.txt')] })
      store.messages = [first, answer]
      return store.requestUserAction('rewind', first)
    }

    // setNovelId：切换工作空间即换会话现场
    await seedPending()
    expect(store.pendingImpact).not.toBeNull()
    store.setNovelId('novel-act-clear-2')
    expect(store.pendingImpact).toBeNull()

    // newSession：轮换会话即换对话现场
    await seedPending()
    expect(store.pendingImpact).not.toBeNull()
    await store.newSession()
    expect(store.pendingImpact).toBeNull()

    // switchHistorySession：先沉淀一条历史条目再切回去
    store.setNovelId('novel-act-clear-3')
    store.messages = [makeMessage('user', '要沉淀的对话')]
    store.flushPersistTranscript()
    const historyId = store.sessionId
    await store.newSession()
    store.openHistory()
    await seedPending()
    expect(store.pendingImpact).not.toBeNull()
    await store.switchHistorySession(historyId)
    expect(store.pendingImpact).toBeNull()
  })

  it('newSession 只释放 chat 槽位：运行中的工作流互斥不被连带清除', async () => {
    const { store } = await freshChat()
    store.setNovelId('novel-ai-mode-scope')
    const aiMode = useAiModeStore()
    expect(aiMode.activate('workflow', 'workflow-task-1')).toBe(true)

    await store.newSession()

    expect(aiMode.activeMode).toBe('workflow')
    expect(aiMode.taskId).toBe('workflow-task-1')
    aiMode.clear('workflow', 'workflow-task-1')
  })

  it('switchHistorySession：命令在途时拒绝切换并给出可见提示', async () => {
    const { store } = await freshChat()
    store.setNovelId('novel-history-cmd')
    store.messages = [makeMessage('user', '旧会话内容')]
    store.flushPersistTranscript()
    const oldId = store.sessionId
    await store.newSession()
    store.openHistory()
    expect(store.beginCommand()).toBe(true)

    await expect(store.switchHistorySession(oldId)).resolves.toBe(false)
    expect(discreteMessage.warning).toHaveBeenCalledWith(C().uiMessages.commandInFlightSwitchSession)
    expect(store.sessionId).not.toBe(oldId)
    store.endCommand()
  })

  it('retryMessage（重试气泡在列表内）：移除错误气泡、不重复推送 user 气泡', async () => {
    const { store } = await freshChat()
    store.setNovelId('novel-retry-dedupe')
    const sid = store.sessionId
    const ask = makeMessage('user', '重试的问题', { forkTargetId: 'p-1' })
    const failed = makeMessage('assistant', '失败', {
      streamState: 'error',
      retryContext: { text: '重试的问题', agentId: GENERAL_ID, sessionId: sid, fileScope: [] },
    })
    store.messages = [ask, failed]

    store.retryMessage(failed)
    await vi.waitFor(() => expect(store.chatState).toBe('streaming'))

    expect(store.messages.filter(item => item.role === 'user')).toHaveLength(1)
    expect(store.messages.some(item => item.id === failed.id)).toBe(false)
    const assistant = store.messages.find(item => item.role === 'assistant')
    expect(assistant?.streamState).toBe('streaming')
  })

  it('retryMessage（上下文属于已轮换会话）：拒绝重发并给出会话已轮换提示', async () => {
    const { store } = await freshChat()
    store.setNovelId('novel-retry-stale-session')
    const stale = makeMessage('assistant', '旧会话失败', {
      streamState: 'error',
      retryContext: { text: '旧问题', agentId: GENERAL_ID, sessionId: 'old-session-key', fileScope: [] },
    })
    store.messages = [stale]
    vi.mocked(discreteMessage.warning).mockClear()

    store.retryMessage(stale)

    expect(discreteMessage.warning).toHaveBeenCalledWith(C().uiMessages.sessionRotatedRetry)
    // 消息保留在原处：不把旧会话的重试投进当前会话，也不移除错误气泡
    expect(store.messages).toEqual([stale])
    expect(store.chatState).toBe('idle')
  })

  it('retryMessage（未受理）：原位恢复被移除的错误气泡', async () => {
    const { store } = await freshChat()
    store.setNovelId('novel-retry-restore')
    const sid = store.sessionId
    const ask = makeMessage('user', '重试的问题', { forkTargetId: 'p-1' })
    const failed = makeMessage('assistant', '失败', {
      streamState: 'error',
      retryContext: { text: '重试的问题', agentId: GENERAL_ID, sessionId: sid, fileScope: [] },
    })
    store.messages = [ask, failed]
    // 其他执行面占用 aiMode：sendMessage 的互斥守卫拒绝（未推入任何新消息）
    const aiMode = useAiModeStore()
    aiMode.clear()
    expect(aiMode.activate('workflow', 'workflow-task-2')).toBe(true)

    store.retryMessage(failed)
    await vi.waitFor(() => expect(store.messages.map(item => item.id)).toEqual([ask.id, failed.id]))
    expect(store.chatState).toBe('idle')
    aiMode.clear('workflow', 'workflow-task-2')
  })
})

describe('chat store — 会话轮换闸', () => {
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

  it('newSession 在途：发送/切历史/切代理均被轮换闸拒绝并提示', async () => {
    const { store, inkmind } = await freshChat()
    store.setNovelId('novel-rot-gate')
    await store.loadAgents()
    store.messages = [makeMessage('user', '旧消息')]
    store.flushPersistTranscript()
    const oldId = store.sessionId
    store.openHistory()
    const { promise, resolve } = Promise.withResolvers<{ rotated: boolean }>()
    inkmind.agent.newSession = vi.fn().mockReturnValue(promise)

    const clearing = store.newSession()
    expect(await store.sendMessage('新输入')).toBe(false)
    expect(await store.switchHistorySession(oldId)).toBe(false)
    await store.switchAgent('novel-writer')
    await store.newSession()

    expect(discreteWarnThrottled).toHaveBeenCalledWith('chat-rotating', C().uiMessages.aiMutexBusy)
    expect(inkmind.agent.chat).not.toHaveBeenCalled()
    expect(inkmind.agent.switch).not.toHaveBeenCalled()
    expect(inkmind.agent.newSession).toHaveBeenCalledTimes(1)
    expect(store.currentAgent?.agentId).toBe(GENERAL_ID)

    resolve({ rotated: true })
    await clearing
  })

  it('后台续行轮：首个早到事件建合成承载气泡，后续事件归并同一消息且收尾不改写宿主状态', async () => {
    const { store } = await freshChat()
    store.setNovelId('novel-bg-turn-events')
    const bgTaskId = `${C().paths.backgroundTurnTaskPrefix}bg-session:1`

    store.appendDelta('续行正文', bgTaskId)
    const created = store.messages.find(item => item.taskId === bgTaskId)
    expect(created).toMatchObject({ role: 'assistant', content: '续行正文', streamState: 'streaming' })

    // 同一任务再来正文/思考/工具/子会话/压缩：复用已有消息而非重复新建
    store.appendDelta(' 继续', bgTaskId)
    store.appendReasoning({ taskId: bgTaskId, delta: '推理' })
    store.appendToolEvent({ taskId: bgTaskId, tool: 'read', phase: 'start', callId: 'c1' })
    store.appendSubSessionEvent({ taskId: bgTaskId, subTaskId: 'sub1', agentId: 'novel-writer', phase: 'start' })
    store.appendCompaction({
      sessionId: store.sessionId,
      taskId: bgTaskId,
      compactionId: 'cmp-1',
      shadowedCount: 2,
      shadowedTokens: 100,
      provider: 'p1',
      model: 'm1',
    })
    expect(store.messages.filter(item => item.taskId === bgTaskId)).toHaveLength(1)
    expect(created?.content).toBe('续行正文 继续')

    // 普通前缀不建合成气泡（沿用早到缓冲）；后台任务收尾不改写宿主 chatState/activeTaskId
    store.appendDelta('普通任务正文', 'plain-task-1')
    expect(store.messages.some(item => item.taskId === 'plain-task-1')).toBe(false)
    expect(store.markStreamingDone(bgTaskId, 'stop')).toBe(true)
    expect(store.activeTaskId).toBeNull()
    expect(store.chatState).toBe('idle')
    store.flushPersistTranscript()
  })
})

