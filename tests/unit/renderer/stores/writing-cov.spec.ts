/**
 * writing store 覆盖率补充（不改动既有 writing.spec.ts / writing-extra.spec.ts）：
 * - isBatchTask 当前任务 / 已归档任务（knownBatchTaskIds）/ 无关任务三态判定
 * - startBatch 三态返回（accepted / settled / rejected）：受理响应缺失 taskId（null 响应 / 空对象）
 *   按 rejected 复位并释放互斥
 * - 受理窗口（batchGeneration）取消出口：cancelBatch 无 taskId 时标记 cancelRequested 并保持阻断、
 *   startBatch 响应迟到后定向 abort（abort 已确认 → 静默收场；未确认/失败 → 保持阻断并给出可见原因）
 * - 受理窗口内早到 settled 帧按任务 ID 暂存、绑定后返回 settled
 * - 批量进度帧缺失 results 字段的 ?? [] 兜底（按无失败收尾）
 * - loadDailyWords 今日值恢复与各非法值兜底归零
 * - incrementDailyWords 跨零点先归零再累加并以新日期键持久化
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useWritingStore } from '@/renderer/stores/writing'
import { useAiModeStore } from '@/renderer/stores/aiMode'
import { notify } from '@/renderer/composables/useNotifications'
import type { BatchProgressPayload } from '@shared/types/writing'
import { C } from '@shared/app-config'

// notify 副作用 mock：批量终态通知按调用断言（node 环境无 Electron 通知桥）
vi.mock('@/renderer/composables/useNotifications', () => ({
  notify: vi.fn().mockResolvedValue(undefined),
}))

/** 捕获 onBatchProgress 回调以便在测试中手动触发 */
let progressCallback: ((data: BatchProgressPayload) => void) | null = null

let mockBatchGenerate: Mock
let mockOnBatchProgress: Mock
let mockAgentAbort: Mock

function setupInkmindMock() {
  progressCallback = null
  mockBatchGenerate = vi.fn()
  mockOnBatchProgress = vi.fn((cb: (data: BatchProgressPayload) => void) => {
    progressCallback = cb
  })
  // 默认中止已确认：覆盖 cancelBatch 正常收口路径，异常路径由用例单独覆写
  mockAgentAbort = vi.fn().mockResolvedValue({ aborted: true })
  vi.stubGlobal('window', {
    inkmind: {
      writing: {
        batchGenerate: mockBatchGenerate,
        onBatchProgress: mockOnBatchProgress,
      },
      agent: {
        abort: mockAgentAbort,
      },
      log: { write: vi.fn().mockResolvedValue(undefined) },
    },
  })
}

/** 可控 localStorage：每日目标/字数经全局 localStorage 持久化 */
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
    completedFiles: 0,
    results: [],
    ...overrides,
  }
}

