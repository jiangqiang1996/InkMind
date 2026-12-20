/**
 * user-questions-host 单元测试（官方问答栈宿主桥）：
 * - 提问路由：有归属窗口的代理身份 → AGENT_QUESTION_ASKED 推送到该窗口；无归属窗口 fail-closed 拒绝（ASK_ABORTED）
 * - 作答回填：resolveQuestion 命中即 SETTLED(answered) + promise 解析；未知/重复回填幂等拒绝（false）
 * - 中止收口：signal abort 与关窗（cancelQuestionsForNovel）均 SETTLED(cancelled) + ASK_ABORTED 拒绝
 * - 销毁竞态：终态结算时窗口已销毁 → 跳过 SETTLED 推送，promise 与条目清理不受影响
 * - 书名定名特例已随导入书名自动识别（agent/import-title.ts）删除：本桥只承载通用问答
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const { mockGetAgentIdentity } = vi.hoisted(() => ({
  mockGetAgentIdentity: vi.fn(),
}))
vi.mock('../../../src/main/agent/dsh-tools.js', () => ({ getAgentIdentity: mockGetAgentIdentity }))

import { attachUserQuestionsAnswerer, attachUserQuestionsWindowManager, cancelQuestion, resolveQuestion, pendingNovelOf, cancelQuestionsForNovel } from '../../../src/main/agent/user-questions-host.js'
import { C } from '../../../src/shared/app-config.js'
import type { QuestionAskedPayload, QuestionSettledPayload } from '../../../src/shared/types/agent.js'

interface SentMessage { channel: string; payload: unknown }

/** 伪造归属窗口的 webContents：终态推送前宿主会探 isDestroyed（关窗竞态防御），mock 须同形 */
interface FakeWebContents {
  sent: SentMessage[]
  markDestroyed: () => void
  isDestroyed: () => boolean
  send: (channel: string, payload: unknown) => void
}

function fakeWebContents(): FakeWebContents {
  const sent: SentMessage[] = []
  let destroyed = false
  return {
    sent,
    markDestroyed: () => { destroyed = true },
    isDestroyed: () => destroyed,
    send: (channel, payload) => { sent.push({ channel, payload }) },
  }
}

/** 推送即抛错的窗口桩：模拟 destroy 与 Map 清理之间的窗口期（webContents 已不可写）；
 *  载荷仍记录在 sent，供用例取回 requestId 断言条目已收口 */
function throwingWebContents(failChannel: string): FakeWebContents {
  const base = fakeWebContents()
  return {
    ...base,
    send: (channel: string, payload: unknown) => {
      base.sent.push({ channel, payload })
      if (channel === failChannel) throw new Error('Object has been destroyed')
    },
  }
}

/** 探活型窗口桩：首次探活正常（ASKED 推送得以发出），此后探活抛错
 *  （模拟 destroy 与 Map 清理之间的窗口期：webContents 已不可访问） */
function probingWindowThenDeadWebContents(): FakeWebContents {
  const base = fakeWebContents()
  let probes = 0
  return {
    ...base,
    isDestroyed: () => {
      probes += 1
      if (probes > 1) throw new Error('Object has been destroyed')
      return false
    },
  }
}

function fakeCtx(): { handler: (request: unknown) => Promise<unknown> } {
  const store: { handler: ((request: unknown) => Promise<unknown>) | null } = { handler: null }
  const ctx = {
    on: (event: string, handler: (request: unknown) => Promise<unknown>) => {
      if (event === 'user-questions/request') store.handler = handler
    },
  }
  attachUserQuestionsAnswerer(ctx as never)
  return { handler: (request: unknown) => store.handler!(request) }
}

const ASKED = C().ipcChannels.AGENT_QUESTION_ASKED
const SETTLED = C().ipcChannels.AGENT_QUESTION_SETTLED

let novelWc: FakeWebContents
let listWc: FakeWebContents

