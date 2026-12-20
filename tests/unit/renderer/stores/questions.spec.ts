/**
 * questions store 单元测试（问答卡渲染侧）：
 * - init 幂等订阅：重复 init 不重复挂句柄
 * - ASKED 推送入队：同 requestId 去重；不按渲染上限静默淘汰（被淘汰的请求仍占着模型侧作答入口）
 * - SETTLED 推送出队：answered/cancelled 均移除，且不提前释放 busyId
 * - 作答回填：成功出队；IPC 失败保留卡片供重试（busy 复位）；在途互斥
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import type { QuestionAskedPayload } from '@shared/types/agent'
import { C } from '@shared/app-config'

const discreteMocks = vi.hoisted(() => ({ error: vi.fn() }))
vi.mock('../../../../src/renderer/composables/discrete', () => ({
  discreteMessage: { error: discreteMocks.error, info: vi.fn(), success: vi.fn(), warning: vi.fn() },
  discreteWarnThrottled: vi.fn(),
}))

const askedHandlers: Array<(payload: QuestionAskedPayload) => void> = []
const settledHandlers: Array<(payload: { requestId: string; reason: string }) => void> = []
/** 订阅退订句柄（stop 用例观测调用；throwing 控制退订异常隔离） */
const unsubscribers: Array<() => void> = []
let unsubscribeThrows = false
const answerQuestion = vi.fn()
const cancelQuestion = vi.fn()

function payload(requestId: string, overrides: Partial<QuestionAskedPayload> = {}): QuestionAskedPayload {
  return {
    requestId,
    taskId: 'task-1',
    agentId: 'novel-general',
    questions: [{ id: 'q1', question: '选哪个？' }],
    // 缺省按列表窗（全局助手）构造：跨书委派会话的文件域是目标小说而对话面是列表窗，
    // 绝大多数推送的 hostSurface 是 list；novel 面用例显式覆盖
    hostSurface: 'list',
    ownerNovelId: 'nv-1',
    ...overrides,
  }
}

/** 把路由 hash 设为小说窗（对话宿主面 = 'novel'） */
function setNovelRoute(): void {
  const w = (globalThis as Record<string, unknown>).window as { location: { hash: string } }
  w.location.hash = `#${C().routes.novelPrefix}nv-1`
}

beforeEach(() => {
  vi.clearAllMocks()
  askedHandlers.length = 0
  settledHandlers.length = 0
  unsubscribers.length = 0
  unsubscribeThrows = false
  answerQuestion.mockReset()
  cancelQuestion.mockReset()
  const windowMock = {
    inkmind: {
      agent: {
        onQuestionAsked: (callback: (payload: QuestionAskedPayload) => void) => {
          askedHandlers.push(callback)
          return () => {
            if (unsubscribeThrows) throw new Error('退订句柄已失效')
            unsubscribers.push(() => undefined)
          }
        },
        onQuestionSettled: (callback: (payload: { requestId: string; reason: string }) => void) => {
          settledHandlers.push(callback)
          return () => {
            if (unsubscribeThrows) throw new Error('退订句柄已失效')
            unsubscribers.push(() => undefined)
          }
        },
        answerQuestion,
        cancelQuestion,
      },
    },
  }
  // location.hash 是归属判定的依据（宿主面与路由一一对应），桩里必须带 location
  ;(globalThis as Record<string, unknown>).window = { ...windowMock, location: { hash: '#/' } }
  setActivePinia(createPinia())
})

async function freshStore() {
  const { useQuestionsStore } = await import('../../../../src/renderer/stores/questions')
  return useQuestionsStore()
}

