/**
 * agent:question-answer IPC 处理器单元测试（问答卡作答回填的归属裁决与载荷归一）
 *
 * 覆盖：
 * - 归属裁决：待答请求归属窗口必须与发送方 webContents 同一实例（防跨窗代答他会话提问）
 * - 作答载荷归一：answers 形态校验、selected 非字符串元素过滤、custom 去空白后回填、空白 custom 不落字段
 * - 结算回填：命中即 { success: true } 并结算待答 Promise；结算后条目消失，重复作答被拒
 *
 * mock 说明：electron ipcMain.handle 捕获直调（仓库既有口径）；session-manager / dsh-runtime /
 * workspace-init / sync-manager 桩化（本文件不驱动会话）；dsh-tools 仅桩 getAgentIdentity
 * （问答宿主据此解析归属窗口）；user-questions-host 走真实实现（归属、单飞与结算语义是被测面）。
 *
 * 在途状态隔离：真实实现的 pending/activeByScope 是模块级状态，跨用例残留会顶死下一例的提问，
 * 故每次提问用独立 taskId（单飞键 = novel + task），并在 afterEach 经 cancelQuestionsForNovel
 * 收口全部遗留在途问答（与生产关窗收口同一入口）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { WindowManager } from '../../../src/main/window-manager'
import { C } from '../../../src/shared/app-config'
import type { QuestionAskedPayload, QuestionAnswerItem } from '../../../src/shared/types/agent'

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())

vi.mock('electron', () => ({
  app: { isPackaged: false },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    })
  }
}))

const { mockSessionManager } = vi.hoisted(() => ({
  mockSessionManager: {
    chat: vi.fn(),
    switchAgent: vi.fn(),
    newSession: vi.fn(),
    clearSession: vi.fn(),
    abort: vi.fn(),
    resolveByPath: vi.fn(),
    listAgents: vi.fn(),
    listVersions: vi.fn(),
    getVersionDiff: vi.fn(),
    rollbackVersion: vi.fn()
  }
}))

vi.mock('../../../src/main/agent/session-manager.js', () => {
  const MockSessionManager = function MockSessionManager(this: unknown) {
    return mockSessionManager
  }
  return {
    SessionManager: MockSessionManager,
    persistentSessionId: (novelId: string, historyKey: string) => `inkmind:${novelId}::${historyKey}`
  }
})

vi.mock('../../../src/main/agent/dsh-runtime.js', () => ({
  describeEffectiveModel: vi.fn(),
  createDshSession: vi.fn()
}))
vi.mock('../../../src/main/fs/workspace-init.js', () => ({ getWorkspaceRoot: vi.fn(async () => null) }))

const { mockGetAgentIdentity } = vi.hoisted(() => ({ mockGetAgentIdentity: vi.fn() }))
vi.mock('../../../src/main/agent/dsh-tools.js', () => ({ getAgentIdentity: mockGetAgentIdentity }))

import { registerAgentIpc } from '../../../src/main/ipc/agent.js'
import { attachUserQuestionsAnswerer, cancelQuestionsForNovel } from '../../../src/main/agent/user-questions-host.js'

const ASKED = C().ipcChannels.AGENT_QUESTION_ASKED
const SETTLED = C().ipcChannels.AGENT_QUESTION_SETTLED

interface SentMessage { channel: string; payload: unknown }

/** 归属窗口 webContents 桩：记录推送并支持销毁态（关窗竞态下终态推送被跳过） */
function fakeWebContents() {
  const sent: SentMessage[] = []
  let destroyed = false
  return {
    sent,
    markDestroyed: () => { destroyed = true },
    isDestroyed: () => destroyed,
    send: (channel: string, payload: unknown) => { sent.push({ channel, payload }) },
  }
}

const novelWc = fakeWebContents()
const listWc = fakeWebContents()

