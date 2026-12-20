/**
 * writing Pinia store 单元测试
 *
 * 覆盖：
 * - 默认状态
 * - batchCheckedCount 计算属性
 * - batchProgressPercent 计算属性
 * - toggleTarget 切换选中
 * - setAllTargets 全选/全不选
 * - startBatch 批量生成（进度事件订阅已收敛为内部实现，经 startBatch 触发观测）
 * - cancelBatch 中止批量
 * - resetRewriteOptions 重置重写选项
 * - submitArticleRewrite 提交文章重写
 * - 每日目标与字数进度（dailyGoal/dailyWords/localStorage 持久化）
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useWritingStore } from '@/renderer/stores/writing'
import { useAiModeStore } from '@/renderer/stores/aiMode'
import type { BatchProgressPayload } from '@shared/types/writing'
import { C } from '@shared/app-config'

// 互斥提示文案（与被测 store 同源 defaults/constants.json uiMessages 段；setup 已填充出厂常量）
const AI_MUTEX_BUSY_MESSAGE = C().uiMessages.aiMutexBusy

/** 捕获 onBatchProgress 回调以便在测试中手动触发 */
let progressCallback: ((data: BatchProgressPayload) => void) | null = null

/** 类型化的 mock 函数引用 */
let mockBatchGenerate: Mock
let mockOnBatchProgress: Mock
let mockArticleRewrite: Mock
let mockAgentAbort: Mock

function setupInkmindMock() {
  progressCallback = null

  mockBatchGenerate = vi.fn()
  mockOnBatchProgress = vi.fn((cb: (data: BatchProgressPayload) => void) => {
    progressCallback = cb
    // 返回真实退订函数：store 的「订阅仅一次」守卫以 batchUnsub 真值判定
    return () => {}
  })
  mockArticleRewrite = vi.fn()
  mockAgentAbort = vi.fn()

  const mockWindow = {
    inkmind: {
      writing: {
        batchGenerate: mockBatchGenerate,
        onBatchProgress: mockOnBatchProgress,
        articleRewrite: mockArticleRewrite,
      },
      agent: {
        abort: mockAgentAbort,
      },
    },
  }

  vi.stubGlobal('window', mockWindow)
}

/** 可控 localStorage：store 通过全局 localStorage 读写每日目标 */
let storageData: Map<string, string>

function setupLocalStorageMock() {
  storageData = new Map()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storageData.get(key) ?? null,
    setItem: (key: string, value: string) => { storageData.set(key, value) },
    removeItem: (key: string) => { storageData.delete(key) },
    clear: () => { storageData.clear() },
  })
}

function makeProgress(overrides: Partial<BatchProgressPayload> = {}): BatchProgressPayload {
  return {
    taskId: 'task-1',
    totalFiles: 5,
    completedFiles: 2,
    results: [],
    ...overrides,
  }
}