/**
 * 窗口管理器桩：对话面路由（getConversationHostWebContents）与文件面路由（getWebContents）
 * 是两个语义，提问只经前者。默认把 hostSurface='list' 的会话投到列表窗、其余投到小说窗口，
 * 与 WindowManager 真实实现的分流一致。
 */
function attachWindowManager(getWebContents: (id: string) => FakeWebContents | null): void {
  attachUserQuestionsWindowManager({
    getWebContents,
    getConversationHostWebContents: (novelId: string, hostSurface: 'list' | 'novel') =>
      hostSurface === 'list' ? getWebContents(C().globalAssistant.sessionId) : getWebContents(novelId),
  } as never)
}

beforeEach(() => {
  vi.clearAllMocks()
  novelWc = fakeWebContents()
  listWc = fakeWebContents()
  attachWindowManager(
    (novelId: string) => (novelId === 'nv-1' ? novelWc : novelId === C().globalAssistant.sessionId ? listWc : null),
  )
})

function request(overrides: Record<string, unknown> = {}) {
  return {
    questions: [{ id: 'q1', question: '选哪个？', options: [{ label: '甲' }, { label: '乙' }] }],
    agent: { __agent: true },
    ...overrides,
  }
}

describe('提问路由', () => {
  it('工作流/非交互会话请求问答在宿主 seam 直接拒绝，不向渲染端推送卡片', async () => {
    const ctx = fakeCtx()
    for (const identity of [
      { workflowScope: { runId: 'r1', nodeId: 'p1', visit: 1, attempt: 1, profile: 'prompt-write' } },
      { questionsVisible: false },
      { approvalExempt: true },
    ]) {
      mockGetAgentIdentity.mockReturnValue({
        agentId: 'novel-writer', scope: { novelId: 'nv-1', taskId: 'task-1', hostSurface: 'novel' }, ...identity,
      })
      await expect(ctx.handler(request())).rejects.toMatchObject({ code: 'ASK_ABORTED' })
    }
    expect(novelWc.sent).toHaveLength(0)
    expect(listWc.sent).toHaveLength(0)
  })

  it('小说窗代理身份：ASKED 推送归属窗口且载荷剥离 intent', async () => {
    mockGetAgentIdentity.mockReturnValue({ agentId: 'novel-writer', scope: { novelId: 'nv-1', taskId: 'task-1', hostSurface: 'novel' } })
    const ctx = fakeCtx()
    const pendingPromise = ctx.handler(request({ questions: [{ id: 'q1', question: '选哪个？', intent: 'plan-review', options: [{ label: '甲' }] }] }))
    await vi.waitFor(() => expect(novelWc.sent).toHaveLength(1))
    const payload = novelWc.sent[0].payload as QuestionAskedPayload
    expect(novelWc.sent[0].channel).toBe(ASKED)
    expect(payload.taskId).toBe('task-1')
    expect(payload.agentId).toBe('novel-writer')
    expect(payload.questions[0]).toEqual({ id: 'q1', question: '选哪个？', options: [{ label: '甲' }] })
    expect(pendingNovelOf(payload.requestId)).toBe('nv-1')
    // 作答回填后 promise 解析为 { answers }
    expect(resolveQuestion(payload.requestId, [{ id: 'q1', selected: ['甲'] }])).toBe(true)
    await expect(pendingPromise).resolves.toEqual({ answers: [{ id: 'q1', selected: ['甲'] }] })
    expect(novelWc.sent[1].channel).toBe(SETTLED)
    expect((novelWc.sent[1].payload as QuestionSettledPayload).reason).toBe('answered')
  })

  it('全局会话身份：推送列表窗', async () => {
    mockGetAgentIdentity.mockReturnValue({ agentId: 'global', scope: { novelId: C().globalAssistant.sessionId, taskId: 'task-g', hostSurface: 'list' } })
    const ctx = fakeCtx()
    // 提问未作答是本用例的正常终态：挂 catch 免得后续收口的 reject 变成 unhandled rejection
    void ctx.handler(request()).catch(() => undefined)
    await vi.waitFor(() => expect(listWc.sent).toHaveLength(1))
    expect(listWc.sent[0].channel).toBe(ASKED)
  })

  it('载荷携带 hostSurface 与 ownerNovelId：渲染层据此做归属断言', async () => {
    mockGetAgentIdentity.mockReturnValue({ agentId: 'novel-writer', scope: { novelId: 'nv-1', taskId: 'task-1', hostSurface: 'novel' } })
    const ctx = fakeCtx()
    // 提问未作答是本用例的正常终态：挂 catch 免得后续收口的 reject 变成 unhandled rejection
    void ctx.handler(request()).catch(() => undefined)
    await vi.waitFor(() => expect(novelWc.sent).toHaveLength(1))
    const payload = novelWc.sent[0].payload as QuestionAskedPayload
    expect(payload.hostSurface).toBe('novel')
    expect(payload.ownerNovelId).toBe('nv-1')
  })

  // 回归钉：跨书委派会话的文件域是目标小说、对话面是列表窗。按 novelId 路由会把列表窗
  // 发起的提问投到小说窗口——用户在列表窗既看不到也答不了，对话被劈成两半。
  it('跨书委派会话（hostSurface=list）：提问落列表窗而非目标小说窗口', async () => {
    mockGetAgentIdentity.mockReturnValue({ agentId: 'novel-writer', scope: { novelId: 'nv-1', taskId: 'task-delegate', hostSurface: 'list' } })
    const ctx = fakeCtx()
    // 提问未作答是本用例的正常终态：挂 catch 免得后续收口的 reject 变成 unhandled rejection
    void ctx.handler(request()).catch(() => undefined)
    await vi.waitFor(() => expect(listWc.sent).toHaveLength(1))
    expect(novelWc.sent).toHaveLength(0)
    const payload = listWc.sent[0].payload as QuestionAskedPayload
    expect(payload.hostSurface).toBe('list')
    // 归属小说仍是目标小说（文件域），与宿主面不同——两者都是诊断必需的信息
    expect(payload.ownerNovelId).toBe('nv-1')
  })

  it('两个不同小说的委派会话互不判单飞（单飞键含 hostSurface）', async () => {
    const ctx = fakeCtx()
    mockGetAgentIdentity.mockReturnValue({ agentId: 'novel-writer', scope: { novelId: 'nv-1', taskId: 'task-a', hostSurface: 'list' } })
    const first = ctx.handler(request())
    await vi.waitFor(() => expect(listWc.sent).toHaveLength(1))
    // 同为列表窗对话面、但归属小说不同 + taskId 不同：两次提问都应被受理
    mockGetAgentIdentity.mockReturnValue({ agentId: 'novel-writer', scope: { novelId: 'nv-2', taskId: 'task-b', hostSurface: 'list' } })
    const second = ctx.handler(request())
    await vi.waitFor(() => expect(listWc.sent).toHaveLength(2))
    expect(resolveQuestion((listWc.sent[0].payload as QuestionAskedPayload).requestId, [{ id: 'q1', selected: ['甲'] }])).toBe(true)
    expect(resolveQuestion((listWc.sent[1].payload as QuestionAskedPayload).requestId, [{ id: 'q1', selected: ['乙'] }])).toBe(true)
    await expect(first).resolves.toBeTruthy()
    await expect(second).resolves.toBeTruthy()
  })

  it('同一委派会话的重复提问：单飞拒绝后一个', async () => {
    mockGetAgentIdentity.mockReturnValue({ agentId: 'novel-writer', scope: { novelId: 'nv-1', taskId: 'task-a', hostSurface: 'list' } })
    const ctx = fakeCtx()
    // 提问未作答是本用例的正常终态：挂 catch 免得后续收口的 reject 变成 unhandled rejection
    void ctx.handler(request()).catch(() => undefined)
    await vi.waitFor(() => expect(listWc.sent).toHaveLength(1))
    await expect(ctx.handler(request())).rejects.toThrow(C().uiMessages.aiMutexBusy)
  })

  it('无归属窗口：fail-closed 拒绝 ASK_ABORTED 且不推送', async () => {
    mockGetAgentIdentity.mockReturnValue({ agentId: 'novel-writer', scope: { novelId: 'nv-missing', taskId: 'task-x', hostSurface: 'novel' } })
    const ctx = fakeCtx()
    await expect(ctx.handler(request())).rejects.toMatchObject({ name: 'UserQuestionError', code: 'ASK_ABORTED' })
    expect(novelWc.sent).toHaveLength(0)
  })

  it('提问缺少代理身份：fail-closed 拒绝（错误文案同取消口径）且不触碰任何窗口', async () => {
    mockGetAgentIdentity.mockReturnValue(null)
    const ctx = fakeCtx()
    const rejection = ctx.handler(request())
    await expect(rejection).rejects.toMatchObject({ name: 'UserQuestionError', code: 'ASK_ABORTED' })
    await expect(rejection).rejects.toThrow(C().uiMessages.questionCancelled)
    expect(novelWc.sent).toHaveLength(0)
    expect(listWc.sent).toHaveLength(0)
  })
})