const getWebContentsMock = vi.fn((novelId: string) => (novelId === 'novel-1' ? novelWc : null))
/** 对话宿主路由：文件域是 novel-1、对话面由 hostSurface 决定（小说窗 vs 列表窗） */
const getConversationHostMock = vi.fn((novelId: string, hostSurface: 'list' | 'novel') =>
  (novelId === 'novel-1' ? (hostSurface === 'novel' ? novelWc : listWc) : null))
const windowManager = {
  getNovelIdByWebContents: vi.fn(() => 'novel-1'),
  getNovelCwd: vi.fn(() => '/novel'),
  getWebContents: getWebContentsMock,
  getConversationHostWebContents: getConversationHostMock,
  onNovelWindowClosed: vi.fn(() => () => undefined)
} as unknown as WindowManager

/** 问答宿主提问入口：attachUserQuestionsAnswerer 注册的 'user-questions/request' 处理器 */
let askQuestion: ((request: unknown) => Promise<unknown>) | null = null

function getHandler(channel: string) {
  const h = handlers.get(channel)
  if (!h) throw new Error(`Handler not found for channel: ${channel}`)
  return h
}

const answer = (event: unknown, data: unknown) => getHandler(C().ipcChannels.AGENT_QUESTION_ANSWER)(event, data)
const cancel = (event: unknown, data: unknown) => getHandler(C().ipcChannels.AGENT_QUESTION_CANCEL)(event, data)

/** 发起一次待答提问：返回其 requestId 与待结算 Promise（ASKED 已推送到归属窗口）
 *  taskId 按用例递增：宿主单飞键是 novel+task，独立 taskId 保证每例都有干净的在途状态 */
let taskSeq = 0
async function startPending(questions: unknown[] = [{ id: 'q1', question: '选哪个？', options: [{ label: '甲' }, { label: '乙' }] }]) {
  const taskId = `t${++taskSeq}`
  mockGetAgentIdentity.mockReturnValue({ agentId: 'novel-writer', scope: { novelId: 'novel-1', taskId, hostSurface: 'novel' } })
  novelWc.sent.length = 0
  const pending = askQuestion!({ questions, agent: { __agent: true } })
  pending.catch(() => undefined)
  await vi.waitFor(() => expect(novelWc.sent.some(item => item.channel === ASKED)).toBe(true))
  const payload = novelWc.sent.find(item => item.channel === ASKED)!.payload as QuestionAskedPayload
  expect(payload.taskId).toBe(taskId)
  return { requestId: payload.requestId, pending, taskId }
}

beforeEach(() => {
  handlers.clear()
  vi.clearAllMocks()
  novelWc.sent.length = 0
  listWc.sent.length = 0
  askQuestion = null
  getWebContentsMock.mockImplementation((novelId: string) => (novelId === 'novel-1' ? novelWc : null))
  getConversationHostMock.mockImplementation((novelId: string, hostSurface: 'list' | 'novel') =>
    (novelId === 'novel-1' ? (hostSurface === 'novel' ? novelWc : listWc) : null))
  attachUserQuestionsAnswerer({
    on: (event: string, handler: (request: unknown) => Promise<unknown>) => {
      if (event === 'user-questions/request') askQuestion = handler
    }
  } as never)
  registerAgentIpc(windowManager)
})

afterEach(() => {
  // 收口遗留在途问答（生产关窗收口同一入口）：释放 pending 与单飞键，避免顶死下一例提问
  cancelQuestionsForNovel('novel-1')
  vi.restoreAllMocks()
})

