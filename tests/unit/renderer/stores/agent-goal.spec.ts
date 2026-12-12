/**
 * agent-goal store 单测（目标状态条 + 会话命令面）：
 * - init 幂等订阅（goal-changed / session-pruned 各一份）与 preload 桥接缺失静默降级
 * - GOAL_CHANGED 推送：按「小说 + 会话」隔离写入；goal=null 删除该会话条目
 * - SESSION_PRUNED 推送：删除条目 + 修剪 toast（固定中文文案，不拼内部原因串）
 * - runCommand：桥接缺失返回失败响应；桥接就绪原样透传主进程响应
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import type {
  AgentGoalChangedPayload,
  AgentGoalStatePayload,
  AgentRunCommandRequest,
  AgentSessionPrunedPayload,
} from '@shared/types/agent'
import { C } from '@shared/app-config'

const discreteMocks = vi.hoisted(() => ({ warning: vi.fn() }))
vi.mock('@/renderer/composables/discrete', () => ({
  discreteMessage: { warning: discreteMocks.warning, error: vi.fn(), success: vi.fn(), info: vi.fn() },
  discreteWarnThrottled: vi.fn(),
}))

import { useAgentGoalStore } from '@/renderer/stores/agent-goal'

const goalHandlers: Array<(payload: AgentGoalChangedPayload) => void> = []
const prunedHandlers: Array<(payload: AgentSessionPrunedPayload) => void> = []
const runCommand = vi.fn()

interface AgentBridge {
  onGoalChanged?: (cb: (payload: AgentGoalChangedPayload) => void) => () => void
  onSessionPruned?: (cb: (payload: AgentSessionPrunedPayload) => void) => () => void
  runCommand?: (args: AgentRunCommandRequest) => Promise<unknown>
}

/** preload 桥接桩；传入 {} 模拟桥接缺失（非 Electron 环境/加载失败） */
function installBridge(agent: AgentBridge = {}) {
  const bridge: AgentBridge = {
    onGoalChanged: cb => { goalHandlers.push(cb); return () => undefined },
    onSessionPruned: cb => { prunedHandlers.push(cb); return () => undefined },
    runCommand,
    ...agent,
  }
  ;(globalThis as Record<string, unknown>).window = { inkmind: { agent: bridge } }
}

function goal(overrides: Partial<AgentGoalStatePayload> = {}): AgentGoalStatePayload {
  return { id: 'goal-1', objective: '写完第一卷', phase: 'active', roundsStarted: 1, maxGoalRounds: 10, ...overrides }
}

beforeEach(() => {
  vi.clearAllMocks()
  goalHandlers.length = 0
  prunedHandlers.length = 0
  runCommand.mockReset()
  setActivePinia(createPinia())
})

afterEach(() => {
  delete (globalThis as Record<string, unknown>).window
})

describe('agent-goal store 订阅', () => {
  it('init：挂载 goal-changed / session-pruned 两个推送，重复调用幂等', () => {
    installBridge()
    const store = useAgentGoalStore()
    store.init()
    store.init()
    expect(goalHandlers).toHaveLength(1)
    expect(prunedHandlers).toHaveLength(1)
  })

  it('dispose：退订全部句柄，重挂 init 幂等重订；goals 有意保留（目标状态随会话存活）', () => {
    const unsubs: Array<() => void> = []
    installBridge({
      onGoalChanged: cb => { goalHandlers.push(cb); return () => { unsubs.push(() => undefined) } },
      onSessionPruned: cb => { prunedHandlers.push(cb); return () => { unsubs.push(() => undefined) } },
    })
    const store = useAgentGoalStore()
    store.init()
    goalHandlers[0]({ novelId: 'novel-1', sessionId: 'session-1', goal: goal() })
    expect(store.goalFor('novel-1', 'session-1')).not.toBeNull()

    store.dispose()
    // 两个订阅的退订句柄都被调用（生产语义：桥接此后不再回调）
    expect(unsubs.length).toBe(2)
    // goals 有意保留：重挂宿主前旧目标状态继续可显示
    expect(store.goalFor('novel-1', 'session-1')).not.toBeNull()

    // 重挂宿主：init 重新订阅，新回调照常归约
    store.init()
    expect(goalHandlers).toHaveLength(2)
    goalHandlers[1]({ novelId: 'novel-1', sessionId: 'session-2', goal: goal() })
    expect(store.goalFor('novel-1', 'session-2')).not.toBeNull()
  })

  it('init：window 缺失（非 Electron 语境）静默降级，不抛错', () => {
    const store = useAgentGoalStore()
    expect(() => store.init()).not.toThrow()
    expect(store.goalFor('novel-1', 'session-1')).toBeNull()
  })

  it('init：inkmind.agent 桥接缺失静默降级（无目标可显示），不抛错', () => {
    ;(globalThis as Record<string, unknown>).window = {}
    const store = useAgentGoalStore()
    expect(() => store.init()).not.toThrow()
    expect(goalHandlers).toHaveLength(0)
  })
})