/** 与被测源码同口径的本地日期键（仅日期推导，非业务常量） */
function todayKey(): string {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

describe('writing store — 覆盖率补充', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    setupLocalStorageMock()
    setupInkmindMock()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  /** 经 startBatch 完成订阅并登记 batchTaskId：subscribeBatchEvents 为 store 内部函数 */
  async function startBatchOk(taskId = 'task-1') {
    const store = useWritingStore()
    store.batchTargets = [{ path: 'a.txt', checked: true }]
    mockBatchGenerate.mockResolvedValue({ taskId, accepted: true })
    expect(await store.startBatch('novel-writer', '生成')).toBe('accepted')
    return store
  }

  describe('isBatchTask', () => {
    it('当前任务命中、settled 后归档任务命中、无关任务不命中', async () => {
      const store = useWritingStore()
      // 初始：无当前任务、已归档集合为空
      expect(store.isBatchTask('task-x')).toBe(false)

      const started = await startBatchOk('task-1')
      expect(started).toBe(store)
      // 当前任务 ID 命中
      expect(store.isBatchTask('task-1')).toBe(true)
      expect(store.isBatchTask('task-x')).toBe(false)

      // settled 终态：batchTaskId 复位 null，事件分流靠已归档任务集合（knownBatchTaskIds）继续命中
      progressCallback!(makeProgress({ settled: true, completedFiles: 5, totalFiles: 5 }))
      expect(store.batchTaskId).toBeNull()
      expect(store.isBatchTask('task-1')).toBe(true)
      expect(store.isBatchTask('task-x')).toBe(false)
    })
  })

  describe('startBatch 三态返回', () => {
    it('响应为 null（IPC 异常载荷）时按 rejected 复位并释放互斥', async () => {
      const store = useWritingStore()
      store.batchTargets = [{ path: 'a.txt', checked: true }]
      mockBatchGenerate.mockResolvedValue(null)

      expect(await store.startBatch('novel-writer', '生成')).toBe('rejected')

      expect(store.batchError).toBe(C().uiMessages.batchMissingTaskId)
      expect(store.isBatchRunning).toBe(false)
      expect(store.batchTaskId).toBeNull()
      // 受理失败释放互斥槽：其他 AI 入口不被锁死
      expect(useAiModeStore().activeMode).toBeNull()
    })

    it('响应缺 taskId 字段时同样按 rejected 复位并释放互斥', async () => {
      const store = useWritingStore()
      store.batchTargets = [{ path: 'a.txt', checked: true }]
      mockBatchGenerate.mockResolvedValue({})

      expect(await store.startBatch('novel-writer', '生成')).toBe('rejected')

      expect(store.batchError).toBe(C().uiMessages.batchMissingTaskId)
      expect(store.isBatchRunning).toBe(false)
      expect(useAiModeStore().activeMode).toBeNull()
    })

    it('受理窗口内收到同任务 settled 早到帧：按 settled 返回而非 rejected（任务已跑完）', async () => {
      const gate = Promise.withResolvers<{ taskId: string; accepted: true }>()
      mockBatchGenerate.mockReturnValue(gate.promise)
      const store = useWritingStore()
      store.batchTargets = [{ path: 'a.txt', checked: true }]

      const pending = store.startBatch('novel-writer', '生成')
      await vi.waitFor(() => expect(store.isBatchRunning).toBe(true))
      // 终态帧早于 invoke 响应：暂存待绑定，batchTaskId 仍为 null
      progressCallback!(makeProgress({ settled: true, completedFiles: 5, totalFiles: 5 }))
      expect(store.batchTaskId).toBeNull()
      expect(store.isBatchRunning).toBe(true)

      gate.resolve({ taskId: 'task-1', accepted: true })

      // 任务在受理窗口内已完成：视图按进度收口，不弹红字报错
      expect(await pending).toBe('settled')
      expect(store.isBatchRunning).toBe(false)
      expect(store.batchTaskId).toBeNull()
      expect(store.batchError).toBeNull()
      expect(useAiModeStore().activeMode).toBeNull()
      // 归档任务 ID：其迟到帧仍被识别为批量任务（不再被当未知事件丢弃）
      expect(store.isBatchTask('task-1')).toBe(true)
    })

    it('受理窗口内早到帧任务 ID 与受理响应不一致：丢弃无法归属的早到帧', async () => {
      const gate = Promise.withResolvers<{ taskId: string; accepted: true }>()
      mockBatchGenerate.mockReturnValue(gate.promise)
      const store = useWritingStore()
      store.batchTargets = [{ path: 'a.txt', checked: true }]

      const pending = store.startBatch('novel-writer', '生成')
      await vi.waitFor(() => expect(store.isBatchRunning).toBe(true))
      progressCallback!(makeProgress({ taskId: 'ghost-task', completedFiles: 3, totalFiles: 5 }))

      gate.resolve({ taskId: 'task-1', accepted: true })

      expect(await pending).toBe('accepted')
      // 幽灵任务的早到帧不登记为批量任务（其终态不得收尾本世代）
      expect(store.isBatchTask('ghost-task')).toBe(false)
      expect(store.batchTaskId).toBe('task-1')
      // 本任务帧到达后进度以本任务为准
      progressCallback!(makeProgress({ taskId: 'task-1', completedFiles: 1, totalFiles: 5 }))
      expect(store.batchProgress).toMatchObject({ taskId: 'task-1', completedFiles: 1 })
    })

    it('受理窗口内早到帧为幽灵任务的 settled：不得收尾本世代', async () => {
      const gate = Promise.withResolvers<{ taskId: string; accepted: true }>()
      mockBatchGenerate.mockReturnValue(gate.promise)
      const store = useWritingStore()
      store.batchTargets = [{ path: 'a.txt', checked: true }]

      const pending = store.startBatch('novel-writer', '生成')
      await vi.waitFor(() => expect(store.isBatchRunning).toBe(true))
      progressCallback!(makeProgress({ taskId: 'ghost-task', settled: true, completedFiles: 5, totalFiles: 5 }))

      gate.resolve({ taskId: 'task-1', accepted: true })

      expect(await pending).toBe('accepted')
      expect(store.isBatchRunning).toBe(true)
      expect(store.batchTaskId).toBe('task-1')
      expect(store.batchError).toBeNull()
    })

    it('已登记任务 ID 拒收同 ID 的早到帧（受理窗口只接受首个未知任务）', async () => {
      const gate = Promise.withResolvers<{ taskId: string; accepted: true }>()
      mockBatchGenerate.mockReturnValue(gate.promise)
      const store = useWritingStore()
      store.batchTargets = [{ path: 'a.txt', checked: true }]

      // 先跑一轮并结算，把 task-1 纳入已归档集合
      await startBatchOk('task-1')
      progressCallback!(makeProgress({ settled: true, completedFiles: 5, totalFiles: 5 }))
      expect(store.isBatchRunning).toBe(false)

      // 下一轮受理窗口内：已归档 ID 的帧不得再被当作本轮早到帧
      const nextGate = Promise.withResolvers<{ taskId: string; accepted: true }>()
      mockBatchGenerate.mockReturnValue(nextGate.promise)
      const pending = store.startBatch('novel-writer', '生成')
      await vi.waitFor(() => expect(store.isBatchRunning).toBe(true))
      progressCallback!(makeProgress({ taskId: 'task-1', completedFiles: 1, totalFiles: 5 }))
      expect(store.batchProgress).toBeNull()

      nextGate.resolve({ taskId: 'task-2', accepted: true })
      expect(await pending).toBe('accepted')
      expect(store.batchTaskId).toBe('task-2')
      expect(store.batchProgress).toBeNull()
    })
  })

  describe('受理窗口（cancelRequested）中止出口', () => {
    it('受理窗口期 cancelBatch：保持阻断不发 IPC，迟到响应被定向 abort 后按 rejected 收场', async () => {
      const gate = Promise.withResolvers<{ taskId: string; accepted: true }>()
      mockBatchGenerate.mockReturnValue(gate.promise)
      const store = useWritingStore()
      store.batchTargets = [{ path: 'a.txt', checked: true }]

      const pending = store.startBatch('novel-writer', '生成')
      await vi.waitFor(() => expect(store.isBatchRunning).toBe(true))
      expect(store.batchTaskId).toBeNull()

      // 受理窗口期取消：无 taskId 可 abort → 标记取消意图并保持阻断（任务可能仍在主进程排队）
      await store.cancelBatch()
      expect(store.isBatchRunning).toBe(true)
      expect(store.batchProgress).toBeNull()
      expect(useAiModeStore().activeMode).toBe('batch')
      expect(mockAgentAbort).not.toHaveBeenCalled()

      // 受理响应迟到返回：定向 abort 刚受理的任务，中止已确认 → 不登记 taskId/互斥，按 rejected 静默收场
      gate.resolve({ taskId: 'task-late', accepted: true })
      expect(await pending).toBe('rejected')
      expect(mockAgentAbort).toHaveBeenCalledWith({ taskId: 'task-late' })
      expect(store.batchTaskId).toBeNull()
      expect(store.batchError).toBeNull()
      expect(store.isBatchRunning).toBe(false)
      expect(useAiModeStore().activeMode).toBeNull()
    })

    it('定向 abort 自身失败时尽力而为：按 rejected 返回、保持阻断并给出可见原因', async () => {
      const gate = Promise.withResolvers<{ taskId: string; accepted: true }>()
      mockBatchGenerate.mockReturnValue(gate.promise)
      mockAgentAbort.mockRejectedValue(new Error('任务已结束'))
      const store = useWritingStore()
      store.batchTargets = [{ path: 'a.txt', checked: true }]

      const pending = store.startBatch('novel-writer', '生成')
      await vi.waitFor(() => expect(store.isBatchRunning).toBe(true))
      await store.cancelBatch()

      gate.resolve({ taskId: 'task-late', accepted: true })
      expect(await pending).toBe('rejected')
      expect(mockAgentAbort).toHaveBeenCalledWith({ taskId: 'task-late' })
      // 中止失败：不得当作已停，保持阻断并告知任务可能仍在后台运行
      expect(store.batchError).toBe(C().uiMessages.batchAbortFailed.replace('{reason}', '任务已结束'))
      expect(store.isBatchRunning).toBe(true)
      expect(useAiModeStore().activeMode).toBe('batch')
    })

    it('已受理任务重复 cancelBatch：stopping 阶段幂等，不重复发 abort', async () => {
      const store = await startBatchOk('task-1')

      const first = store.cancelBatch()
      await store.cancelBatch()
      await first

      expect(mockAgentAbort).toHaveBeenCalledTimes(1)
      expect(store.isBatchRunning).toBe(false)
    })

    it('非运行态且无 taskId 时 cancelBatch 为无操作（不发 abort、不动状态）', async () => {
      const store = useWritingStore()

      await store.cancelBatch()

      expect(mockAgentAbort).not.toHaveBeenCalled()
      expect(store.isBatchRunning).toBe(false)
      expect(store.batchProgress).toBeNull()
      expect(useAiModeStore().activeMode).toBeNull()
    })
  })

  describe('批量进度帧 results 兜底', () => {
    it('settled 帧缺失 results 字段时按无失败收尾（?? [] 兜底 + 完成通知）', async () => {
      const store = await startBatchOk('task-1')
      vi.mocked(notify).mockClear()

      // 主进程异常形态：results 缺失 → 兜底空数组 → failedCount=0 → 走完成分支
      const frame = { taskId: 'task-1', totalFiles: 5, completedFiles: 5, settled: true } as unknown as BatchProgressPayload
      progressCallback!(frame)

      expect(store.isBatchRunning).toBe(false)
      expect(store.batchTaskId).toBeNull()
      expect(store.batchError).toBeNull()
      expect(notify).toHaveBeenCalledWith(C().app.name, C().uiMessages.batchGenerateCompleted
        .replace('{completed}', '5')
        .replace('{total}', '5'))
      expect(useAiModeStore().activeMode).toBeNull()
    })
  })

  describe('loadDailyWords 今日值恢复与非法值兜底', () => {
    it('今日持久化值有效时恢复当日字数', () => {
      storageData.set(C().storageKeys.dailyWords, JSON.stringify({ date: todayKey(), words: 500 }))

      const store = useWritingStore()

      expect(store.dailyWords).toBe(500)
    })

    it('持久化日期过期（非今日）时归零', () => {
      storageData.set(C().storageKeys.dailyWords, JSON.stringify({ date: '2000-01-01', words: 500 }))

      const store = useWritingStore()

      expect(store.dailyWords).toBe(0)
    })

    it('words 非数字时归零', () => {
      storageData.set(C().storageKeys.dailyWords, JSON.stringify({ date: todayKey(), words: '500' }))

      const store = useWritingStore()

      expect(store.dailyWords).toBe(0)
    })

    it('words 非有限数（JSON 大指数解析为 Infinity）时归零', () => {
      // JSON.parse('1e999') === Infinity：typeof 仍是 number，靠 Number.isFinite 挡下
      storageData.set(C().storageKeys.dailyWords, `{"date":"${todayKey()}","words":1e999}`)

      const store = useWritingStore()

      expect(store.dailyWords).toBe(0)
    })

    it('words 为 0 或负数时归零', () => {
      storageData.set(C().storageKeys.dailyWords, JSON.stringify({ date: todayKey(), words: 0 }))
      expect(useWritingStore().dailyWords).toBe(0)

      storageData.set(C().storageKeys.dailyWords, JSON.stringify({ date: todayKey(), words: -5 }))
      setActivePinia(createPinia())
      expect(useWritingStore().dailyWords).toBe(0)
    })

    it('持久化值 JSON 损坏时静默归零（catch 兜底）', () => {
      storageData.set(C().storageKeys.dailyWords, '{损坏的JSON')

      const store = useWritingStore()

      expect(store.dailyWords).toBe(0)
    })
  })

  describe('incrementDailyWords 跨零点归零', () => {
    it('日期键翻页后先归零再累加，并以新日期键持久化', () => {
      // 跨零点无法用真实等待覆盖：仅 mock Date 原型取值方法平移本地日期（不涉定时器）
      vi.spyOn(Date.prototype, 'getFullYear').mockReturnValue(2026)
      vi.spyOn(Date.prototype, 'getMonth').mockReturnValue(2) // 三月
      const dateSpy = vi.spyOn(Date.prototype, 'getDate').mockReturnValue(1)

      const store = useWritingStore()
      store.incrementDailyWords(100)
      expect(store.dailyWords).toBe(100)
      expect(JSON.parse(storageData.get(C().storageKeys.dailyWords) ?? '')).toEqual({ date: '2026-03-01', words: 100 })

      // 跨过午夜：todayKey 翻页 → 昨日累计清零后再累加今日增量
      dateSpy.mockReturnValue(2)
      store.incrementDailyWords(50)

      expect(store.dailyWords).toBe(50)
      expect(JSON.parse(storageData.get(C().storageKeys.dailyWords) ?? '')).toEqual({ date: '2026-03-02', words: 50 })
    })
  })

  describe('跨零点排程与窗口 focus 补算', () => {
    /**
     * 给既有 window 桩补上事件监听能力：store 构造期据此排程零点定时器并登记 focus 补算。
     * 生产为 Electron 渲染进程（window.addEventListener 恒在），node 环境须显式提供。
     */
    function addWindowListeners(): Map<string, () => void> {
      const listeners = new Map<string, () => void>()
      const stub = (globalThis as Record<string, unknown>).window as Record<string, unknown>
      stub.addEventListener = vi.fn((type: string, cb: () => void) => { listeners.set(type, cb) })
      stub.removeEventListener = vi.fn()
      return listeners
    }

    it('零点定时器到期：昨日累计自动归零并按新日期键重新落盘', async () => {
      setupInkmindMock()
      // 固定到当日 23:59:59.500：距本地零点 500ms，fake timers 可精确推进
      vi.useFakeTimers()
      vi.setSystemTime(new Date(2026, 2, 1, 23, 59, 59, 500))
      addWindowListeners()
      vi.spyOn(Date.prototype, 'getFullYear').mockReturnValue(2026)
      vi.spyOn(Date.prototype, 'getMonth').mockReturnValue(2)
      const dateSpy = vi.spyOn(Date.prototype, 'getDate').mockReturnValue(1)

      const store = useWritingStore()
      store.incrementDailyWords(800)
      expect(store.dailyWords).toBe(800)
      expect(JSON.parse(storageData.get(C().storageKeys.dailyWords) ?? '')).toEqual({ date: '2026-03-01', words: 800 })

      // 跨过本地零点：定时器回调归零昨日累计并按新日期键落盘
      dateSpy.mockReturnValue(2)
      await vi.advanceTimersByTimeAsync(600)

      expect(store.dailyWords).toBe(0)
      expect(JSON.parse(storageData.get(C().storageKeys.dailyWords) ?? '')).toEqual({ date: '2026-03-02', words: 0 })
      vi.useRealTimers()
    })

    it('零点定时器续排：连续两日各自归零（定时器未成孤儿）', async () => {
      setupInkmindMock()
      vi.useFakeTimers()
      vi.setSystemTime(new Date(2026, 2, 1, 23, 59, 59, 500))
      addWindowListeners()
      vi.spyOn(Date.prototype, 'getFullYear').mockReturnValue(2026)
      vi.spyOn(Date.prototype, 'getMonth').mockReturnValue(2)
      const dateSpy = vi.spyOn(Date.prototype, 'getDate').mockReturnValue(1)

      const store = useWritingStore()
      store.incrementDailyWords(100)

      // 第一日零点：归零后立即续排下一日
      dateSpy.mockReturnValue(2)
      await vi.advanceTimersByTimeAsync(600)
      expect(store.dailyWords).toBe(0)

      // 第二日再归零一次：证明续排生效（只排一次的话第二次不会触发）
      store.incrementDailyWords(60)
      dateSpy.mockReturnValue(3)
      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000 + 1000)
      expect(store.dailyWords).toBe(0)
      expect(JSON.parse(storageData.get(C().storageKeys.dailyWords) ?? '')).toEqual({ date: '2026-03-03', words: 0 })
      vi.useRealTimers()
    })

    it('窗口 focus：系统休眠/后台节流错过零点后，focus 事件补算日期快照', () => {
      setupInkmindMock()
      const listeners = addWindowListeners()
      vi.spyOn(Date.prototype, 'getFullYear').mockReturnValue(2026)
      vi.spyOn(Date.prototype, 'getMonth').mockReturnValue(2)
      const dateSpy = vi.spyOn(Date.prototype, 'getDate').mockReturnValue(1)

      const store = useWritingStore()
      store.incrementDailyWords(300)
      // 休眠跨日：零点定时器被后台节流，未按时触发
      dateSpy.mockReturnValue(2)
      // 窗口回到前台：focus 补算
      listeners.get('focus')?.()

      expect(store.dailyWords).toBe(0)
      expect(JSON.parse(storageData.get(C().storageKeys.dailyWords) ?? '')).toEqual({ date: '2026-03-02', words: 0 })
    })
  })

  describe('日志桥降级', () => {
    it('日志桥自身拒绝：竞态留痕降级为静默，不产生未处理 rejection', async () => {
      const logWrite = vi.fn().mockRejectedValue(new Error('日志落盘失败'))
      setupInkmindMock()
      const stub = (globalThis as Record<string, unknown>).window as { inkmind: Record<string, unknown> }
      // 只替换日志桥：批量 IPC 通道保持既有桩
      stub.inkmind.log = { write: logWrite }
      const store = useWritingStore()
      store.batchTargets = [{ path: 'a.txt', checked: true }]
      mockBatchGenerate.mockResolvedValue({ taskId: 'task-1', accepted: true })

      await expect(store.startBatch('novel-writer', '生成')).resolves.toBe('accepted')

      // 任务绑定留痕已发生（控制台不落盘时也能凭日志文件定位）
      expect(logWrite).toHaveBeenCalledWith('warn', expect.stringContaining('任务已绑定'), 'writing-store')
      expect(store.batchTaskId).toBe('task-1')
      await Promise.resolve()
    })
  })

  describe('中止在途期间任务已自行收尾', () => {
    /** 受理成功 → 取消走定向 abort；abort 在途期间终态帧抵达把记录收尾掉 */
    it('abort 等待期间任务已收尾：中止按未生效静默返回，不复活已释放的槽位', async () => {
      const store = useWritingStore()
      store.batchTargets = [{ path: 'a.txt', checked: true }]
      mockBatchGenerate.mockResolvedValue({ taskId: 'task-1', accepted: true })
      await expect(store.startBatch('novel-writer', '生成')).resolves.toBe('accepted')

      // 中止响应被卡住：模拟主进程迟迟不确认
      const abortGate = Promise.withResolvers<{ aborted: boolean }>()
      mockAgentAbort.mockReturnValue(abortGate.promise)
      const cancelling = store.cancelBatch()
      await vi.waitFor(() => expect(mockAgentAbort).toHaveBeenCalledWith({ taskId: 'task-1' }))

      // 等待期间任务自行跑完：终态帧把记录收尾、槽位释放
      progressCallback?.(makeProgress({ taskId: 'task-1', settled: true, completedFiles: 1, totalFiles: 1 }))
      expect(store.isBatchRunning).toBe(false)
      expect(useAiModeStore().activeMode).toBeNull()

      // 中止响应此刻才到：记录已不是当前世代 → 静默返回，不复活任何状态
      abortGate.resolve({ aborted: true })
      await cancelling
      expect(store.isBatchRunning).toBe(false)
      expect(store.batchTaskId).toBeNull()
      expect(store.batchError).toBeNull()
      expect(useAiModeStore().activeMode).toBeNull()
    })

    it('abort 抛错且期间任务已收尾：按未生效静默返回，不覆写已收尾的进度', async () => {
      const store = useWritingStore()
      store.batchTargets = [{ path: 'a.txt', checked: true }]
      mockBatchGenerate.mockResolvedValue({ taskId: 'task-2', accepted: true })
      await expect(store.startBatch('novel-writer', '生成')).resolves.toBe('accepted')

      const abortGate = Promise.withResolvers<{ aborted: boolean }>()
      mockAgentAbort.mockReturnValue(abortGate.promise)
      const cancelling = store.cancelBatch()
      await vi.waitFor(() => expect(mockAgentAbort).toHaveBeenCalledWith({ taskId: 'task-2' }))

      progressCallback?.(makeProgress({ taskId: 'task-2', settled: true, completedFiles: 1, totalFiles: 1 }))
      const settledProgress = store.batchProgress
      expect(store.isBatchRunning).toBe(false)

      // 中止异常：记录已非当前世代 → 静默返回，错误槽不被中止失败污染
      abortGate.reject(new Error('任务已结束'))
      await cancelling
      expect(store.isBatchRunning).toBe(false)
      expect(store.batchError).toBeNull()
      // 终态帧的进度不被中止路径清空
      expect(store.batchProgress).toBe(settledProgress)
    })
  })

  describe('批量受理异常的世代收口', () => {
    it('受理 IPC 抛错：错误槽写入中文原因、槽位与互斥释放', async () => {
      const store = useWritingStore()
      store.batchTargets = [{ path: 'a.txt', checked: true }]
      mockBatchGenerate.mockRejectedValueOnce(new Error('批量通道断开'))

      expect(await store.startBatch('novel-writer', '旧任务')).toBe('rejected')

      expect(store.batchError).toBe('批量通道断开')
      expect(store.isBatchRunning).toBe(false)
      expect(store.batchTaskId).toBeNull()
      expect(useAiModeStore().activeMode).toBeNull()
    })

    it('受理 IPC 抛非 Error 值：经归一后写入错误槽（不吞原始细节）', async () => {
      const store = useWritingStore()
      store.batchTargets = [{ path: 'a.txt', checked: true }]
      mockBatchGenerate.mockRejectedValueOnce('裸字符串抛值')

      expect(await store.startBatch('novel-writer', '任务')).toBe('rejected')

      expect(store.batchError).toBe('裸字符串抛值')
      expect(store.isBatchRunning).toBe(false)
    })
  })
})