describe('agent:question-answer 归属裁决', () => {
  it('发送方非归属窗口时拒绝；归属窗口同一实例才放行并结算待答 Promise', async () => {
    const { requestId, pending } = await startPending()
    await expect(answer({ sender: listWc }, { requestId, answers: [{ id: 'q1', selected: ['甲'] }] }))
      .rejects.toThrow('问答请求不属于当前窗口')
    await expect(answer({ sender: novelWc }, { requestId, answers: [{ id: 'q1', selected: ['甲'] }] }))
      .resolves.toEqual({ success: true })
    await expect(pending).resolves.toEqual({ answers: [{ id: 'q1', selected: ['甲'] }] })
  })

  it('跨书委派的对话面在列表窗：问题推到列表窗，作答只认列表窗（小说窗已开也不得代答）', async () => {
    const taskId = `t${++taskSeq}`
    mockGetAgentIdentity.mockReturnValue({ agentId: 'novel-writer', scope: { novelId: 'novel-1', taskId, hostSurface: 'list' } })
    listWc.sent.length = 0
    const pending = askQuestion!({
      questions: [{ id: 'q1', question: '选哪个？', options: [{ label: '甲' }] }],
      agent: { __agent: true },
    })
    pending.catch(() => undefined)
    await vi.waitFor(() => expect(listWc.sent.some(item => item.channel === ASKED)).toBe(true))
    const payload = listWc.sent.find(item => item.channel === ASKED)!.payload as QuestionAskedPayload
    // 小说窗此时是打开的（getWebContents 返回 novelWc），但对话面在列表窗：
    // 归属裁决必须按 hostSurface，而不是按文件域取窗
    await expect(answer({ sender: novelWc }, { requestId: payload.requestId, answers: [{ id: 'q1', selected: ['甲'] }] }))
      .rejects.toThrow('问答请求不属于当前窗口')
    await expect(answer({ sender: listWc }, { requestId: payload.requestId, answers: [{ id: 'q1', selected: ['甲'] }] }))
      .resolves.toEqual({ success: true })
    await expect(pending).resolves.toEqual({ answers: [{ id: 'q1', selected: ['甲'] }] })
  })

  it('归属对话宿主窗口已关（getConversationHostWebContents 返回 null）时拒绝代答', async () => {
    const { requestId } = await startPending()
    getConversationHostMock.mockReturnValue(null)
    await expect(answer({ sender: novelWc }, { requestId, answers: [{ id: 'q1', selected: ['甲'] }] }))
      .rejects.toThrow('问答请求不属于当前窗口')
  })

  it('未知 requestId 时同样按「不属于当前窗口」拒绝', async () => {
    await expect(answer({ sender: novelWc }, { requestId: 'ghost', answers: [] }))
      .rejects.toThrow('问答请求不属于当前窗口')
  })
})

describe('同一会话提问单飞门', () => {
  it('同一 novel+task 已有在途提问时新请求按 aiMutexBusy 拒绝且不重复推送 ASKED；结算释放单飞键后同会话可再提问', async () => {
    const { requestId, pending, taskId } = await startPending()
    // 同一会话再次提问：单飞门直接拒绝（不占位、不推送 ASKED），首个在途条目不受影响
    mockGetAgentIdentity.mockReturnValue({ agentId: 'novel-writer', scope: { novelId: 'novel-1', taskId, hostSurface: 'novel' } })
    await expect(askQuestion!({ questions: [{ id: 'q2', question: '再选？' }], agent: { __agent: true } }))
      .rejects.toThrow(C().uiMessages.aiMutexBusy)
    expect(novelWc.sent.filter(item => item.channel === ASKED)).toHaveLength(1)
    // 首个在途仍可正常回填并结算
    await expect(answer({ sender: novelWc }, { requestId, answers: [{ id: 'q1', selected: ['甲'] }] }))
      .resolves.toEqual({ success: true })
    await expect(pending).resolves.toEqual({ answers: [{ id: 'q1', selected: ['甲'] }] })
    // 结算释放单飞键：同一会话可再次提问（合法连续提问不被永久阻塞）
    const second = askQuestion!({ questions: [{ id: 'q2', question: '再选？' }], agent: { __agent: true } })
    second.catch(() => undefined)
    await vi.waitFor(() => expect(novelWc.sent.filter(item => item.channel === ASKED)).toHaveLength(2))
  })
})