describe('agent-goal store 目标推送归约', () => {
  it('GOAL_CHANGED：目标按「小说 + 会话」隔离写入，跨书跨会话互不可见', () => {
    installBridge()
    const store = useAgentGoalStore()
    store.init()

    goalHandlers[0]({ novelId: 'novel-1', sessionId: 'session-1', goal: goal({ objective: '甲目标' }) })
    goalHandlers[0]({ novelId: 'novel-1', sessionId: 'session-2', goal: goal({ objective: '乙目标' }) })
    goalHandlers[0]({ novelId: 'novel-2', sessionId: 'session-1', goal: goal({ objective: '丙目标' }) })

    expect(store.goalFor('novel-1', 'session-1')?.objective).toBe('甲目标')
    expect(store.goalFor('novel-1', 'session-2')?.objective).toBe('乙目标')
    expect(store.goalFor('novel-2', 'session-1')?.objective).toBe('丙目标')
    expect(store.goalFor('novel-2', 'session-2')).toBeNull()
  })

  it('GOAL_CHANGED：goal=null（目标结束/不可见）删除该会话条目', () => {
    installBridge()
    const store = useAgentGoalStore()
    store.init()

    goalHandlers[0]({ novelId: 'novel-1', sessionId: 'session-1', goal: goal() })
    expect(store.goalFor('novel-1', 'session-1')).not.toBeNull()

    goalHandlers[0]({ novelId: 'novel-1', sessionId: 'session-1', goal: null })
    expect(store.goalFor('novel-1', 'session-1')).toBeNull()
  })

  it('SESSION_PRUNED：删除条目并给固定修剪提示（不拼内部原因串）', () => {
    installBridge()
    const store = useAgentGoalStore()
    store.init()
    goalHandlers[0]({ novelId: 'novel-1', sessionId: 'session-1', goal: goal() })

    prunedHandlers[0]({ novelId: 'novel-1', sessionId: 'session-1', reason: 'history-discard' })

    expect(store.goalFor('novel-1', 'session-1')).toBeNull()
    // 文案真源 uiMessages.sessionPruned：reason 是内部枚举值，不进入用户可见提示
    expect(discreteMocks.warning).toHaveBeenCalledWith(C().uiMessages.sessionPruned)
  })
})

describe('agent-goal store 会话命令面', () => {
  it('runCommand：桥接缺失（非 Electron/加载失败）返回失败响应而非抛错', async () => {
    ;(globalThis as Record<string, unknown>).window = { inkmind: { agent: {} } }
    const store = useAgentGoalStore()
    const response = await store.runCommand({ sessionId: 'session-1', command: 'compact' })
    expect(response.success).toBe(false)
    expect(response.error).toBe('当前环境不支持会话命令（preload 桥接缺失）')
  })

  it('runCommand：无 window 时同样返回失败响应（斜杠命令入口不崩）', async () => {
    const store = useAgentGoalStore()
    const response = await store.runCommand({ sessionId: 'session-1', command: 'goal', input: '继续' })
    expect(response).toEqual({ success: false, error: '当前环境不支持会话命令（preload 桥接缺失）' })
  })

  it('runCommand：桥接就绪时原样透传请求并回传主进程响应', async () => {
    installBridge()
    runCommand.mockResolvedValue({ success: true, output: '目标已更新' })
    const store = useAgentGoalStore()
    const args: AgentRunCommandRequest = { sessionId: 'session-1', command: 'goal', input: '把目标改成写完第二卷' }

    const response = await store.runCommand(args)

    expect(runCommand).toHaveBeenCalledWith(args)
    expect(response).toEqual({ success: true, output: '目标已更新' })
  })
})
