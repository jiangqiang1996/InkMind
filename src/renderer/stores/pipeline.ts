// 流水线 Store（渲染进程）
//
// 状态模型与主进程引擎同构：运行记录持有单元终态表（Record<unitKey, PipelineUnitResult>），
// 面板三个视图（编排区块 / 运行时间线 / 单元详情）都从这一张表派生，不再各自维护镜像。
//
// 并发守卫三条：
//   1. AI 全局互斥：流水线经 'pipeline' 模式占槽（主进程引擎有独立认领，渲染端占槽是用户可见防线）；
//   2. 加载世代号：迟到的 IPC 响应不得覆盖更新的数据（列表 / 模板 / 运行历史各自计数）；
//   3. 终态守卫：终态运行不再接受任何单元事件，避免已定格面板被残留增量改写。

import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import {
  RUN_SCHEMA_VERSION,
  type PipelineAuthoringStatePayload,
  type PipelineBlock,
  type PipelineAuthoringConfig,
  type PipelineCompletePayload,
  type PipelineDefinition,
  type PipelineProgressPayload,
  type PipelineRun,
  type PipelineTemplate,
  type PipelineUnitDonePayload,
  type PipelineUnitErrorPayload,
  type PipelineUnitResult,
  type PipelineUnitStartPayload,
} from '@shared/types/pipeline'
import { applyPipelineProgress, finalizePipelineConversation } from '@shared/pipeline-conversation'
import { C } from '@shared/app-config'
import { notify } from '../composables/useNotifications'
import { describeThrown } from '../utils/errors'
import { clonePlain } from '../utils/plain-clone'
import { isActiveRunStatus, isPausedRunStatus, isTerminalRunStatus } from '../utils/pipeline-meta'
import { useAiModeStore } from './aiMode'

/** 拒绝/通知文案：真源 defaults/constants.json uiMessages.pipeline*（与主进程拒绝 reason 同源读取） */

function logRace(action: string, runId: string, detail = ''): void {
  if (typeof window === 'undefined') return
  const suffix = detail ? `：${detail}` : ''
  try {
    void Promise.resolve(window.inkmind.log.write('warn', `流水线${action}（runId=${runId}）${suffix}`, 'pipeline')).catch(() => undefined)
  } catch {
    // 日志桥异常不得阻断状态机收口
  }
}