describe('agent:question-cancel 放弃整组问题', () => {
  it('归属窗口校验与作答同口径，成功按 cancelled 结算并拒绝等待中的提问', async () => {
    const { requestId, pending } = await startPending()
    await expect(cancel({ sender: listWc }, { requestId })).rejects.toThrow('问答请求不属于当前窗口')
    await expect(cancel({ sender: novelWc }, null)).rejects.toThrow('问答取消失败')
    await expect(cancel({ sender: novelWc }, { requestId: 42 })).rejects.toThrow('问答请求 ID 无效')
    await expect(cancel({ sender: novelWc }, { requestId })).resolves.toEqual({ success: true })
    await expect(pending).rejects.toThrow(C().uiMessages.questionCancelledByUser)
    expect(novelWc.sent.filter(item => item.channel === SETTLED)).toHaveLength(1)
    expect((novelWc.sent.find(item => item.channel === SETTLED)!.payload as { reason: string }).reason).toBe('cancelled')
    await expect(cancel({ sender: novelWc }, { requestId })).rejects.toThrow('问答请求不属于当前窗口')
  })

  it('未知 requestId 与归属窗口已关时拒绝', async () => {
    await expect(cancel({ sender: novelWc }, { requestId: 'ghost' })).rejects.toThrow('问答请求不属于当前窗口')
    const { requestId } = await startPending()
    getConversationHostMock.mockReturnValue(null)
    await expect(cancel({ sender: novelWc }, { requestId })).rejects.toThrow('问答请求不属于当前窗口')
  })
})

describe('agent:question-answer 载荷归一', () => {
  it('answers 非数组/条目非对象/缺 id 分别以专属文案拒绝', async () => {
    const { requestId } = await startPending()
    await expect(answer({ sender: novelWc }, { requestId, answers: 'q1' })).rejects.toThrow('问答作答清单无效')
    await expect(answer({ sender: novelWc }, { requestId, answers: ['q1'] })).rejects.toThrow('问答作答条目无效')
    await expect(answer({ sender: novelWc }, { requestId, answers: [{}] })).rejects.toThrow('问答作答 ID 无效')
    await expect(answer({ sender: novelWc }, null)).rejects.toThrow('问答作答参数无效')
    await expect(answer({ sender: novelWc }, { requestId })).rejects.toThrow('问答作答清单无效')
    await expect(answer({ sender: novelWc }, { requestId: 42, answers: [] })).rejects.toThrow('问答请求 ID 无效')
    // 上述拒绝均发生在结算之前：合法作答仍可回填
    await expect(answer({ sender: novelWc }, { requestId, answers: [{ id: 'q1', selected: ['甲'] }] }))
      .resolves.toEqual({ success: true })
  })

  it('selected 非字符串元素被过滤、custom 去空白后回填', async () => {
    const { requestId, pending } = await startPending()
    await expect(answer({ sender: novelWc }, {
      requestId,
      answers: [{ id: 'q1', selected: ['甲', 42, null, '乙'], custom: '  自填答案  ' }]
    })).resolves.toEqual({ success: true })
    await expect(pending).resolves.toEqual({ answers: [{ id: 'q1', selected: ['甲', '乙'], custom: '自填答案' }] })
  })

  it('未提供 selected 时按空数组回填，空白 custom 不落字段（问答卡只填自定义输入）', async () => {
    const { requestId, pending } = await startPending([{ id: 'q1', question: '选哪个？' }])
    await expect(answer({ sender: novelWc }, { requestId, answers: [{ id: 'q1', custom: '   ' }] }))
      .resolves.toEqual({ success: true })
    const settled = await pending as { answers: QuestionAnswerItem[] }
    expect(settled.answers).toEqual([{ id: 'q1', selected: [] }])
    expect(settled.answers[0]).not.toHaveProperty('custom')
  })

  it('结算后条目消失：重复作答被拒且终态推送只发生一次', async () => {
    const { requestId } = await startPending()
    await expect(answer({ sender: novelWc }, { requestId, answers: [{ id: 'q1', selected: ['甲'] }] }))
      .resolves.toEqual({ success: true })
    await expect(answer({ sender: novelWc }, { requestId, answers: [{ id: 'q1', selected: ['乙'] }] }))
      .rejects.toThrow('问答请求不属于当前窗口')
    expect(novelWc.sent.filter(item => item.channel === SETTLED)).toHaveLength(1)
  })
})