describe('questions store', () => {
  it('init 幂等：重复 init 只挂一份订阅', async () => {
    const store = await freshStore()
    store.init()
    store.init()
    expect(askedHandlers).toHaveLength(1)
    expect(settledHandlers).toHaveLength(1)
  })

  it('dispose：退订全部句柄，重挂 init 幂等重订；在途卡片有意保留（推送只发一次，清掉模型无限等待）', async () => {
    const store = await freshStore()
    store.init()
    askedHandlers[0](payload('r1'))
    expect(store.pending.map(item => item.requestId)).toEqual(['r1'])

    store.dispose()
    // 两个订阅的退订句柄都被调用（生产语义：桥接此后不再回调）
    expect(unsubscribers.length).toBe(2)
    expect(store.pending.map(item => item.requestId)).toEqual(['r1'])

    // 重挂宿主：init 重新订阅，已入队卡片继续可答
    store.init()
    expect(askedHandlers).toHaveLength(2)
    askedHandlers[1](payload('r3'))
    expect(store.pending.map(item => item.requestId)).toEqual(['r1', 'r3'])
  })

  it('ASKED 入队去重且不做上限淘汰：全部在途提问都保留作答入口', async () => {
    const store = await freshStore()
    store.init()
    askedHandlers[0](payload('r1'))
    askedHandlers[0](payload('r1'))
    expect(store.pending.map(item => item.requestId)).toEqual(['r1'])
    // 主进程宿主桥按 novel+task 硬单飞，渲染层不得裁剪在途请求（全部保留作答入口）
    for (let i = 2; i <= 6; i += 1) askedHandlers[0](payload(`r${i}`))
    expect(store.pending.length).toBe(6)
    expect(store.pending.map(item => item.requestId)).toEqual(['r1', 'r2', 'r3', 'r4', 'r5', 'r6'])
  })

  // 归属断言（fail-closed）：跨书委派会话的文件域是目标小说而对话面是列表窗。异面推送若
// 被渲染出来，用户看到的卡片无法作答，模型侧 Promise 也会一直悬挂——这类错路由曾让
// 列表窗发起的提问出现在目标小说的工作台右栏。丢弃 + 留痕是唯一正确处置。
describe('questions store 归属断言', () => {
  it('列表窗只受理 hostSurface=list 的推送，novel 面推送被丢弃并留痕', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const store = await freshStore()
    store.init()
    askedHandlers[0](payload('r-list'))
    askedHandlers[0](payload('r-novel', { hostSurface: 'novel', ownerNovelId: 'nv-1' }))
    expect(store.pending.map(item => item.requestId)).toEqual(['r-list'])
    expect(warn).toHaveBeenCalled()
    expect(JSON.stringify(warn.mock.calls)).toContain('r-novel')
    warn.mockRestore()
  })

  it('小说窗只受理 hostSurface=novel 的推送', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    setNovelRoute()
    const store = await freshStore()
    store.init()
    askedHandlers[0](payload('r-list'))
    askedHandlers[0](payload('r-novel', { hostSurface: 'novel' }))
    expect(store.pending.map(item => item.requestId)).toEqual(['r-novel'])
    warn.mockRestore()
  })
})

  it('SETTLED 出队：终态事件不提前释放 busyId（等待对应 invoke 的 finally）', async () => {
    const store = await freshStore()
    store.init()
    askedHandlers[0](payload('r1'))
    askedHandlers[0](payload('r2'))
    const { promise, resolve } = Promise.withResolvers<{ success: boolean }>()
    answerQuestion.mockImplementation(() => promise)
    const first = store.answer('r1', [{ id: 'q1', selected: ['甲'] }])
    await vi.waitFor(() => expect(store.busyId).toBe('r1'))
    // 终态先于 invoke 返回到达：卡片已出队，但 busy 仍归本次 invoke 所有
    settledHandlers[0]({ requestId: 'r1', reason: 'answered' })
    expect(store.pending.map(item => item.requestId)).toEqual(['r2'])
    expect(store.busyId).toBe('r1')
    resolve({ success: true })
    expect(await first).toBe(true)
    expect(store.busyId).toBeNull()
  })

  it('作答成功出队；失败保留卡片供重试', async () => {
    const store = await freshStore()
    store.init()
    askedHandlers[0](payload('r1'))
    answerQuestion.mockResolvedValue({ success: false })
    expect(await store.answer('r1', [{ id: 'q1', selected: ['甲'] }])).toBe(false)
    expect(store.pending).toHaveLength(1)
    expect(store.busyId).toBeNull()
    expect(discreteMocks.error).toHaveBeenCalled()
    answerQuestion.mockResolvedValue({ success: true })
    expect(await store.answer('r1', [{ id: 'q1', selected: ['甲'] }])).toBe(true)
    expect(store.pending).toHaveLength(0)
  })

  it('在途作答互斥：busy 期间二次提交直接拒绝', async () => {
    const store = await freshStore()
    store.init()
    askedHandlers[0](payload('r1'))
    const { promise, resolve } = Promise.withResolvers<{ success: boolean }>()
    answerQuestion.mockImplementation(() => promise)
    const first = store.answer('r1', [{ id: 'q1', selected: ['甲'] }])
    await vi.waitFor(() => expect(store.busyId).toBe('r1'))
    expect(await store.answer('r1', [{ id: 'q1', selected: ['乙'] }])).toBe(false)
    expect(answerQuestion).toHaveBeenCalledTimes(1)
    resolve({ success: true })
    expect(await first).toBe(true)
  })

  it('作答 IPC 抛错：卡片保留供重试、busy 复位，错误经 describeThrown 归一后 toast', async () => {
    const store = await freshStore()
    store.init()
    askedHandlers[0](payload('r1'))
    answerQuestion.mockRejectedValue(new Error('主进程不可达'))

    expect(await store.answer('r1', [{ id: 'q1', selected: ['甲'] }])).toBe(false)

    expect(store.pending.map(item => item.requestId)).toEqual(['r1'])
    expect(store.busyId).toBeNull()
    // 已分类的原因原样透出（describeThrown 对已分类文本不加工）
    expect(discreteMocks.error).toHaveBeenCalledWith('主进程不可达')
  })

  it('作答失败（success:false）：错误文案走 uiMessages.failureGenericPrefix 单一真源', async () => {
    const store = await freshStore()
    store.init()
    askedHandlers[0](payload('r1'))
    answerQuestion.mockResolvedValue({ success: false })

    expect(await store.answer('r1', [{ id: 'q1', selected: ['甲'] }])).toBe(false)

    expect(discreteMocks.error).toHaveBeenCalledWith(C().uiMessages.failureGenericPrefix)
    expect(store.pending).toHaveLength(1)
  })

  it('放弃整组问题：成功出队并释放 busy；失败保留卡片并由 cancelFailed 文案提示', async () => {
    const store = await freshStore()
    store.init()
    askedHandlers[0](payload('r1'))
    cancelQuestion.mockResolvedValueOnce({ success: false })
    expect(await store.cancel('r1')).toBe(false)
    expect(store.pending.map(item => item.requestId)).toEqual(['r1'])
    expect(discreteMocks.error).toHaveBeenCalledWith(C().questionCard.cancelFailed)

    cancelQuestion.mockRejectedValueOnce(new Error('主进程不可达'))
    expect(await store.cancel('r1')).toBe(false)
    expect(store.pending).toHaveLength(1)
    expect(store.busyId).toBeNull()
    expect(discreteMocks.error).toHaveBeenLastCalledWith('主进程不可达')

    cancelQuestion.mockResolvedValueOnce({ success: true })
    expect(await store.cancel('r1')).toBe(true)
    expect(store.pending).toHaveLength(0)
    expect(store.busyId).toBeNull()
  })

  it('作答与放弃共享单飞行互斥门', async () => {
    const store = await freshStore()
    store.init()
    askedHandlers[0](payload('r1'))
    const { promise, resolve } = Promise.withResolvers<{ success: boolean }>()
    answerQuestion.mockImplementation(() => promise)
    const first = store.answer('r1', [{ id: 'q1', selected: ['甲'] }])
    await vi.waitFor(() => expect(store.busyId).toBe('r1'))
    expect(await store.cancel('r1')).toBe(false)
    expect(cancelQuestion).not.toHaveBeenCalled()
    resolve({ success: true })
    expect(await first).toBe(true)
  })
})