export const usePipelineStore = defineStore('pipeline', () => {
  const pipelines = ref<PipelineDefinition[]>([])
  const templates = ref<PipelineTemplate[]>([])
  /** 出厂有、工作空间还没有的模板（升级新增的出厂模板；模板管理面板据此提示补齐） */
  const factoryMissingTemplates = ref<PipelineTemplate[]>([])
  const activeRun = ref<PipelineRun | null>(null)
  const runs = ref<PipelineRun[]>([])
  /** 每小说运行历史加载完成台账（运行弹窗预填的时序门：加载完成前的空列表与「确无历史」同形） */
  const runsLoaded = ref<Record<string, boolean>>({})
  const loading = ref(false)
  const error = ref<string | null>(null)
  const panelOpen = ref(false)
  const elapsedRevision = ref(0)
  let currentNovelId: string | null = null
  let pipelinesLoadVersion = 0
  let runsLoadVersion = 0
  let templatesLoadVersion = 0
  /** 运行受理世代：切书或新请求后，旧 IPC 的失败清理不得碰新请求的 AI 互斥槽 */
  let runRequestVersion = 0
  /** 单元事件修订号：详情 IPC await 期间以单调值识别原地 progress 更新，快照不得回退增量 */
  const unitRevisions = new Map<string, number>()
  /** 外部入口可能先于 UNIT_START 到达 PROGRESS；先缓冲，实时历史读回后按序补放 */
  const pendingExternalProgress = new Map<string, PipelineProgressPayload[]>()
  const hydratingExternalRuns = new Set<string>()
  let eventCleanup: (() => void) | null = null
  const aiMode = useAiModeStore()

  function selectNovel(novelId: string): void {
    if (currentNovelId === novelId) return
    runRequestVersion += 1
    pendingExternalProgress.clear()
    hydratingExternalRuns.clear()
    if (currentNovelId !== null) {
      pipelines.value = []
      runs.value = []
      activeRun.value = null
      templates.value = []
      error.value = null
      // 单元修订号按 novelId::runId::unitKey 记账，换书不清理会随每次运行单调累积
      unitRevisions.clear()
      aiMode.clear('pipeline')
    }
    currentNovelId = novelId
  }

  function unitKey(novelId: string, runId: string, key: string): string {
    return `${novelId}::${runId}::${key}`
  }

  function revisionOf(novelId: string, runId: string, key: string): number {
    return unitRevisions.get(unitKey(novelId, runId, key)) ?? 0
  }

  function bumpUnitRevision(novelId: string, runId: string, key: string): void {
    const id = unitKey(novelId, runId, key)
    unitRevisions.set(id, revisionOf(novelId, runId, key) + 1)
  }

  const activePipeline = computed(() => pipelines.value.find(p => p.id === activeRun.value?.pipelineId) ?? null)
  /** pending 同属活动运行：主进程受理后先落 pending 记录再发 UNIT_START，只认 running 会让面板计时与中止全失效 */
  const hasActiveRun = computed(() => activeRun.value !== null && isActiveRunStatus(activeRun.value.status))

  /** 单元进度：分母取计划单元数（终态运行期间定义可能被改，故与实际条目数取较大者） */
  const unitProgress = computed(() => {
    if (!activeRun.value) return { current: 0, total: 0 }
    const units = Object.values(activeRun.value.units)
    const done = units.filter(unit => unit.status === 'completed' || unit.status === 'satisfied').length
    return { current: done, total: Math.max(activeRun.value.plannedUnitCount, units.length) }
  })

  const unitElapsed = computed(() => {
    void elapsedRevision.value
    if (!activeRun.value) return 0
    const start = new Date(activeRun.value.startedAt).getTime()
    if (Number.isNaN(start)) return 0
    const finished = activeRun.value.finishedAt ? new Date(activeRun.value.finishedAt).getTime() : Date.now()
    return Math.max(0, Math.floor((finished - start) / 1000))
  })

  function refreshElapsed(): void {
    elapsedRevision.value += 1
  }

  // ── 加载 ───────────────────────────────────────────────────────────

  async function loadPipelines(novelId: string): Promise<void> {
    selectNovel(novelId)
    const version = ++pipelinesLoadVersion
    loading.value = true
    error.value = null
    try {
      const result = await window.inkmind.pipeline.list({ novelId })
      if (version !== pipelinesLoadVersion || currentNovelId !== novelId) return
      pipelines.value = Array.isArray(result?.pipelines) ? result.pipelines : []
    } catch (e) {
      if (version === pipelinesLoadVersion && currentNovelId === novelId) error.value = describeThrown(e)
    } finally {
      if (version === pipelinesLoadVersion) loading.value = false
    }
  }

  async function loadRuns(novelId: string): Promise<void> {
    selectNovel(novelId)
    const version = ++runsLoadVersion
    try {
      const result = await window.inkmind.pipeline.runs({ novelId })
      if (version !== runsLoadVersion || currentNovelId !== novelId) {
        logRace('丢弃过期运行历史响应', activeRun.value?.runId ?? 'unknown', `loadVersion=${version}`)
        return
      }
      const list = Array.isArray(result?.runs) ? result.runs : []
      // 活动运行引用统一：activeRun 是事件原地更新的活对象，持久化快照可能滞后。
      // 合并时以磁盘条目为骨架：活动对象里仍为 pending/running 的种子不得覆盖磁盘已收口的
      // skipped/failed（终态跳过单元曾因此永远显示「等待中」）。
      const active = activeRun.value
      if (active && active.novelId === novelId) {
        const index = list.findIndex(run => run.runId === active.runId)
        if (index >= 0) {
          const merged = mergeRunUnits(list[index], active)
          list[index] = merged
          activeRun.value = merged
        } else list.unshift(active)
      }
      runs.value = list
      runsLoaded.value = { ...runsLoaded.value, [novelId]: true }
      error.value = null
      const latest = list.find(run => isActiveRunStatus(run.status) || isPausedRunStatus(run.status))
      const activeStillLive = active !== null && (isActiveRunStatus(active.status) || isPausedRunStatus(active.status))
      // 已定格的旧活动引用不得遮住磁盘/实时清单里的新外部运行；否则 PROGRESS 即使读到历史，
      // 面板仍停在上一轮终态，暂停/中止入口也不会出现。
      if (!activeStillLive || (latest && latest.runId !== active?.runId && isActiveRunStatus(latest.status))) {
        activeRun.value = latest ?? null
        if (latest && isActiveRunStatus(latest.status)) aiMode.activate('pipeline', latest.runId)
      }
    } catch (e) {
      if (version === runsLoadVersion && currentNovelId === novelId) error.value = describeThrown(e)
    }
  }

  async function loadTemplates(): Promise<void> {
    const version = ++templatesLoadVersion
    try {
      const result = await window.inkmind.pipeline.templates()
      if (version === templatesLoadVersion) {
        templates.value = Array.isArray(result?.templates) ? result.templates : []
        factoryMissingTemplates.value = Array.isArray(result?.factoryMissing) ? result.factoryMissing : []
        error.value = null
      }
    } catch (e) {
      if (version === templatesLoadVersion) error.value = describeThrown(e)
    }
  }

  /** 出厂模板增量补齐（只做加法：工作空间已有的模板条目一律不动） */
  async function mergeFactoryTemplates(): Promise<string[]> {
    const result = await window.inkmind.settings.templateFactoryMerge()
    await loadTemplates()
    return Array.isArray(result?.added) ? result.added : []
  }

  async function saveTemplate(template: PipelineTemplate): Promise<void> {
    await window.inkmind.settings.templateSave(template)
    await loadTemplates()
  }

  async function deleteTemplate(templateId: string): Promise<void> {
    const result = await window.inkmind.settings.templateDelete({ id: templateId })
    if (result.deleted !== true) throw new Error('模板不存在或已被删除，请刷新后重试')
    await loadTemplates()
  }

  async function createPipeline(
    novelId: string,
    name: string,
    description: string | undefined,
    blocks: PipelineBlock[],
    authoring?: PipelineAuthoringConfig,
  ): Promise<PipelineDefinition> {
    selectNovel(novelId)
    const result = await window.inkmind.pipeline.create({
      novelId,
      name,
      description,
      blocks: clonePlain(blocks),
      ...(authoring !== undefined ? { authoring: clonePlain(authoring) } : {}),
    })
    if (currentNovelId === novelId) pipelines.value = [result.pipeline, ...pipelines.value]
    return result.pipeline
  }

  async function updatePipeline(
    novelId: string,
    pipelineId: string,
    updates: { name?: string; description?: string; blocks?: PipelineBlock[]; authoring?: PipelineAuthoringConfig },
  ): Promise<PipelineDefinition> {
    selectNovel(novelId)
    const result = await window.inkmind.pipeline.update({
      novelId,
      pipelineId,
      ...updates,
      ...(updates.blocks ? { blocks: clonePlain(updates.blocks) } : {}),
      ...(updates.authoring !== undefined ? { authoring: clonePlain(updates.authoring) } : {}),
    })
    if (currentNovelId === novelId) {
      const index = pipelines.value.findIndex(p => p.id === pipelineId)
      if (index >= 0) pipelines.value[index] = result.pipeline
    }
    return result.pipeline
  }

  async function deletePipeline(novelId: string, pipelineId: string): Promise<void> {
    selectNovel(novelId)
    const result = await window.inkmind.pipeline.delete({ novelId, pipelineId })
    if (result.deleted !== true) throw new Error('流水线不存在或已被删除，请刷新后重试')
    if (currentNovelId === novelId) pipelines.value = pipelines.value.filter(p => p.id !== pipelineId)
  }

  // ── 运行 ────────────────────────────────────────────────────────────

  function initialRunStats(): PipelineRun['stats'] {
    return { tokens: { input: 0, output: 0, cacheRead: 0 }, modelCalls: 0, repairRounds: 0, failedUnits: 0 }
  }

  async function runPipeline(
    novelId: string,
    pipelineId: string,
    params: { input?: string; limit?: number; from?: number; only?: 'all' | 'missing' | 'unsatisfied' },
    resumeFromRunId?: string,
  ): Promise<string> {
    selectNovel(novelId)
    // 已有任何 AI 任务（含另一条流水线）持槽即拒绝：activate('pipeline') 对同模式是幂等的，
    // 直接调用会让第二条运行覆盖前一条的任务归属；失败清理还会把前一条的互斥槽一并清掉。
    if (aiMode.isBusy) throw new Error(C().uiMessages.aiMutexBusy)
    if (!aiMode.activate('pipeline')) throw new Error(C().uiMessages.aiMutexBusy)
    const requestVersion = ++runRequestVersion
    const pipeline = pipelines.value.find(p => p.id === pipelineId)
    try {
      const result = await window.inkmind.pipeline.run({
        novelId,
        pipelineId,
        ...(Object.keys(params).length > 0 ? { params } : {}),
        ...(resumeFromRunId ? { resumeFromRunId } : {}),
      })
      if (result.accepted !== true || typeof result.runId !== 'string' || !result.runId) throw new Error(C().uiMessages.pipelineRunNotAccepted)
      // 切书守卫：run IPC 在途期间 selectNovel 已清空本书状态时，迟到响应不得注入新书 store
      if (currentNovelId !== novelId) return result.runId
      const eventRun = findRun(novelId, result.runId)
      const units: Record<string, PipelineUnitResult> = {}
      // 乐观种子取 run 响应携带的单元键序（执行器按磁盘定义编译的权威结果）：
      // 本地副本与磁盘不一致时（外部修改/其它入口更新）时间线不再短暂失真
      for (const key of result.unitKeys) {
        units[key] = { key, status: 'pending', label: key, agentId: '', blockPath: [] }
      }
      // 续跑复用的单元终态直接种子（不重跑，时间线不闪 pending）
      for (const reused of result.reused ?? []) {
        units[reused.key] = { ...units[reused.key], status: reused.status }
      }
      // UNIT_START 可能先于 run IPC 回执到达：事件已播种的活单元优先，响应只补元数据，
      // 不得把正在输出的单元重置成 pending，也不得在历史里留下同 runId 两条记录。
      for (const [key, unit] of Object.entries(eventRun?.units ?? {})) {
        if (unit.status !== 'pending') units[key] = unit
      }
      const run: PipelineRun = {
        runId: result.runId,
        pipelineId,
        novelId,
        status: 'running',
        schemaVersion: RUN_SCHEMA_VERSION,
        startedAt: eventRun?.startedAt ?? new Date().toISOString(),
        pipelineName: pipeline?.name ?? eventRun?.pipelineName,
        ...(Object.keys(params).length > 0 ? { params } : {}),
        units,
        plannedUnitCount: result.unitKeys.length,
        stats: initialRunStats(),
        attempt: 1,
        resumeCount: 0,
        activeMs: 0,
      }
      runsLoadVersion += 1
      activeRun.value = run
      runs.value = [run, ...runs.value.filter(item => item.runId !== run.runId)]
      logRace('活动运行使旧历史响应失效', run.runId)
      aiMode.setTask(run.runId, 'pipeline')
      refreshElapsed()
      return result.runId
    } catch (e) {
      // 只清理本次请求自己持有的受理槽；切书后新书的运行（或切走再切回后的新请求）
      // 已接管同一模式槽，旧请求的迟到失败不得把它清成空闲。
      if (requestVersion === runRequestVersion && currentNovelId === novelId) aiMode.clear('pipeline')
      throw e
    }
  }

  async function abortRun(novelId: string, runId: string): Promise<void> {
    if (currentNovelId !== novelId) return
    const result = await window.inkmind.pipeline.abort({ novelId, runId })
    if (currentNovelId !== novelId) return
    // aborted=false：运行已结束或不在主进程内存中——拒绝静默，由面板提示
    if (!result.aborted) throw new Error(C().uiMessages.pipelineAbortFinished)
    // 暂停态由 IPC 直接写记录收口（没有引擎事件）：必须重读运行历史，否则面板停在 paused、
    // 软锁保持、继续/中止按钮全部失灵，只有切书或重启才能恢复。
    if (activeRun.value?.runId === runId) activeRun.value = null
    aiMode.clear('pipeline', runId)
    await loadRuns(novelId)
  }

  async function pauseRun(novelId: string, runId: string, mode: 'graceful' | 'force' = 'graceful'): Promise<void> {
    if (currentNovelId !== novelId) return
    const result = await window.inkmind.pipeline.pause({ novelId, runId, mode })
    if (currentNovelId !== novelId) return
    if (!result.paused) throw new Error(C().uiMessages.pipelinePauseUnavailable)
  }

  async function resumeRun(novelId: string, runId: string): Promise<void> {
    if (currentNovelId !== novelId) return
    const result = await window.inkmind.pipeline.resume({ novelId, runId })
    if (currentNovelId !== novelId) return
    if (!result.resumed) throw new Error(C().uiMessages.pipelineResumeUnavailable)
    const target = runs.value.find(run => run.runId === runId && run.novelId === novelId)
    if (target) {
      target.status = 'running'
      target.pauseReason = undefined
      target.pausedAt = undefined
      target.retryAt = undefined
      target.attempt += 1
      target.resumeCount += 1
      activeRun.value = target
      // 恢复即真跑：必须走 activate 占槽。setTask 在 activeMode 为空时（新窗口恢复 paused 运行、
      // 他窗暂停后本窗继续）直接早退，槽永不登记——任务条看不到运行、中止入口失效、渲染端
      // 互斥防线被绕过。槽被其它模式持有时 activate 返回 false：运行已在主进程发生，只能降级
      // 为不占槽，不回滚恢复本身。
      aiMode.activate('pipeline', runId)
    }
    refreshElapsed()
  }

  /**
   * 单元详情（按 unitKey 取分片）：历史运行整轮读一次，活动运行直接取内存活对象。
   * 返回 null 表示该单元无分片（面板给空态，不当作错误）。
   */
  async function loadUnitDetail(novelId: string, runId: string, unitKey: string): Promise<PipelineUnitResult | null> {
    const live = activeRun.value?.runId === runId && activeRun.value.novelId === novelId
      ? activeRun.value.units[unitKey]
      : runs.value.find(r => r.runId === runId && r.novelId === novelId)?.units[unitKey]
    if (live?.conversation?.length) return live
    const before = revisionOf(novelId, runId, unitKey)
    const result = await window.inkmind.pipeline.runDetail({ novelId, runId, unitKey })
    const unit = result.unit ?? null
    // 详情 await 期间到达的事件优先：修订号已变即丢弃快照，并返回「当前」单元对象
    // （await 前捕获的 live 引用已被事件替换成新对象，返回旧引用会把面板详情静默回退）
    if (revisionOf(novelId, runId, unitKey) !== before) {
      return findRun(novelId, runId)?.units[unitKey] ?? live ?? unit
    }
    if (unit) {
      const target = findRun(novelId, runId)
      if (target) target.units[unitKey] = { ...target.units[unitKey], ...unit }
    }
    return unit ?? live ?? null
  }

  function findRun(novelId: string, runId: string): PipelineRun | null {
    if (activeRun.value?.runId === runId && activeRun.value.novelId === novelId) return activeRun.value
    return runs.value.find(r => r.runId === runId && r.novelId === novelId) ?? null
  }

  /** 磁盘快照与活动对象合并：磁盘是终态时以磁盘标量为准（活动对象可能停在旧 running），
   *  否则活动对象是更新的内存事实。单元表逐项合并：活动对象里仍为 pending/running 的种子
   *  不得覆盖磁盘已收口的 skipped/failed。 */
  function mergeRunUnits(disk: PipelineRun, active: PipelineRun): PipelineRun {
    const units = { ...disk.units }
    for (const [key, unit] of Object.entries(active.units)) {
      const persisted = units[key]
      const activeInert = unit.status === 'pending' || unit.status === 'running'
      units[key] = persisted && activeInert && persisted.status !== unit.status ? persisted : unit
    }
    const scalars = isTerminalRunStatus(disk.status)
      ? { ...active, ...disk }
      : {
          ...disk,
          ...active,
          // 开跑时间与计划总量是运行事实；外部事件刚播种的占位值不得盖过磁盘/实时快照。
          startedAt: disk.startedAt || active.startedAt,
          plannedUnitCount: Math.max(disk.plannedUnitCount, active.plannedUnitCount),
          ...(disk.pipelineName ? { pipelineName: disk.pipelineName } : {}),
          ...(disk.params ? { params: disk.params } : {}),
        }
    const authoring = active.authoring && (!disk.authoring || active.authoring.generation >= disk.authoring.generation)
      ? active.authoring
      : disk.authoring
    return { ...scalars, units, ...(authoring ? { authoring } : {}) }
  }

  function applyRunState(novelId: string, runId: string, mutate: (run: PipelineRun) => void): void {
    if (currentNovelId !== novelId) return
    const active = activeRun.value?.runId === runId && activeRun.value.novelId === novelId ? activeRun.value : null
    const listed = runs.value.find(r => r.runId === runId && r.novelId === novelId)
    if (active) mutate(active)
    if (listed && listed !== active) mutate(listed)
    refreshElapsed()
  }

  // ── 外部运行可见性 ─────────────────────────────────────────────────

  function externalRunKey(novelId: string, runId: string): string {
    return `${novelId}::${runId}`
  }

  /** 全局助手/MCP/CLI 启动的运行没有本窗 run IPC 回执：首个 UNIT_START 必须同步播种，
   *  否则要等到 COMPLETE 或手工重开抽屉才看得见，也就无法及时暂停/中止。 */
  function ensureVisibleRun(novelId: string, runId: string, pipelineId: string): PipelineRun {
    const existing = findRun(novelId, runId)
    if (existing) {
      if (!isTerminalRunStatus(existing.status)) {
        activeRun.value = existing
        aiMode.activate('pipeline', runId)
      }
      return existing
    }
    const seeded: PipelineRun = {
      runId,
      pipelineId,
      novelId,
      status: 'running',
      schemaVersion: RUN_SCHEMA_VERSION,
      startedAt: new Date().toISOString(),
      pipelineName: pipelines.value.find(pipeline => pipeline.id === pipelineId)?.name,
      units: {},
      plannedUnitCount: 1,
      stats: initialRunStats(),
      attempt: 1,
      resumeCount: 0,
      activeMs: 0,
    }
    runsLoadVersion += 1
    activeRun.value = seeded
    runs.value = [seeded, ...runs.value]
    aiMode.activate('pipeline', runId)
    logRace('外部运行已可见', runId, `pipeline=${pipelineId}`)
    // 先用事件载荷保证立即可操作，再读实时历史补齐计划总量、开始时间与单元全集。
    void loadRuns(novelId)
    return seeded
  }

  function applyProgressToRun(run: PipelineRun, data: PipelineProgressPayload, skipTextOutput = false): void {
    if (isTerminalRunStatus(run.status) || run.status === 'paused') return
    let unit = run.units[data.unitKey]
    if (!unit) {
      unit = {
        key: data.unitKey,
        status: 'running',
        label: data.unitKey,
        agentId: data.agentId,
        blockPath: [],
        startedAt: new Date().toISOString(),
        conversation: [],
      }
      run.units[data.unitKey] = unit
    } else if (unit.status === 'pending') {
      unit = { ...unit, status: 'running', startedAt: unit.startedAt ?? new Date().toISOString(), conversation: unit.conversation ?? [] }
      run.units[data.unitKey] = unit
    }
    if (unit.status !== 'running') return
    bumpUnitRevision(run.novelId, run.runId, data.unitKey)
    if (!unit.conversation) unit.conversation = []
    applyPipelineProgress(unit.conversation, data)
    // 实时历史快照可能已经含本次 textDelta（引擎先更新 output 再推送）；补放对话时不得重复追加正文。
    if (data.textDelta && !skipTextOutput) unit.output = `${unit.output ?? ''}${data.textDelta}`
    refreshElapsed()
  }

  function replayPendingProgress(novelId: string, runId: string): void {
    const key = externalRunKey(novelId, runId)
    const pending = pendingExternalProgress.get(key)
    if (!pending?.length) return
    const target = findRun(novelId, runId)
    if (!target) return
    pendingExternalProgress.delete(key)
    const textByUnit = new Map<string, string>()
    for (const payload of pending) {
      if (!payload.textDelta) continue
      textByUnit.set(payload.unitKey, `${textByUnit.get(payload.unitKey) ?? ''}${payload.textDelta}`)
    }
    for (const payload of pending) {
      const text = textByUnit.get(payload.unitKey) ?? ''
      const skipTextOutput = text.length > 0 && (target.units[payload.unitKey]?.output ?? '').endsWith(text)
      applyProgressToRun(target, payload, skipTextOutput)
    }
  }

  /** PROGRESS 载荷不含 pipelineId：若 UNIT_START 也错过，先读实时运行历史，再补放缓冲增量。 */
  function hydrateProgressRun(novelId: string, runId: string): void {
    const key = externalRunKey(novelId, runId)
    if (hydratingExternalRuns.has(key)) return
    hydratingExternalRuns.add(key)
    void loadRuns(novelId).finally(() => {
      hydratingExternalRuns.delete(key)
      if (currentNovelId !== novelId) return
      replayPendingProgress(novelId, runId)
    })
  }

  // ── 事件订阅 ───────────────────────────────────────────────────────

  function subscribePipelineEvents(novelId: string): () => void {
    eventCleanup?.()
    const unsubs: Array<() => void> = []
    let subscribeFailed = false
    const register = <T>(subscribe: (callback: (data: T) => void) => () => void, callback: (data: T) => void): void => {
      // 首个注册失败后跳过其余：否则继续入列，终态仍是注释声称要避免的「半套订阅」
      if (subscribeFailed) return
      try {
        unsubs.push(subscribe(data => {
          // 旧小说订阅的迟到推送不得在新书播种出一条跨书记录。
          if (currentNovelId === novelId) callback(data)
        }))
      } catch {
        subscribeFailed = true
        console.error('流水线事件订阅失败，已回滚全部监听')
        void notify(C().app.name, C().uiMessages.pipelineSubscribeFailed)
        for (const unsubscribe of unsubs.splice(0)) {
          try { unsubscribe() } catch { /* best effort */ }
        }
      }
    }

    function handleAuthoringState(data: PipelineAuthoringStatePayload): void {
      applyRunState(novelId, data.runId, run => {
        if (isTerminalRunStatus(run.status)) return
        run.authoring = data.authoring
      })
    }

    function handleUnitStart(data: PipelineUnitStartPayload): void {
      ensureVisibleRun(novelId, data.runId, data.pipelineId)
      applyRunState(novelId, data.runId, run => {
        if (isTerminalRunStatus(run.status)) return
        if (run.status === 'pending') run.status = 'running'
        // 网络自动恢复没有 resume 事件：paused 运行收到单元开始即视为已恢复。
        // 恢复必须走 activate 占槽（新窗口里该运行从未占过槽，setTask 对空槽直接早退）。
        // 元数据与手动继续（resumeRun）及引擎 init 恢复（attempt+1 / resumeCount+1 / 清 lastError）
        // 同口径：恢复期间详情面板显示新一次尝试，而不是残留上一轮的旧值。
        if (run.status === 'paused') {
          run.status = 'running'
          run.pauseReason = undefined
          run.pausedAt = undefined
          run.retryAt = undefined
          run.finishedAt = undefined
          run.terminalReason = undefined
          run.attempt += 1
          run.resumeCount += 1
          run.lastError = undefined
          aiMode.activate('pipeline', data.runId)
        }
        bumpUnitRevision(novelId, data.runId, data.unitKey)
        const previous = run.units[data.unitKey]
        // 已在运行 = 重复事件，原样保留
        if (previous?.status === 'running') return
        // 重跑（同一键再次执行，如「只重跑失败单元」续跑）的单元此前已是终态：必须整体复位为
        // running，否则时间线仍显示旧结论、unitProgress 把它计成已完成，且 progress 归约的
        // running 守卫会丢弃重跑全程的流式增量（直到收尾 UNIT_DONE 才一次性替换）
        run.units[data.unitKey] = {
          key: data.unitKey,
          status: 'running',
          label: data.label ?? previous?.label ?? data.unitKey,
          agentId: data.agentId ?? previous?.agentId ?? '',
          blockPath: data.blockPath ?? previous?.blockPath ?? [],
          ...(data.itemLabel ?? previous?.itemLabel ? { itemLabel: data.itemLabel ?? previous?.itemLabel } : {}),
          startedAt: new Date().toISOString(),
          conversation: [],
        }
      })
      replayPendingProgress(novelId, data.runId)
    }

    function handleUnitDone(data: PipelineUnitDonePayload): void {
      applyRunState(novelId, data.runId, run => {
        if (isTerminalRunStatus(run.status)) return
        bumpUnitRevision(novelId, data.runId, data.result.key)
        run.units[data.result.key] = { ...run.units[data.result.key], ...data.result }
        refreshElapsed()
      })
    }

    /** UNIT_ERROR：失败 / 被中断 / 终态跳过。合并而非整体替换：保留 startedAt 与已累积 output；
     *  带完整 result 时按主进程事实覆盖（尝试记录/验收台账/文件变更）。 */
    function handleUnitError(data: PipelineUnitErrorPayload): void {
      applyRunState(novelId, data.runId, run => {
        if (isTerminalRunStatus(run.status)) return
        const previous = run.units[data.unitKey]
        bumpUnitRevision(novelId, data.runId, data.unitKey)
        const conversation = data.result?.conversation ?? previous?.conversation ?? []
        finalizePipelineConversation(conversation, data.error)
        run.units[data.unitKey] = {
          ...(data.result ?? {}),
          key: data.unitKey,
          status: data.unitStatus,
          label: data.label ?? previous?.label ?? data.result?.label ?? data.unitKey,
          agentId: data.agentId ?? previous?.agentId ?? data.result?.agentId ?? '',
          blockPath: data.blockPath ?? previous?.blockPath ?? data.result?.blockPath ?? [],
          ...(data.itemLabel ?? previous?.itemLabel ?? data.result?.itemLabel
            ? { itemLabel: data.itemLabel ?? previous?.itemLabel ?? data.result?.itemLabel }
            : {}),
          ...(previous?.startedAt ? { startedAt: previous.startedAt } : {}),
          finishedAt: new Date().toISOString(),
          error: data.error,
          ...(data.verdicts ? { verdicts: data.verdicts } : {}),
          ...(data.style ? { style: data.style } : {}),
          ...(data.warnings ? { warnings: data.warnings } : {}),
          ...(conversation.length > 0 ? { conversation } : {}),
          ...(previous?.output ? { output: previous.output } : {}),
        }
      })
    }

    function handleComplete(data: PipelineCompletePayload): void {
      pendingExternalProgress.delete(externalRunKey(novelId, data.runId))
      const current = findRun(novelId, data.runId)
      if (!current) {
        // 运行由全局助手/MCP 启动，本窗口没有种子：刷新历史，运行终态仍要可见
        void loadRuns(novelId)
        if (data.status === 'completed' || data.status === 'completed_with_warnings') void notify(C().app.name, C().uiMessages.pipelineRunCompleted)
        aiMode.clear('pipeline', data.runId)
        return
      }
      if (isTerminalRunStatus(current.status)) {
        // 本地已收口（推送重放/重复事件）：仍要释放互斥并刷新历史，不能直接吞掉事件。
        aiMode.clear('pipeline', data.runId)
        void loadRuns(novelId)
        return
      }
      if (data.status === 'completed' || data.status === 'completed_with_warnings') void notify(C().app.name, C().uiMessages.pipelineRunCompleted)
      else if (data.status === 'partial' || data.status === 'deadline') void notify(C().app.name, C().uiMessages.pipelineRunPartial)
      else if (data.status === 'failed') void notify(C().app.name, C().uiMessages.pipelineRunFailed)
      else if (data.status === 'aborted') void notify(C().app.name, C().uiMessages.pipelineRunAborted)
      else if (data.status === 'paused') void notify(C().app.name, C().uiMessages.pipelineRunPaused)
      applyRunState(novelId, data.runId, run => {
        if (isTerminalRunStatus(run.status)) return
        run.status = data.status
        run.stats = data.stats
        if (data.status === 'paused') {
          run.pauseReason = data.pauseReason
          run.pausedAt = data.pausedAt
          run.retryAt = data.retryAt
          run.finishedAt = undefined
        } else {
          // 非暂停终态不得残留任何暂停字段（网络恢复后完成仍显示旧暂停原因）
          run.pauseReason = undefined
          run.pausedAt = undefined
          run.retryAt = undefined
          run.finishedAt = data.finishedAt ?? new Date().toISOString()
        }
        if (data.terminalReason) run.terminalReason = data.terminalReason
      })
      aiMode.clear('pipeline', data.runId)
      void loadRuns(novelId)
    }

    /** PROGRESS：单元对话/输出增量归约（与主进程同归约器，保证运行中与落盘后所见一致） */
    function handleProgress(data: PipelineProgressPayload): void {
      const target = findRun(novelId, data.runId)
      if (!target) {
        const key = externalRunKey(novelId, data.runId)
        const pending = pendingExternalProgress.get(key) ?? []
        pending.push(data)
        pendingExternalProgress.set(key, pending)
        hydrateProgressRun(novelId, data.runId)
        return
      }
      applyRunState(novelId, data.runId, run => applyProgressToRun(run, data))
    }

    register(window.inkmind.pipeline.onUnitStart, handleUnitStart)
    register(window.inkmind.pipeline.onUnitDone, handleUnitDone)
    register(window.inkmind.pipeline.onUnitError, handleUnitError)
    register(window.inkmind.pipeline.onAuthoringState, handleAuthoringState)
    register(window.inkmind.pipeline.onComplete, handleComplete)
    register(window.inkmind.pipeline.onProgress, handleProgress)

    const self = (): void => {
      for (const unsubscribe of unsubs.splice(0)) {
        try { unsubscribe() } catch { /* best effort */ }
      }
      if (eventCleanup === self) eventCleanup = null
    }
    eventCleanup = self
    return self
  }

  function togglePanel(): void {
    panelOpen.value = !panelOpen.value
  }

  function setPanelOpen(open: boolean): void {
    panelOpen.value = open
  }

  function runsLoadedFor(novelId: string): boolean {
    return runsLoaded.value[novelId] === true
  }

  return {
    pipelines, templates, factoryMissingTemplates, activeRun, activePipeline, runs, loading, error, panelOpen,
    hasActiveRun, unitProgress, unitElapsed,
    loadPipelines, loadTemplates, loadRuns, loadUnitDetail, createPipeline, updatePipeline, deletePipeline,
    saveTemplate, deleteTemplate, mergeFactoryTemplates,
    runPipeline, abortRun, pauseRun, resumeRun, subscribePipelineEvents, refreshElapsed, togglePanel, setPanelOpen, runsLoadedFor,
  }
})