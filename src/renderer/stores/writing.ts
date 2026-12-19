import { ref, computed } from 'vue'
import { notify } from '../composables/useNotifications'
import { defineStore } from 'pinia'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
import type {
  BatchProgressPayload,
  BatchFileTarget,
  ArticleRewriteOptions,
} from '@shared/types/writing'
import { useAiModeStore } from './aiMode'
import { describeThrown } from '../utils/errors'

/**
 * 批量生成受理结果三态（视图据此区分「未能启动」与「受理窗口内已完成」）：
 * - accepted：任务在途，视图进入等待
 * - settled：受理窗口内就收到终态（任务已跑完/失败），视图按进度收口，不弹红字报错
 * - rejected：被互斥/门禁/预检/受理前取消拒绝，batchError 带原因
 */
export type BatchStartOutcome = 'accepted' | 'settled' | 'rejected'

interface BatchTargetItem {
  path: string
  description?: string
  checked: boolean
}

// 批量诊断文案：真源 defaults/constants.json uiMessages.batchMissingTaskId（按调用期读取，
// 模块顶层读 C() 会让测试/非渲染环境 import 即抛）

function logWritingRace(action: string, generation: number, taskId: string | null, detail = ''): void {
  if (typeof window === 'undefined') return
  const suffix = detail ? `：${detail}` : ''
  try {
    void Promise.resolve(window.inkmind.log.write(
      'warn',
      `写作状态${action}（generation=${generation}, taskId=${taskId ?? 'pending'}）${suffix}`,
      'writing-store',
    )).catch(() => undefined)
  } catch {
    // 日志桥异常不得覆盖批量任务状态机结果
  }
}