describe('writing store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    setupLocalStorageMock()
    setupInkmindMock()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  // ── 1. 默认状态 ────────────────────────────────────
  it('has correct default state', () => {
    const store = useWritingStore()

    expect(store.batchTargets).toEqual([])
    expect(store.batchProgress).toBeNull()
    expect(store.isBatchRunning).toBe(false)
    expect(store.batchError).toBeNull()
    expect(store.batchTaskId).toBeNull()
    expect(store.batchCheckedCount).toBe(0)
    expect(store.batchProgressPercent).toBe(0)
    expect(store.rewriteDialogOpen).toBe(false)
    expect(store.rewriteOptions).toEqual({
      style: 'preserve',
      perspective: 'preserve',
      tense: 'preserve',
      lengthControl: 'preserve',
    })
  })

  // ── 2. batchCheckedCount ───────────────────────────
  it('batchCheckedCount counts checked items', () => {
    const store = useWritingStore()
    store.batchTargets = [
      { path: 'a.txt', checked: true },
      { path: 'b.txt', checked: false },
      { path: 'c.txt', checked: true },
    ]

    expect(store.batchCheckedCount).toBe(2)
  })

  it('batchCheckedCount returns 0 when no items are checked', () => {
    const store = useWritingStore()
    store.batchTargets = [
      { path: 'a.txt', checked: false },
      { path: 'b.txt', checked: false },
    ]

    expect(store.batchCheckedCount).toBe(0)
  })

  // ── 3. batchProgressPercent ────────────────────────
  it('batchProgressPercent returns 0 when no progress', () => {
    const store = useWritingStore()

    expect(store.batchProgressPercent).toBe(0)
  })

  it('batchProgressPercent calculates correctly', () => {
    const store = useWritingStore()
    store.batchProgress = { taskId: 't1', totalFiles: 10, completedFiles: 3, results: [] }

    expect(store.batchProgressPercent).toBe(30)
  })

  it('batchProgressPercent returns 0 when totalFiles is 0', () => {
    const store = useWritingStore()
    store.batchProgress = { taskId: 't1', totalFiles: 0, completedFiles: 3, results: [] }

    expect(store.batchProgressPercent).toBe(0)
  })

  it('batchProgressPercent rounds to nearest integer', () => {
    const store = useWritingStore()
    store.batchProgress = { taskId: 't1', totalFiles: 3, completedFiles: 1, results: [] }

    // 1/3 * 100 = 33.33... → Math.round → 33
    expect(store.batchProgressPercent).toBe(33)
  })

  // ── 4. toggleTarget ────────────────────────────────
  it('toggleTarget sets checked on existing item', () => {
    const store = useWritingStore()
    store.batchTargets = [
      { path: 'a.txt', checked: false },
      { path: 'b.txt', checked: false },
    ]

    store.toggleTarget('a.txt', true)
    expect(store.batchTargets[0].checked).toBe(true)
    expect(store.batchTargets[1].checked).toBe(false)
  })

  it('toggleTarget unsets checked on existing item', () => {
    const store = useWritingStore()
    store.batchTargets = [
      { path: 'a.txt', checked: true },
    ]

    store.toggleTarget('a.txt', false)
    expect(store.batchTargets[0].checked).toBe(false)
  })

  it('toggleTarget is no-op on non-existent path', () => {
    const store = useWritingStore()
    store.batchTargets = [
      { path: 'a.txt', checked: false },
    ]

    // 不存在的路径：不抛错且既有选中状态保持不变
    expect(() => store.toggleTarget('nonexistent.txt', true)).not.toThrow()
    expect(store.batchTargets[0].checked).toBe(false)
  })

  // ── 5. setAllTargets ───────────────────────────────
  it('setAllTargets sets all checked true', () => {
    const store = useWritingStore()
    store.batchTargets = [
      { path: 'a.txt', checked: false },
      { path: 'b.txt', checked: true },
      { path: 'c.txt', checked: false },
    ]

    store.setAllTargets(true)
    expect(store.batchTargets.every(t => t.checked)).toBe(true)
  })

  it('setAllTargets sets all checked false', () => {
    const store = useWritingStore()
    store.batchTargets = [
      { path: 'a.txt', checked: true },
      { path: 'b.txt', checked: true },
    ]

    store.setAllTargets(false)
    expect(store.batchTargets.every(t => !t.checked)).toBe(true)
  })

  it('setAllTargets is no-op on empty array', () => {
    const store = useWritingStore()
    expect(() => store.setAllTargets(true)).not.toThrow()
    expect(store.batchTargets).toEqual([])
  })

  // ── 6. startBatch ──────────────────────────────────
  // 「空 targets 报错」用例已删除：空 targets 是不可达状态（开始按钮 :disabled=batchCheckedCount===0），测它即测不可能状态
  it('正文目标直接受理（故事门禁已随图谱移除，草稿模式同样退役）', async () => {
    const store = useWritingStore()
    store.batchTargets = [{ path: `${C().dirNames.mainText}/ch1.md`, checked: true }]
    mockBatchGenerate.mockResolvedValue({ taskId: 'task-1', accepted: true })
    expect(await store.startBatch('novel-writer', 'go')).toBe('accepted')
    expect(mockBatchGenerate).toHaveBeenCalled()
  })

  it('startBatch succeeds with checked targets', async () => {
    const store = useWritingStore()
    store.batchTargets = [
      { path: 'a.txt', checked: true, description: 'desc' },
      { path: 'b.txt', checked: false },
      { path: 'c.txt', checked: true },
    ]
    mockBatchGenerate.mockResolvedValue({
      taskId: 'task-123',
      accepted: true,
    })

    await store.startBatch('novel-writer', 'generate content')

    expect(store.batchError).toBeNull()
    expect(store.isBatchRunning).toBe(true)
    expect(store.batchTaskId).toBe('task-123')
    expect(store.batchProgress).toBeNull()

  })

  it('startBatch 请求只带 agentId/instruction/targets（draftMode/autoConfirm 已随审阅车道退役）', async () => {
    const store = useWritingStore()
    store.batchTargets = [{ path: 'a.txt', checked: true, description: 'desc' }]
    mockBatchGenerate.mockResolvedValue({
      taskId: 'task-456',
      accepted: true,
    })

    await store.startBatch('novel-writer', 'go')

    expect(mockBatchGenerate).toHaveBeenCalledWith({
      agentId: 'novel-writer',
      instruction: 'go',
      targets: [{ path: 'a.txt', description: 'desc' }],
    })
    const payload = mockBatchGenerate.mock.calls[0][0] as Record<string, unknown>
    expect(payload).not.toHaveProperty('autoConfirm')
    expect(payload).not.toHaveProperty('draftMode')
    expect(store.batchTaskId).toBe('task-456')
  })

  it('startBatch handles IPC error', async () => {
    const store = useWritingStore()
    store.batchTargets = [{ path: 'a.txt', checked: true }]
    mockBatchGenerate.mockRejectedValue(new Error('network failure'))

    await store.startBatch('novel-writer', 'go')

    expect(store.batchError).toBe('network failure')
    expect(store.isBatchRunning).toBe(false)
  })

  it('startBatch handles non-Error IPC rejection', async () => {
    const store = useWritingStore()
    store.batchTargets = [{ path: 'a.txt', checked: true }]
    mockBatchGenerate.mockRejectedValue('string error')

    await store.startBatch('novel-writer', 'go')

    // describeThrown 单一来源：非 Error 抛出物取 String(e)
    expect(store.batchError).toBe('string error')
    expect(store.isBatchRunning).toBe(false)
  })

  // ── 7. 批量进度事件订阅（内部实现，经 startBatch 触发） ────────────────

  /** 经 startBatch 完成订阅并写入 batchTaskId：subscribeBatchEvents 已收敛为 store 内部函数 */
  async function subscribeViaStartBatch(taskId = 'task-1') {
    const store = useWritingStore()
    store.batchTargets = [{ path: 'a.txt', checked: true }]
    mockBatchGenerate.mockResolvedValue({ taskId, accepted: true })
    await store.startBatch('novel-writer', 'go')
    return store
  }

  it('startBatch 订阅进度事件并更新 batchProgress', async () => {
    const store = await subscribeViaStartBatch()

    expect(mockOnBatchProgress).toHaveBeenCalledTimes(1)

    const payload = makeProgress({ completedFiles: 2, totalFiles: 5 })
    progressCallback!(payload)

    expect(store.batchProgress).toEqual(payload)
  })

  it('非终态满进度帧仅更新进度不复位；settled 帧才检测完成并复位批量状态', async () => {
    const store = await subscribeViaStartBatch()

    // 满进度的非终态帧：互斥槽不复位（终态只信 settled 帧，防窗口期双跑）
    const full = makeProgress({ completedFiles: 5, totalFiles: 5 })
    progressCallback!(full)
    expect(store.batchProgress).toEqual(full)
    expect(store.isBatchRunning).toBe(true)
    expect(store.batchTaskId).toBe('task-1')

    progressCallback!(makeProgress({ settled: true, completedFiles: 5, totalFiles: 5 }))

    expect(store.isBatchRunning).toBe(false)
    expect(store.batchTaskId).toBeNull()
  })

  it('settled 终态在全部文件完成前提前收尾', async () => {
    const store = await subscribeViaStartBatch()

    // settled 为终态信号：completedFiles < totalFiles 也应收尾
    progressCallback!(makeProgress({ settled: true, completedFiles: 2, totalFiles: 5 }))

    expect(store.isBatchRunning).toBe(false)
    expect(store.batchTaskId).toBeNull()
    expect(store.batchError).toBeNull()
  })

  it('settled 且 results 含 error 时写入 batchError', async () => {
    const store = await subscribeViaStartBatch()

    progressCallback!(makeProgress({
      settled: true,
      completedFiles: 2,
      totalFiles: 5,
      results: [
        { path: 'a.txt', status: 'done' },
        { path: 'b.txt', status: 'error' },
      ],
    }))

    expect(store.isBatchRunning).toBe(false)
    expect(store.batchError).toBe(C().uiMessages.batchGenerateFailed
      .replace('{failed}', '1')
      .replace('{completed}', '2')
      .replace('{total}', '5'))
  })

  it('进度事件按 taskId 过滤', async () => {
    const store = await subscribeViaStartBatch()

    const firstPayload = makeProgress({ taskId: 'task-1', completedFiles: 1, totalFiles: 5 })
    progressCallback!(firstPayload)
    expect(store.batchProgress).toEqual(firstPayload)

    // 不同 taskId 的事件应被忽略
    const otherPayload = makeProgress({ taskId: 'task-2', completedFiles: 3, totalFiles: 5 })
    progressCallback!(otherPayload)
    expect(store.batchProgress).toEqual(firstPayload) // 未变化
  })

  it('batchGenerate 返回前的早到事件在批量运行期间透传', async () => {
    const store = useWritingStore()
    store.batchTargets = [{ path: 'a.txt', checked: true }]
    const gate = Promise.withResolvers<{ taskId: string; accepted: boolean }>()
    mockBatchGenerate.mockImplementation(() => gate.promise)

    const pending = store.startBatch('novel-writer', 'go')
    // 订阅在 batchGenerate 前同步完成；此刻 batchTaskId 尚未写入、isBatchRunning=true → 早到帧按任务 ID 暂存并透传进度
    const payload = makeProgress({ taskId: 'first-task', completedFiles: 1, totalFiles: 5 })
    progressCallback!(payload)
    expect(store.batchProgress).toEqual(payload)

    gate.resolve({ taskId: 'first-task', accepted: true })
    // 早到帧的任务 ID 与受理响应一致 → 归入本世代并保留进度，返回 accepted
    expect(await pending).toBe('accepted')
    expect(store.batchProgress).toEqual(payload)
    expect(store.isBatchTask('first-task')).toBe(true)
  })

  it('批量未运行时空 batchTaskId 的迟到事件被忽略', async () => {
    const store = await subscribeViaStartBatch()
    mockAgentAbort.mockResolvedValue({ aborted: true })
    await store.cancelBatch()
    expect(store.isBatchRunning).toBe(false)
    expect(store.batchTaskId).toBeNull()

    // cancel 后主进程补发的 settled 帧：透传窗口仅限批量运行期间，不得再写入进度/触发通知
    progressCallback!(makeProgress({ taskId: 'task-1', settled: true, completedFiles: 5, totalFiles: 5 }))

    expect(store.batchProgress).toBeNull()
    expect(store.batchError).toBeNull()
  })

  it('startBatch 重复调用不重复订阅', async () => {
    const store = await subscribeViaStartBatch()
    await store.startBatch('novel-writer', 'go')

    expect(mockOnBatchProgress).toHaveBeenCalledTimes(1)
  })

  // ── 8. cancelBatch ─────────────────────────────────
  it('cancelBatch calls abort with taskId', async () => {
    const store = useWritingStore()
    store.batchTaskId = 'task-1'
    store.isBatchRunning = true
    mockAgentAbort.mockResolvedValue({
      aborted: true,
      taskIds: ['task-1'],
    })

    await store.cancelBatch()

    expect(mockAgentAbort).toHaveBeenCalledWith({ taskId: 'task-1' })
    expect(store.isBatchRunning).toBe(false)
    expect(store.batchTaskId).toBeNull()
  })

  it('响应式槽位在位但世代记录缺失（防御性恢复）：cancelBatch 复位本地态并释放 batch 槽位', async () => {
    const store = useWritingStore()
    const aiMode = useAiModeStore()
    // 无 currentBatch 世代记录、batchTaskId 为空的残留快照：按响应式槽位兜底复位
    store.batchTaskId = null
    store.isBatchRunning = true
    store.batchProgress = makeProgress()
    aiMode.activate('batch')

    await store.cancelBatch()

    // 无 taskId 可中止：不发 IPC，本地态立即复位（界面不再卡「生成中」）
    expect(mockAgentAbort).not.toHaveBeenCalled()
    expect(store.isBatchRunning).toBe(false)
    expect(store.batchProgress).toBeNull()
    expect(aiMode.activeMode).toBeNull()
    expect(aiMode.taskId).toBeNull()
  })

  it('startBatch IPC 在途时 cancelBatch，响应返回后定向 abort 且不登记任务', async () => {
    const store = useWritingStore()
    const aiMode = useAiModeStore()
    store.batchTargets = [{ path: 'a.txt', checked: true }]
    // IPC 悬挂：受理窗口期内先 cancelBatch，再让响应返回（cancelRequested 分支）
    let resolveBatch: (v: { taskId: string }) => void = () => {}
    mockBatchGenerate.mockReturnValue(new Promise<{ taskId: string }>(r => { resolveBatch = r }))
    mockAgentAbort.mockResolvedValue({ aborted: true })

    const pending = store.startBatch('agent-1' as never, '指令')
    await vi.waitFor(() => expect(store.isBatchRunning).toBe(true))
    // 受理窗口期无 taskId 可中止：不发 IPC，并保持阻断（任务仍可能在主进程排队）
    await store.cancelBatch()
    expect(store.isBatchRunning).toBe(true)
    expect(aiMode.activeMode).toBe('batch')
    expect(mockAgentAbort).not.toHaveBeenCalled()

    resolveBatch({ taskId: 'late-task' })

    // 迟到受理被定向中止：中止即用户意图，按 rejected 静默收场（不弹红字）
    await expect(pending).resolves.toBe('rejected')
    expect(mockAgentAbort).toHaveBeenCalledWith({ taskId: 'late-task' })
    expect(store.batchTaskId).toBeNull()
    expect(store.batchError).toBeNull()
    expect(store.isBatchRunning).toBe(false)
    expect(aiMode.activeMode).toBeNull()
  })

  it('startBatch IPC 在途时 cancelBatch 但中止未确认：保持阻断并给出可见原因', async () => {
    const store = useWritingStore()
    const aiMode = useAiModeStore()
    store.batchTargets = [{ path: 'a.txt', checked: true }]
    let resolveBatch: (v: { taskId: string }) => void = () => {}
    mockBatchGenerate.mockReturnValue(new Promise<{ taskId: string }>(r => { resolveBatch = r }))
    // abort 返回 aborted=false：任务可能仍在后台跑，不得当作已停
    mockAgentAbort.mockResolvedValue({ aborted: false })

    const pending = store.startBatch('novel-writer', '指令')
    await vi.waitFor(() => expect(store.isBatchRunning).toBe(true))
    await store.cancelBatch()
    resolveBatch({ taskId: 'late-task' })

    await expect(pending).resolves.toBe('rejected')
    expect(store.batchError).toBe(C().uiMessages.batchAbortUnconfirmed)
    expect(store.isBatchRunning).toBe(true)
    expect(aiMode.activeMode).toBe('batch')
    // 阻断态下的重入不得覆盖中止原因
    mockBatchGenerate.mockResolvedValue({ taskId: 'again', accepted: true })
    expect(await store.startBatch('novel-writer', '指令')).toBe('rejected')
    expect(store.batchError).toBe(C().uiMessages.batchAbortUnconfirmed)
  })

  it('cancelBatch 中止 IPC 失败：保持阻断并给出可见原因（不得静默当作已停）', async () => {
    const store = useWritingStore()
    store.batchTaskId = 'task-1'
    mockAgentAbort.mockRejectedValue(new Error('abort failed'))

    await store.cancelBatch()

    // 中止失败：任务可能仍在后台运行，批量态与互斥槽保持阻断
    expect(store.isBatchRunning).toBe(true)
    // 中止 IPC 失败不得静默：可见错误告知任务可能仍在后台运行（对话框 alert 呈现）
    expect(store.batchError).toBe(C().uiMessages.batchAbortFailed.replace('{reason}', 'abort failed'))
  })

  it('中止失败后重试成功：清掉上一次的阻断告警（不与「已终止」进度同屏）', async () => {
    const store = useWritingStore()
    store.batchTaskId = 'task-1'
    mockAgentAbort.mockResolvedValueOnce({ aborted: false })

    await store.cancelBatch()
    expect(store.batchError).toBe(C().uiMessages.batchAbortUnconfirmed)
    expect(store.isBatchRunning).toBe(true)

    // 用户再次点击停止且本次中止成功：错误文案随中止成功一并清除
    mockAgentAbort.mockResolvedValueOnce({ aborted: true })
    await store.cancelBatch()

    expect(store.batchError).toBeNull()
    expect(store.isBatchRunning).toBe(false)
  })

  // ── 8b. 批量互斥（aiMode 'batch' 槽位）──────────────
  it('startBatch 占用 aiMode batch 槽位，settled 终态释放', async () => {
    const store = await subscribeViaStartBatch()
    const aiMode = useAiModeStore()
    expect(aiMode.activeMode).toBe('batch')
    expect(aiMode.taskId).toBe('task-1')

    progressCallback!(makeProgress({ settled: true, completedFiles: 5, totalFiles: 5 }))

    expect(store.isBatchRunning).toBe(false)
    expect(aiMode.activeMode).toBeNull()
    expect(aiMode.taskId).toBeNull()
  })

  it('startBatch 在互斥被其他模式占用时拒绝并置 batchError', async () => {
    const store = useWritingStore()
    store.batchTargets = [{ path: 'a.txt', checked: true }]
    const aiMode = useAiModeStore()
    // 右侧对话占用全局槽位
    expect(aiMode.activate('chat')).toBe(true)

    await store.startBatch('novel-writer', 'go')

    expect(mockBatchGenerate).not.toHaveBeenCalled()
    expect(store.isBatchRunning).toBe(false)
    expect(store.batchError).toBe(AI_MUTEX_BUSY_MESSAGE)
  })

  it('startBatch IPC 失败时释放互斥槽位', async () => {
    const store = useWritingStore()
    store.batchTargets = [{ path: 'a.txt', checked: true }]
    mockBatchGenerate.mockRejectedValue(new Error('network failure'))
    const aiMode = useAiModeStore()

    await store.startBatch('novel-writer', 'go')

    expect(aiMode.activeMode).toBeNull()
    expect(aiMode.taskId).toBeNull()
  })

  it('cancelBatch 释放互斥槽位', async () => {
    const store = await subscribeViaStartBatch()
    const aiMode = useAiModeStore()
    expect(aiMode.activeMode).toBe('batch')
    mockAgentAbort.mockResolvedValue({ aborted: true })

    await store.cancelBatch()

    expect(aiMode.activeMode).toBeNull()
    expect(aiMode.taskId).toBeNull()
  })

  // ── 9. resetRewriteOptions ─────────────────────────
  it('resetRewriteOptions restores defaults', () => {
    const store = useWritingStore()

    store.rewriteOptions = {
      style: 'ornate',
      perspective: 'first-person',
      tense: 'past',
      lengthControl: 'shorten',
    }

    store.resetRewriteOptions()

    expect(store.rewriteOptions).toEqual({
      style: 'preserve',
      perspective: 'preserve',
      tense: 'preserve',
      lengthControl: 'preserve',
    })
  })

  it('resetRewriteOptions is idempotent', () => {
    const store = useWritingStore()

    store.resetRewriteOptions()
    store.resetRewriteOptions()

    expect(store.rewriteOptions).toEqual({
      style: 'preserve',
      perspective: 'preserve',
      tense: 'preserve',
      lengthControl: 'preserve',
    })
  })

  // ── 10. submitArticleRewrite ───────────────────────
  it('submitArticleRewrite calls IPC and closes dialog', async () => {
    const store = useWritingStore()
    store.rewriteDialogOpen = true
    store.rewriteOptions = {
      style: 'concise',
      perspective: 'third-person',
      tense: 'present',
      lengthControl: 'expand',
    }
    mockArticleRewrite.mockResolvedValue(undefined)

    await store.submitArticleRewrite('/path/to/file.md', 'novel-writer')

    // 契约：请求只含 agentId/sourcePath/options（附加 instruction 字段主进程从不消费，已删除）
    expect(mockArticleRewrite).toHaveBeenCalledWith({
      agentId: 'novel-writer',
      sourcePath: '/path/to/file.md',
      options: {
        style: 'concise',
        perspective: 'third-person',
        tense: 'present',
        lengthControl: 'expand',
      },
    })
    expect(store.rewriteDialogOpen).toBe(false)
  })

  it('submitArticleRewrite works with default options', async () => {
    const store = useWritingStore()
    store.rewriteDialogOpen = true
    store.rewriteOptions = {
      style: 'preserve',
      perspective: 'preserve',
      tense: 'preserve',
      lengthControl: 'preserve',
    }
    mockArticleRewrite.mockResolvedValue(undefined)

    await store.submitArticleRewrite('/path/file.md', 'novel-writer')

    expect(mockArticleRewrite).toHaveBeenCalledWith({
      agentId: 'novel-writer',
      sourcePath: '/path/file.md',
      options: {
        style: 'preserve',
        perspective: 'preserve',
        tense: 'preserve',
        lengthControl: 'preserve',
      },
    })
    expect(store.rewriteDialogOpen).toBe(false)
  })

  it('submitArticleRewrite passes a copy of options, not the ref', async () => {
    const store = useWritingStore()
    store.rewriteOptions = {
      style: 'ornate',
      perspective: 'first-person',
      tense: 'past',
      lengthControl: 'custom',
      customLengthPercent: 80,
    }
    mockArticleRewrite.mockResolvedValue(undefined)

    await store.submitArticleRewrite('/path/file.md', 'novel-writer')

    // 验证传递的是展开值而非引用 — 后续修改 options 不应影响已提交的请求
    const callArgs = mockArticleRewrite.mock.calls[0][0]
    expect(callArgs.options).toEqual({
      style: 'ornate',
      perspective: 'first-person',
      tense: 'past',
      lengthControl: 'custom',
      customLengthPercent: 80,
    })
    // 修改 store 中的 options
    store.rewriteOptions.style = 'modern'
    // 已提交的 options 不应变化
    expect(callArgs.options.style).toBe('ornate')
  })

  // ── 11. daily goal / progress ──────────────────────
  it('dailyProgress returns 0 when goal is 0', () => {
    const store = useWritingStore()
    store.dailyGoal = 0
    store.dailyWords = 500
    expect(store.dailyProgress).toBe(0)
  })

  it('dailyProgress returns 0 when goal is negative', () => {
    const store = useWritingStore()
    store.dailyGoal = -100
    store.dailyWords = 50
    expect(store.dailyProgress).toBe(0)
  })

  it('dailyProgress caps at 100', () => {
    const store = useWritingStore()
    store.dailyGoal = 1000
    store.dailyWords = 2000
    expect(store.dailyProgress).toBe(100)
  })

  it('dailyProgress calculates correctly', () => {
    const store = useWritingStore()
    store.dailyGoal = 2000
    store.dailyWords = 500
    expect(store.dailyProgress).toBe(25)
  })

  it('setDailyGoal clamps to minimum 1', () => {
    const store = useWritingStore()
    store.setDailyGoal(0)
    expect(store.dailyGoal).toBe(1)
    store.setDailyGoal(-5)
    expect(store.dailyGoal).toBe(1)
  })

  it('setDailyGoal accepts valid value', () => {
    const store = useWritingStore()
    store.setDailyGoal(3000)
    expect(store.dailyGoal).toBe(3000)
  })

  it('dailyGoal 无持久化值时默认 2000', () => {
    const store = useWritingStore()
    expect(store.dailyGoal).toBe(2000)
  })

  it('setDailyGoal 持久化到 localStorage', () => {
    const store = useWritingStore()
    store.setDailyGoal(3500)
    expect(storageData.get('inkmind-daily-goal')).toBe('3500')
  })

  it('loadDailyGoal 从 localStorage 读取持久化值', () => {
    storageData.set('inkmind-daily-goal', '4200')
    // 新 store 实例在构造时读取持久化目标
    setActivePinia(createPinia())
    const store = useWritingStore()
    expect(store.dailyGoal).toBe(4200)
  })

  it('loadDailyGoal 忽略非法持久化值并回退默认', () => {
    storageData.set('inkmind-daily-goal', 'abc')
    setActivePinia(createPinia())
    const store = useWritingStore()
    expect(store.dailyGoal).toBe(2000)
  })

  it('setDailyGoal closes goal setting dialog', () => {
    const store = useWritingStore()
    store.showGoalSetting = true
    store.setDailyGoal(2000)
    expect(store.showGoalSetting).toBe(false)
  })

  it('incrementDailyWords adds to count', () => {
    const store = useWritingStore()
    store.incrementDailyWords(100)
    expect(store.dailyWords).toBe(100)
    store.incrementDailyWords(50)
    expect(store.dailyWords).toBe(150)
  })

  it('loadDailyWords 持久化值携带过期日期时归零', () => {
    // store 契约：字数与日期一并持久化，跨天加载自动归零（writing.ts loadDailyWords）
    storageData.set('inkmind-daily-words', JSON.stringify({ date: '2000-01-01', words: 500 }))
    setActivePinia(createPinia())
    const store = useWritingStore()
    expect(store.dailyWords).toBe(0)
  })

})