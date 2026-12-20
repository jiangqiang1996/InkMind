/**
 * writing store 补充分支测试
 *
 * 仅覆盖 writing.spec.ts 未包含的分支（行号易随源码演进漂移，故只引用符号名）:
 * 批量进度事件透传窗口的 lastBatchTaskId 过滤——上一批量任务 settle 后重开的
 * 透传窗口（isBatchRunning=true 且 batchTaskId 尚未写入）必须拒绝归属上一任务的迟到 settled 帧。
 * 另覆盖批量受理的三态受理（BatchStartOutcome = accepted / settled / rejected）的 rejected 档。
 * 基础用例（setAllTargets/startBatch/进度事件/cancelBatch/dailyGoal/dailyProgress/submitArticleRewrite）见 writing.spec.ts。
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useWritingStore } from '@/renderer/stores/writing'
import { useAiModeStore } from '@/renderer/stores/aiMode'
import type { BatchProgressPayload } from '@shared/types/writing'
import { notify } from '@/renderer/composables/useNotifications'

// notify 副作用 mock：批量终态的「完成/失败通知」按调用计数断言（node 环境无 Electron 通知桥）
vi.mock('@/renderer/composables/useNotifications', () => ({
  notify: vi.fn().mockResolvedValue(undefined),
}))

let progressCallback: ((data: BatchProgressPayload) => void) | null = null
let mockBatchGenerate: Mock
let mockOnBatchProgress: Mock

function setupInkmindMock() {
  progressCallback = null

  mockBatchGenerate = vi.fn()
  mockOnBatchProgress = vi.fn((cb: (data: BatchProgressPayload) => void) => {
    progressCallback = cb
    // 返回真实退订函数：store 的「订阅仅一次」守卫以 batchUnsub 真值判定
    return () => {}
  })

  const mockWindow = {
    inkmind: {
      writing: {
        batchGenerate: mockBatchGenerate,
        onBatchProgress: mockOnBatchProgress,
      },
    },
  }

  // stubGlobal 与 afterEach 的 unstubAllGlobals 配对，避免伪造 window 污染同 worker 后续测试文件
  vi.stubGlobal('window', mockWindow)
}

function makeProgress(overrides: Partial<BatchProgressPayload> = {}): BatchProgressPayload {
  return {
    taskId: 'task-1',
    totalFiles: 5,
    completedFiles: 0,
    results: [],
    ...overrides,
  }
}

describe('writing store — 补充', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    setupInkmindMock()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  /** 经 startBatch 完成订阅并写入 batchTaskId：subscribeBatchEvents 已收敛为 store 内部函数 */
  async function subscribeViaStartBatch(taskId = 'task-1') {
    const store = useWritingStore()
    store.batchTargets = [{ path: 'a.txt', checked: true }]
    mockBatchGenerate.mockResolvedValue({ taskId, accepted: true })
    // 三态受理：任务在途 → accepted 档
    expect(await store.startBatch('novel-writer', 'go')).toBe('accepted')
    return store
  }

  it('批量进度事件：上一批量任务的迟到 settled 帧被拒（透传窗口的 lastBatchTaskId 过滤）', async () => {
    // 第一轮：task-1 settled 终态 → batchTaskId 复位 null、lastBatchTaskId 归档 task-1
    const store = await subscribeViaStartBatch('task-1')
    progressCallback!(makeProgress({ taskId: 'task-1', settled: true, completedFiles: 5, totalFiles: 5 }))
    expect(store.isBatchRunning).toBe(false)
    expect(store.batchTaskId).toBeNull()

    // 第二轮：batchGenerate 挂起 → isBatchRunning=true、batchTaskId 尚未写入（透传窗口重开）
    const gate = Promise.withResolvers<{ taskId: string; accepted: boolean }>()
    mockBatchGenerate.mockImplementation(() => gate.promise)
    store.batchTargets = [{ path: 'a.txt', checked: true }]
    const pending = store.startBatch('novel-writer', 'go')
    expect(store.isBatchRunning).toBe(true)
    expect(store.batchTaskId).toBeNull()
    expect(store.batchProgress).toBeNull()
    vi.mocked(notify).mockClear()

    // 归属 task-1（=== lastBatchTaskId）的迟到/重复 settled 帧必须被拒：
    // 否则误复位 isBatchRunning 并弹出与实际不符的「批量生成完成」通知
    progressCallback!(makeProgress({ taskId: 'task-1', settled: true, completedFiles: 5, totalFiles: 5 }))
    expect(store.isBatchRunning).toBe(true)
    expect(store.batchProgress).toBeNull()
    expect(notify).not.toHaveBeenCalled()

    // 新 taskId 的帧正常透传（startBatch 响应写入 batchTaskId 前的早到事件窗口）
    const next = makeProgress({ taskId: 'task-2', completedFiles: 2, totalFiles: 5 })
    progressCallback!(next)
    expect(store.batchProgress).toEqual(next)
    expect(store.isBatchRunning).toBe(true)

    gate.resolve({ taskId: 'task-2', accepted: true })
    // 新任务绑定成功 → accepted 档（早到帧非 settled 终态，任务继续在途）
    expect(await pending).toBe('accepted')
  })

  it('批量受理 IPC 抛错：写入原因、复位运行态并释放互斥槽', async () => {
    const store = useWritingStore()
    store.batchTargets = [{ path: 'notes/outline.md', checked: true }]
    mockBatchGenerate.mockRejectedValue(new Error('模型不可用'))

    // 三态受理：受理窗口内抛错属未受理 → rejected 档
    expect(await store.startBatch('novel-writer', 'go')).toBe('rejected')
    // 原因可见、运行态复位、互斥槽释放（否则全部 AI 入口被永久锁死）
    expect(store.batchError).toContain('模型不可用')
    expect(store.isBatchRunning).toBe(false)
    expect(store.batchTaskId).toBeNull()
    expect(store.batchProgress).toBeNull()
    expect(useAiModeStore().activeMode).toBeNull()
  })
})