describe('作答与收口', () => {
  it('未知 requestId 与重复回填：幂等拒绝', async () => {
    mockGetAgentIdentity.mockReturnValue({ agentId: 'novel-writer', scope: { novelId: 'nv-1', taskId: 't', hostSurface: 'novel' } })
    const ctx = fakeCtx()
    // 提问未作答是本用例的正常终态：挂 catch 免得后续收口的 reject 变成 unhandled rejection
    void ctx.handler(request()).catch(() => undefined)
    await vi.waitFor(() => expect(novelWc.sent).toHaveLength(1))
    const requestId = (novelWc.sent[0].payload as QuestionAskedPayload).requestId
    expect(resolveQuestion('nope', [])).toBe(false)
    expect(resolveQuestion(requestId, [{ id: 'q1', selected: ['甲'] }])).toBe(true)
    expect(resolveQuestion(requestId, [{ id: 'q1', selected: ['乙'] }])).toBe(false)
  })

  it('用户放弃整组问题：SETTLED(cancelled) + 专属取消错误拒绝，且重复放弃返回 false', async () => {
    mockGetAgentIdentity.mockReturnValue({ agentId: 'novel-writer', scope: { novelId: 'nv-1', taskId: 't', hostSurface: 'novel' } })
    const ctx = fakeCtx()
    const pendingPromise = ctx.handler(request())
    await vi.waitFor(() => expect(novelWc.sent).toHaveLength(1))
    const requestId = (novelWc.sent[0].payload as QuestionAskedPayload).requestId
    expect(cancelQuestion('nope')).toBe(false)
    expect(cancelQuestion(requestId)).toBe(true)
    await expect(pendingPromise).rejects.toThrow(C().uiMessages.questionCancelledByUser)
    expect((novelWc.sent[1].payload as QuestionSettledPayload).reason).toBe('cancelled')
    expect(pendingNovelOf(requestId)).toBeNull()
    expect(cancelQuestion(requestId)).toBe(false)
  })

  it('signal abort：SETTLED(cancelled) + ASK_ABORTED 拒绝', async () => {
    mockGetAgentIdentity.mockReturnValue({ agentId: 'novel-writer', scope: { novelId: 'nv-1', taskId: 't', hostSurface: 'novel' } })
    const ctx = fakeCtx()
    const controller = new AbortController()
    const pendingPromise = ctx.handler(request({ signal: controller.signal }))
    await vi.waitFor(() => expect(novelWc.sent).toHaveLength(1))
    const requestId = (novelWc.sent[0].payload as QuestionAskedPayload).requestId
    controller.abort()
    await expect(pendingPromise).rejects.toMatchObject({ code: 'ASK_ABORTED' })
    expect((novelWc.sent[1].payload as QuestionSettledPayload).reason).toBe('cancelled')
    expect(pendingNovelOf(requestId)).toBeNull()
  })

  it('关窗收口：该小说在途问答全部 cancelled，他小说不受影响', async () => {
    mockGetAgentIdentity.mockReturnValue({ agentId: 'novel-writer', scope: { novelId: 'nv-1', taskId: 't', hostSurface: 'novel' } })
    const ctx = fakeCtx()
    const first = ctx.handler(request())
    await vi.waitFor(() => expect(novelWc.sent).toHaveLength(1))
    const firstId = (novelWc.sent[0].payload as QuestionAskedPayload).requestId
    mockGetAgentIdentity.mockReturnValue({ agentId: 'novel-writer', scope: { novelId: 'nv-2', taskId: 't2', hostSurface: 'novel' } })
    const otherWc = fakeWebContents()
    attachWindowManager((novelId: string) => (novelId === 'nv-1' ? novelWc : novelId === 'nv-2' ? otherWc : null))
    const second = ctx.handler(request())
    await vi.waitFor(() => expect(otherWc.sent).toHaveLength(1))
    const secondId = (otherWc.sent[0].payload as QuestionAskedPayload).requestId
    cancelQuestionsForNovel('nv-1')
    await expect(first).rejects.toMatchObject({ code: 'ASK_ABORTED' })
    // 终态按 requestId 回推到归属窗口；他小说窗口不受牵连
    expect(novelWc.sent[1].payload).toEqual({ requestId: firstId, reason: 'cancelled' })
    expect(otherWc.sent).toHaveLength(1)
    cancelQuestionsForNovel('nv-2')
    await expect(second).rejects.toMatchObject({ code: 'ASK_ABORTED' })
    expect(otherWc.sent[1].payload).toEqual({ requestId: secondId, reason: 'cancelled' })
  })

  it('列表窗宿主的跨书提问不因目标小说窗口关闭被取消', async () => {
    mockGetAgentIdentity.mockReturnValue({ agentId: 'novel-writer', scope: { novelId: 'nv-1', taskId: 't-list', hostSurface: 'list' } })
    const ctx = fakeCtx()
    const pendingPromise = ctx.handler(request())
    await vi.waitFor(() => expect(listWc.sent).toHaveLength(1))
    const requestId = (listWc.sent[0].payload as QuestionAskedPayload).requestId
    cancelQuestionsForNovel('nv-1')
    expect(pendingNovelOf(requestId)).toBe('nv-1')
    expect(resolveQuestion(requestId, [{ id: 'q1', selected: ['甲'] }])).toBe(true)
    await expect(pendingPromise).resolves.toEqual({ answers: [{ id: 'q1', selected: ['甲'] }] })
  })

  it('结算时窗口已销毁：跳过终态推送但作答仍回填', async () => {
    mockGetAgentIdentity.mockReturnValue({ agentId: 'novel-writer', scope: { novelId: 'nv-1', taskId: 't', hostSurface: 'novel' } })
    const ctx = fakeCtx()
    const pendingPromise = ctx.handler(request())
    await vi.waitFor(() => expect(novelWc.sent).toHaveLength(1))
    const requestId = (novelWc.sent[0].payload as QuestionAskedPayload).requestId
    novelWc.markDestroyed()
    expect(resolveQuestion(requestId, [{ id: 'q1', selected: ['甲'] }])).toBe(true)
    await expect(pendingPromise).resolves.toEqual({ answers: [{ id: 'q1', selected: ['甲'] }] })
    expect(novelWc.sent).toHaveLength(1)
    expect(pendingNovelOf(requestId)).toBeNull()
  })

  it('提问推送抛错（销毁窗口期）：条目立即收口并以 ASK_ABORTED 拒绝', async () => {
    mockGetAgentIdentity.mockReturnValue({ agentId: 'novel-writer', scope: { novelId: 'nv-1', taskId: 't', hostSurface: 'novel' } })
    const failingWc = throwingWebContents(ASKED)
    attachWindowManager(() => failingWc)
    const ctx = fakeCtx()
    await expect(ctx.handler(request())).rejects.toMatchObject({ code: 'ASK_ABORTED' })
    // 条目已清理：pending 残留会让同 requestId 永久悬空
    const requestId = (failingWc.sent[0].payload as QuestionAskedPayload).requestId
    expect(pendingNovelOf(requestId)).toBeNull()
    expect(resolveQuestion(requestId, [])).toBe(false)
  })

  it('终态推送抛错（销毁窗口期）：作答回填与条目清理不受影响', async () => {
    mockGetAgentIdentity.mockReturnValue({ agentId: 'novel-writer', scope: { novelId: 'nv-1', taskId: 't', hostSurface: 'novel' } })
    const failingWc = throwingWebContents(SETTLED)
    attachWindowManager(() => failingWc)
    const ctx = fakeCtx()
    const pendingPromise = ctx.handler(request())
    await vi.waitFor(() => expect(failingWc.sent).toHaveLength(1))
    const requestId = (failingWc.sent[0].payload as QuestionAskedPayload).requestId
    expect(resolveQuestion(requestId, [{ id: 'q1', selected: ['甲'] }])).toBe(true)
    await expect(pendingPromise).resolves.toEqual({ answers: [{ id: 'q1', selected: ['甲'] }] })
    expect(pendingNovelOf(requestId)).toBeNull()
    expect(failingWc.sent[1].channel).toBe(SETTLED)
  })

  it('终态推送前窗口探活抛错：作答回填与条目清理不受影响（终态推送失败被吞掉并留痕）', async () => {
    mockGetAgentIdentity.mockReturnValue({ agentId: 'novel-writer', scope: { novelId: 'nv-1', taskId: 't', hostSurface: 'novel' } })
    const dyingWc = probingWindowThenDeadWebContents()
    attachWindowManager(() => dyingWc)
    const ctx = fakeCtx()
    const pendingPromise = ctx.handler(request())
    await vi.waitFor(() => expect(dyingWc.sent).toHaveLength(1))
    const requestId = (dyingWc.sent[0].payload as QuestionAskedPayload).requestId
    expect(resolveQuestion(requestId, [{ id: 'q1', selected: ['甲'] }])).toBe(true)
    await expect(pendingPromise).resolves.toEqual({ answers: [{ id: 'q1', selected: ['甲'] }] })
    // 终态未送达（探活抛错先于 send），但模型侧的 Promise 已按作答解析
    expect(dyingWc.sent).toHaveLength(1)
    expect(pendingNovelOf(requestId)).toBeNull()
  })

  it('signal 在注册监听前已 aborted：浏览器不补发事件，宿主显式收口并释放单飞名额', async () => {
    mockGetAgentIdentity.mockReturnValue({ agentId: 'novel-writer', scope: { novelId: 'nv-1', taskId: 't', hostSurface: 'novel' } })
    const controller = new AbortController()
    controller.abort()
    const ctx = fakeCtx()

    await expect(ctx.handler(request({ signal: controller.signal }))).rejects.toMatchObject({ code: 'ASK_ABORTED' })

    // 收口发生在 ASKED 推送之前：只推一条终态，取消原因可据此还原
    expect(novelWc.sent).toHaveLength(1)
    expect(novelWc.sent[0].channel).toBe(SETTLED)
    expect(novelWc.sent[0].payload).toMatchObject({ reason: 'cancelled' })
    // 单飞名额已释放：同会话可以继续提问（否则该会话永久卡在 ASK_ABORTED）
    const next = ctx.handler(request())
    await vi.waitFor(() => expect(novelWc.sent).toHaveLength(2))
    expect(novelWc.sent[1].channel).toBe(ASKED)
    resolveQuestion((novelWc.sent[1].payload as QuestionAskedPayload).requestId, [])
    await expect(next).resolves.toEqual({ answers: [] })
  })
})