export const useWritingStore = defineStore('writing', () => {
  // AI 全局互斥：批量生成经 'batch' 模式占用全局槽位，与右侧对话/浮窗/工作流互斥
  const aiMode = useAiModeStore()
  // ── 批量生成 ────────────────────────────────────
  const batchDialogOpen = ref(false)
  const batchTargets = ref<BatchTargetItem[]>([])
  const batchProgress = ref<BatchProgressPayload | null>(null)
  const isBatchRunning = ref(false)
  const batchError = ref<string | null>(null)
  const batchTaskId = ref<string | null>(null)

  type BatchPhase = 'accepting' | 'running' | 'stopping' | 'abort-failed'
  interface BatchTaskRecord {
    generation: number
    phase: BatchPhase
    taskId: string | null
    cancelRequested: boolean
    settled: boolean
  }

  let batchGeneration = 0
  let currentBatch: BatchTaskRecord | null = null
  /** 所有已见过的批量任务 ID：受理窗口的未知新帧与历史迟到帧据此分流。 */
  const knownBatchTaskIds = new Set<string>()
  const earlyBatchEvents = new Map<string, BatchProgressPayload>()
  /** 批量进度订阅与窗口同寿命（store 单例随窗口销毁），有意不退订：布尔守卫防重复订阅。 */
  let batchSubscribed = false

  function isBatchTask(taskId: string): boolean {
    return knownBatchTaskIds.has(taskId)
      || currentBatch?.taskId === taskId
      || earlyBatchEvents.has(taskId)
  }

  function clearBatchUi(record: BatchTaskRecord): void {
    if (currentBatch !== record) return
    isBatchRunning.value = false
    batchTaskId.value = null
    currentBatch = null
  }

  /** 只有仍持有当前世代的记录才能释放 batch 槽；旧任务收尾无法误清新任务。 */
  function releaseBatchMode(record: BatchTaskRecord): void {
    if (currentBatch !== record || aiMode.activeMode !== 'batch') return
    aiMode.clear('batch')
  }

  function settleBatch(record: BatchTaskRecord, data: BatchProgressPayload | null, notifyResult: boolean): void {
    if (currentBatch !== record || record.settled) return
    record.settled = true
    if (data) {
      batchProgress.value = data
      batchError.value = null
    }
    if (record.taskId) {
      knownBatchTaskIds.add(record.taskId)
      earlyBatchEvents.delete(record.taskId)
    }
    releaseBatchMode(record)
    clearBatchUi(record)
    if (!notifyResult || !data) return

    const failedCount = (data.results ?? []).filter(result => result.status === 'error').length
    if (failedCount > 0) {
      batchError.value = replacePlaceholder(
        replacePlaceholder(
          replacePlaceholder(C().uiMessages.batchGenerateFailed, '{failed}', String(failedCount)),
          '{completed}', String(data.completedFiles),
        ),
        '{total}', String(data.totalFiles),
      )
      void notify(C().app.name, batchError.value)
    } else {
      void notify(C().app.name, replacePlaceholder(
        replacePlaceholder(C().uiMessages.batchGenerateCompleted, '{completed}', String(data.completedFiles)),
        '{total}', String(data.totalFiles),
      ))
    }
    logWritingRace('收到终态', record.generation, record.taskId)
  }

  const batchCheckedCount = computed(() => batchTargets.value.filter(t => t.checked).length)
  const batchProgressPercent = computed(() => {
    if (!batchProgress.value || batchProgress.value.totalFiles === 0) return 0
    return Math.round((batchProgress.value.completedFiles / batchProgress.value.totalFiles) * 100)
  })

  function toggleTarget(path: string, checked: boolean) {
    const item = batchTargets.value.find(t => t.path === path)
    if (item) item.checked = checked
  }

  function setAllTargets(checked: boolean) {
    batchTargets.value.forEach(t => { t.checked = checked })
  }

  async function abortAcceptedTask(record: BatchTaskRecord, taskId: string): Promise<boolean> {
    if (currentBatch !== record) return false
    record.phase = 'stopping'
    try {
      const result = await window.inkmind.agent.abort({ taskId })
      if (currentBatch !== record) return false
      if (!result?.aborted) {
        record.phase = 'abort-failed'
        batchError.value = C().uiMessages.batchAbortUnconfirmed
        logWritingRace('中止未确认并保持阻断', record.generation, taskId)
        return false
      }
      record.cancelRequested = true
      knownBatchTaskIds.add(taskId)
      batchProgress.value = null
      // 上一次中止未确认留下的错误文案随本次中止成功一并清掉：
      // 否则对话框「已终止」进度与红色告警同屏，直到关闭重开弹窗才消失
      batchError.value = null
      settleBatch(record, null, false)
      return true
    } catch (error) {
      if (currentBatch !== record) return false
      record.phase = 'abort-failed'
      // 失败原因是异常文本自由可控：占位符替换单源 replacePlaceholder
      batchError.value = replacePlaceholder(C().uiMessages.batchAbortFailed, '{reason}', describeThrown(error))
      logWritingRace('中止失败并保持阻断', record.generation, taskId, describeThrown(error))
      return false
    }
  }

  /**
   * 启动批量生成；返回受理结果三态（见 BatchStartOutcome）。
   * 早到 settled（受理窗口内就收到终态）视为已完成，返回 settled 而非 rejected。
   */
  async function startBatch(agentId: string, instruction: string): Promise<BatchStartOutcome> {
    if (currentBatch) {
      if (currentBatch.phase !== 'abort-failed') batchError.value = C().uiMessages.batchRunningAbort
      return 'rejected'
    }
    const targets: BatchFileTarget[] = batchTargets.value
      .filter(t => t.checked)
      .map(t => ({ path: t.path, description: t.description }))

    if (!aiMode.activate('batch')) {
      batchError.value = C().uiMessages.aiMutexBusy
      return 'rejected'
    }

    batchError.value = null
    batchProgress.value = null
    batchTaskId.value = null
    const record: BatchTaskRecord = {
      generation: ++batchGeneration,
      phase: 'accepting',
      taskId: null,
      cancelRequested: false,
      settled: false,
    }
    currentBatch = record
    isBatchRunning.value = true

    try {
      subscribeBatchEvents()
      const response = await window.inkmind.writing.batchGenerate({
        agentId,
        instruction,
        targets,
      })

      const responseTaskId = response && 'taskId' in response && typeof response.taskId === 'string'
        ? response.taskId
        : null
      if (currentBatch !== record) {
        logWritingRace('丢弃旧世代受理响应', record.generation, responseTaskId)
        return 'rejected'
      }
      if (!responseTaskId) throw new Error(C().uiMessages.batchMissingTaskId)

      const taskId = responseTaskId
      record.taskId = taskId
      knownBatchTaskIds.add(taskId)
      for (const earlyId of [...earlyBatchEvents.keys()]) {
        if (earlyId === taskId) continue
        earlyBatchEvents.delete(earlyId)
        logWritingRace('丢弃无法归属的早到事件', record.generation, taskId, `eventTaskId=${earlyId}`)
      }
      batchTaskId.value = taskId
      aiMode.setTask(taskId, 'batch')
      const early = earlyBatchEvents.get(taskId)
      if (early) {
        earlyBatchEvents.delete(taskId)
        batchProgress.value = early
        if (early.settled) {
          // 受理窗口内已收到终态：任务确实跑完了，视图按进度收口，不弹「未能启动」红字
          settleBatch(record, early, true)
          return 'settled'
        }
      }
      if (record.cancelRequested) {
        // 受理窗口内用户停止：中止即用户意图，按 rejected 静默收场（视图不弹错误）
        await abortAcceptedTask(record, taskId)
        return 'rejected'
      }
      record.phase = 'running'
      logWritingRace('任务已绑定', record.generation, taskId)
      return 'accepted'
    } catch (error) {
      if (currentBatch !== record) {
        logWritingRace('丢弃旧世代受理异常', record.generation, record.taskId, describeThrown(error))
        return 'rejected'
      }
      batchError.value = describeThrown(error)
      settleBatch(record, null, false)
      return 'rejected'
    }
  }

  function subscribeBatchEvents() {
    if (batchSubscribed) return
    batchSubscribed = true
    window.inkmind.writing.onBatchProgress((data: BatchProgressPayload) => {
      const record = currentBatch
      if (!record) return
      if (record.taskId) {
        if (data.taskId !== record.taskId) {
          logWritingRace('丢弃非当前任务事件', record.generation, record.taskId, `eventTaskId=${data.taskId}`)
          return
        }
      } else {
        if ((record.phase !== 'accepting' && record.phase !== 'stopping') || knownBatchTaskIds.has(data.taskId)) {
          logWritingRace('丢弃受理窗口非当前事件', record.generation, null, `eventTaskId=${data.taskId}`)
          return
        }
        earlyBatchEvents.set(data.taskId, data)
      }

      batchProgress.value = data
      if (!data.settled) return
      if (!record.taskId) {
        // taskId 响应未到：先缓存早到终态，响应绑定后按同一世代/ID 完成，禁止按模式提前释放槽。
        logWritingRace('缓存早到终态', record.generation, data.taskId)
        return
      }
      settleBatch(record, data, true)
    })
  }

  async function cancelBatch() {
    let record = currentBatch
    if (!record && batchTaskId.value && !knownBatchTaskIds.has(batchTaskId.value)) {
      // 防御性恢复：响应式槽位存在但世代记录缺失（例如窗口恢复后的旧快照）。
      // 仅对未知任务 ID 重建记录，已归档任务不复活，避免迟到帧重新打开受理窗口。
      record = {
        generation: ++batchGeneration,
        phase: 'running',
        taskId: batchTaskId.value,
        cancelRequested: false,
        settled: false,
      }
      currentBatch = record
      isBatchRunning.value = true
    }
    if (!record) {
      if (isBatchRunning.value) {
        isBatchRunning.value = false
        batchProgress.value = null
        if (aiMode.activeMode === 'batch') aiMode.clear('batch')
      }
      return
    }
    if (!record.taskId) {
      record.cancelRequested = true
      record.phase = 'stopping'
      batchProgress.value = null
      logWritingRace('受理窗口取消并保持阻断', record.generation, null)
      return
    }
    if (record.phase === 'stopping') return
    await abortAcceptedTask(record, record.taskId)
  }

  // ── 写作目标与进度 ────────────────────────────────────
  const LS_DAILY_GOAL = C().storageKeys.dailyGoal
  const LS_DAILY_WORDS = C().storageKeys.dailyWords
  const dailyWords = ref(loadDailyWords())
  const dailyGoal = ref(loadDailyGoal())
  /** 当前 dailyWords 计数归属的本地日期键：跨零点检测基准（见 incrementDailyWords）。
   *  初始即今日——loadDailyWords 已按日期键过滤，载入的计数必属今日（过期归零） */
  let lastPersistDateKey = todayKey()
  let dailyRolloverTimer: ReturnType<typeof setTimeout> | null = null
  const showGoalSetting = ref(false)

  function rolloverDailyWordsIfNeeded(): boolean {
    const key = todayKey()
    if (key === lastPersistDateKey) return false
    lastPersistDateKey = key
    dailyWords.value = 0
    persistDailyWords()
    logWritingRace('每日字数跨日归零', 0, null, `date=${key}`)
    return true
  }

  /** 排程到下一个本地零点；系统休眠/后台计时器节流后由窗口 focus 再补一次日期快照。 */
  function scheduleDailyRollover(): void {
    if (dailyRolloverTimer !== null) clearTimeout(dailyRolloverTimer)
    const now = new Date()
    const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
    dailyRolloverTimer = setTimeout(() => {
      dailyRolloverTimer = null
      rolloverDailyWordsIfNeeded()
      scheduleDailyRollover()
    }, Math.max(0, nextMidnight.getTime() - now.getTime()))
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    scheduleDailyRollover()
    window.addEventListener('focus', rolloverDailyWordsIfNeeded)
    // 生产态 store 是应用生命周期单例（监听常驻、定时器自续）；仅开发态 HMR 重执行 setup
    // 会叠加监听与零点自续链——hot dispose 里对称拆绑，避免 dev 下反复热更后多组并存
    if (import.meta.hot) {
      import.meta.hot.dispose(() => {
        if (dailyRolloverTimer !== null) clearTimeout(dailyRolloverTimer)
        window.removeEventListener('focus', rolloverDailyWordsIfNeeded)
      })
    }
  }

  const dailyProgress = computed(() => {
    if (dailyGoal.value <= 0) return 0
    return Math.min(100, Math.round((dailyWords.value / dailyGoal.value) * 100))
  })

  function loadDailyGoal(): number {
    try {
      const stored = localStorage.getItem(LS_DAILY_GOAL)
      if (stored !== null) {
        const n = parseInt(stored, 10)
        if (n > 0) return n
      }
    } catch { /* localStorage 不可用 */ }
    return C().limits.dailyGoalDefaultWords
  }

  /** 本地日期键（避免 toISOString 的 UTC 偏移导致凌晨归零错位） */
  function todayKey(): string {
    const now = new Date()
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  }

  /** 恢复当日字数：与日期一并持久化，跨天加载自动归零 */
  function loadDailyWords(): number {
    try {
      const stored = localStorage.getItem(LS_DAILY_WORDS)
      if (stored !== null) {
        const parsed = JSON.parse(stored) as { date?: string; words?: number }
        if (parsed.date === todayKey() && typeof parsed.words === 'number' && Number.isFinite(parsed.words) && parsed.words > 0) return parsed.words
      }
    } catch { /* localStorage 不可用或数据损坏 */ }
    return 0
  }

  function persistDailyWords() {
    try {
      localStorage.setItem(LS_DAILY_WORDS, JSON.stringify({ date: todayKey(), words: dailyWords.value }))
    } catch { /* localStorage 不可用 */ }
  }

  function setDailyGoal(n: number) {
    // 上限钳制收进 store（真源 C().limits.dailyGoalMaxWords，与 EditorStatusBar 输入框 :max/校验同源）：
    // 校验此前只在单一调用方，其他调用点超限值会直落 localStorage
    dailyGoal.value = Math.min(C().limits.dailyGoalMaxWords, Math.max(1, n))
    try {
      localStorage.setItem(LS_DAILY_GOAL, String(dailyGoal.value))
    } catch { /* localStorage 不可用 */ }
    showGoalSetting.value = false
  }

  function incrementDailyWords(delta: number) {
    // 跨零点场景：应用持续运行跨过午夜后 todayKey() 翻页，dailyWords 仍是昨日累计值——
    // 不归零就累加会把昨日字数计入今日（归属漂移，且随 persistDailyWords 以今日键落盘固化）。
    // 检测到日期键变化时先归零再累加
    rolloverDailyWordsIfNeeded()
    dailyWords.value += delta
    persistDailyWords()
  }

  // ── 文章重写 ────────────────────────────────────
  /** 表单默认值工厂：每次返回全新对象（初始值与重置共用，新增选项只改一处） */
  function defaultRewriteOptions(): ArticleRewriteOptions {
    return {
      style: 'preserve',
      perspective: 'preserve',
      tense: 'preserve',
      lengthControl: 'preserve',
    }
  }
  const rewriteDialogOpen = ref(false)
  const rewriteOptions = ref<ArticleRewriteOptions>(defaultRewriteOptions())

  function resetRewriteOptions() {
    rewriteOptions.value = defaultRewriteOptions()
  }

  /** 提交文章重写：异常向调用方传播（唯一调用点 ArticleRewriteDialog 已 try/catch 并以 message.error 提示） */
  async function submitArticleRewrite(sourcePath: string, agentId: string) {
    const response = await window.inkmind.writing.articleRewrite({
      agentId,
      sourcePath,
      options: { ...rewriteOptions.value },
    })
    rewriteDialogOpen.value = false
    return response
  }

  return {
    // 批量生成
    batchDialogOpen,
    batchTargets,
    batchProgress,
    isBatchRunning,
    batchError,
    batchTaskId,
    isBatchTask,
    batchCheckedCount,
    batchProgressPercent,
    toggleTarget,
    setAllTargets,
    startBatch,
    cancelBatch,
    // 文章重写
    rewriteDialogOpen,
    rewriteOptions,
    resetRewriteOptions,
    submitArticleRewrite,
    // 每日目标
    dailyWords,
    dailyGoal,
    showGoalSetting,
    dailyProgress,
    setDailyGoal,
    incrementDailyWords,
  }
})
