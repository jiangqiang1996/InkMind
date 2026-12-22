// 工作流渲染端 Store：定义、运行历史、活动运行实时事件归约、AI 互斥占槽
import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { C } from '@shared/app-config'
import type {
  WorkflowAttemptDetail,
  WorkflowCompletePayload,
  WorkflowDefinition,
  WorkflowLoopProgress,
  WorkflowNode,
  WorkflowNodeKind,
  WorkflowNodeProgressPayload,
  WorkflowNodeRunState,
  WorkflowNodeSettledPayload,
  WorkflowNodeStartPayload,
  WorkflowNodeTemplate,
  WorkflowRun,
  WorkflowTransitionPayload,
  WorkflowVisitSummary,
} from '@shared/types/workflow'
import { isTerminalWorkflowRunStatus, WORKFLOW_SCHEMA_VERSION } from '@shared/types/workflow'
import { useAiModeStore } from './aiMode'
import { notify } from '../composables/useNotifications'
import { describeThrown } from '../utils/errors'

export interface WorkflowNodeLiveProgress {
  text: string
  reasoning: string
  tool: string
  loop?: WorkflowLoopProgress
  fileChanges?: string[]
  truncated?: boolean
}

function nowIso(): string {
  return new Date().toISOString()
}

export const useWorkflowStore = defineStore('workflow', () => {
  const aiMode = useAiModeStore()
  const workflows = ref<WorkflowDefinition[]>([])
  const runs = ref<WorkflowRun[]>([])
  const activeRun = ref<WorkflowRun | null>(null)
  const loading = ref(false)
  const error = ref<string | null>(null)
  const runsError = ref<string | null>(null)
  const panelOpen = ref(false)
  const nodeProgress = ref<Record<string, WorkflowNodeLiveProgress>>({})
  /** 自定义节点模板（工作空间级，跨工作流；按作品领域在视图层过滤） */
  const nodeTemplates = ref<WorkflowNodeTemplate[]>([])

  let currentNovelId = ''
  let workflowsVersion = 0
  let runsVersion = 0
  let runRequestVersion = 0
  let eventCleanup: (() => void) | null = null

  const hasActiveRun = computed(() => activeRun.value !== null && !isTerminalWorkflowRunStatus(activeRun.value.status))
  const liveRun = computed(() => hasActiveRun.value ? activeRun.value : null)
  const activeWorkflow = computed(() => {
    const run = activeRun.value
    if (!run) return null
    return workflows.value.find(item => item.id === run.workflowId) ?? null
  })
  const runProgress = computed(() => {
    const run = liveRun.value
    if (!run) return { done: 0, total: 0, currentNodeId: null as string | null }
    const states = Object.values(run.nodeStates)
    const done = states.filter(state => state.status === 'completed').length
    return { done, total: states.length, currentNodeId: run.currentNodeId ?? null }
  })

  function selectNovel(novelId: string): void {
    if (currentNovelId === novelId) return
    currentNovelId = novelId
    workflowSelectVersionReset()
    workflows.value = []
    runs.value = []
    activeRun.value = null
    nodeProgress.value = {}
    loading.value = false
    error.value = null
    runsError.value = null
    aiMode.clear('workflow')
  }

  function workflowSelectVersionReset(): void {
    workflowsVersion += 1
    runsVersion += 1
  }

  async function loadWorkflows(novelId: string): Promise<void> {
    selectNovel(novelId)
    const version = ++workflowsVersion
    loading.value = true
    error.value = null
    try {
      const result = await window.inkmind.workflow.list({ novelId })
      if (version !== workflowsVersion || currentNovelId !== novelId) return
      workflows.value = Array.isArray(result?.workflows) ? result.workflows : []
    } catch (err) {
      if (version === workflowsVersion && currentNovelId === novelId) error.value = describeThrown(err, '工作流列表加载失败')
    } finally {
      if (currentNovelId === novelId) loading.value = false
    }
  }

  async function loadRuns(novelId: string): Promise<void> {
    selectNovel(novelId)
    const version = ++runsVersion
    runsError.value = null
    try {
      const result = await window.inkmind.workflow.runs({ novelId })
      if (version !== runsVersion || currentNovelId !== novelId) return
      runs.value = Array.isArray(result?.runs) ? result.runs : []
      runsError.value = null
      const current = activeRun.value
      if (current && current.novelId === novelId) {
        const updated = runs.value.find(run => run.runId === current.runId)
        if (updated) {
          activeRun.value = updated.terminalReason === undefined && current.terminalReason !== undefined
            ? { ...updated, terminalReason: current.terminalReason }
            : updated
          return
        }
      }
      if (!current || current.novelId === novelId) {
        const nextLive = runs.value.find(run => !isTerminalWorkflowRunStatus(run.status)) ?? null
        activeRun.value = nextLive
        if (nextLive && !aiMode.isBusy) aiMode.activate('workflow', nextLive.runId)
      }
    } catch (err) {
      if (version === runsVersion && currentNovelId === novelId) {
        runsError.value = describeThrown(err, C().workflow.ui.runsLoadFailed)
        console.warn('[workflow] 运行历史加载失败:', err)
      }
    }
  }

  async function createWorkflow(
    novelId: string,
    name: string,
    options: { description?: string; templateId?: string } = {},
  ): Promise<WorkflowDefinition> {
    selectNovel(novelId)
    const result = await window.inkmind.workflow.create({
      novelId,
      name,
      ...(options.description !== undefined ? { description: options.description } : {}),
      ...(options.templateId !== undefined ? { templateId: options.templateId } : {}),
    })
    if (currentNovelId === novelId) {
      workflowsVersion += 1
      workflows.value = [result.workflow, ...workflows.value.filter(item => item.id !== result.workflow.id)]
    }
    return result.workflow
  }

  async function updateWorkflow(
    novelId: string,
    workflowId: string,
    patch: { name?: string; description?: string; graph?: WorkflowDefinition['graph']; parameters?: WorkflowDefinition['parameters']; viewport?: WorkflowDefinition['viewport'] },
  ): Promise<WorkflowDefinition> {
    const result = await window.inkmind.workflow.update({ novelId, workflowId, ...patch })
    if (currentNovelId === novelId) {
      workflowsVersion += 1
      const index = workflows.value.findIndex(item => item.id === workflowId)
      if (index >= 0) workflows.value[index] = result.workflow
    }
    return result.workflow
  }

  async function deleteWorkflow(novelId: string, workflowId: string): Promise<void> {
    const result = await window.inkmind.workflow.delete({ novelId, workflowId })
    if (!result.deleted) throw new Error(C().workflow.ui.notFound)
    if (currentNovelId === novelId) {
      workflowsVersion += 1
      workflows.value = workflows.value.filter(item => item.id !== workflowId)
    }
    if (activeRun.value?.workflowId === workflowId) activeRun.value = null
  }

  async function loadNodeTemplates(): Promise<void> {
    try {
      const result = await window.inkmind.workflow.nodeTemplates({})
      nodeTemplates.value = Array.isArray(result?.templates) ? result.templates : []
    } catch (err) {
      nodeTemplates.value = []
      console.warn('[workflow] 节点模板加载失败:', err)
    }
  }

  async function saveNodeTemplate(payload: {
    projectKind: 'novel' | 'screenplay'
    label: string
    description?: string
    node: WorkflowNode
  }): Promise<WorkflowNodeTemplate> {
    const result = await window.inkmind.workflow.saveNodeTemplate(payload)
    nodeTemplates.value = [result.template, ...nodeTemplates.value.filter(item => item.id !== result.template.id)]
    return result.template
  }

  async function deleteNodeTemplate(id: string): Promise<void> {
    const result = await window.inkmind.workflow.deleteNodeTemplate({ id })
    if (!result.deleted) return
    nodeTemplates.value = nodeTemplates.value.filter(item => item.id !== id)
  }

  function buildOptimisticRun(workflow: WorkflowDefinition, runId: string, input?: string, params?: Record<string, string>): WorkflowRun {
    const nodeStates: Record<string, WorkflowNodeRunState> = {}
    for (const node of workflow.graph.nodes) {
      nodeStates[node.id] = { nodeId: node.id, kind: node.kind, title: node.title, status: 'pending', visits: [] }
    }
    return {
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      runId,
      workflowId: workflow.id,
      novelId: workflow.novelId,
      workflowName: workflow.name,
      status: 'running',
      ...(input ? { input } : {}),
      ...(params ? { params } : {}),
      startedAt: nowIso(),
      currentNodeId: workflow.graph.entryNodeId,
      entryNodeId: workflow.graph.entryNodeId,
      nodeStates,
      transitions: [],
      loopStack: [],
      stats: { nodeRuns: 0, attempts: 0 },
    }
  }

  async function runWorkflow(novelId: string, workflowId: string, input?: string, params?: Record<string, string>): Promise<string> {
    selectNovel(novelId)
    if (aiMode.isBusy) throw new Error(C().uiMessages.aiMutexBusy)
    if (!aiMode.activate('workflow')) throw new Error(C().uiMessages.aiMutexBusy)
    const requestVersion = ++runRequestVersion
    const workflow = workflows.value.find(item => item.id === workflowId)
    try {
      const result = await window.inkmind.workflow.run({
        novelId,
        workflowId,
        ...(input && input.trim() ? { input: input.trim() } : {}),
        ...(params && Object.keys(params).length > 0 ? { params } : {}),
      })
      if (result.accepted !== true || !result.runId) throw new Error(C().workflow.ui.runNotAccepted)
      if (currentNovelId !== novelId) return result.runId
      const existing = runs.value.find(run => run.runId === result.runId) ?? (activeRun.value?.runId === result.runId ? activeRun.value : null)
      const optimistic = existing ?? (workflow ? buildOptimisticRun(workflow, result.runId, input?.trim(), params) : null)
      if (optimistic) {
        activeRun.value = optimistic
        runs.value = [optimistic, ...runs.value.filter(run => run.runId !== result.runId)]
      } else {
        await loadRuns(novelId)
      }
      nodeProgress.value = {}
      aiMode.setTask(result.runId, 'workflow')
      return result.runId
    } catch (err) {
      if (requestVersion === runRequestVersion && currentNovelId === novelId) aiMode.clear('workflow')
      throw err
    }
  }

  async function abortRun(novelId: string, runId: string): Promise<void> {
    if (currentNovelId !== novelId) return
    const result = await window.inkmind.workflow.abort({ novelId, runId })
    if (!result.aborted) {
      await loadRuns(novelId)
      aiMode.clear('workflow', runId)
      throw new Error(C().workflow.ui.abortFinished)
    }
    if (activeRun.value?.runId === runId) {
      activeRun.value = { ...activeRun.value, status: 'aborted', finishedAt: nowIso(), terminalReason: C().workflow.ui.runAborted }
    }
    aiMode.clear('workflow', runId)
    await loadRuns(novelId)
  }

  async function loadAttemptDetail(
    novelId: string,
    runId: string,
    nodeId: string,
    visit: number,
    attempt: number,
  ): Promise<WorkflowAttemptDetail | null> {
    const result = await window.inkmind.workflow.attempt({ novelId, runId, nodeId, visit, attempt })
    return result.attempt ?? null
  }

  function currentRunForEvents(runId: string): WorkflowRun | null {
    if (activeRun.value?.runId === runId) return activeRun.value
    const found = runs.value.find(run => run.runId === runId) ?? null
    if (found) activeRun.value = found
    return found
  }

  function ensureNodeState(run: WorkflowRun, nodeId: string, kind: WorkflowNodeKind, title: string): WorkflowNodeRunState {
    let state = run.nodeStates[nodeId]
    if (!state) {
      state = { nodeId, kind, title, status: 'pending', visits: [] }
      run.nodeStates[nodeId] = state
    }
    return state
  }

  function ensureVisit(state: WorkflowNodeRunState, visitNo: number): WorkflowVisitSummary {
    let visit = state.visits.find(item => item.visit === visitNo)
    if (!visit) {
      visit = { visit: visitNo, status: 'running', startedAt: nowIso(), attempts: [] }
      state.visits.push(visit)
    }
    return visit
  }

  function handleNodeStart(data: WorkflowNodeStartPayload): void {
    const run = currentRunForEvents(data.runId)
    if (!run || isTerminalWorkflowRunStatus(run.status)) return
    run.status = 'running'
    run.currentNodeId = data.nodeId
    const state = ensureNodeState(run, data.nodeId, data.kind, data.title)
    state.status = 'running'
    const visit = ensureVisit(state, data.visit)
    visit.status = 'running'
    if (data.kind !== 'loop' && !visit.attempts.some(item => item.attempt === data.attempt)) {
      visit.attempts.push({ attempt: data.attempt, status: 'running', startedAt: nowIso() })
    }
    nodeProgress.value = { ...nodeProgress.value, [data.nodeId]: { text: '', reasoning: '', tool: '' } }
  }

  function handleNodeProgress(data: WorkflowNodeProgressPayload): void {
    const run = activeRun.value
    if (!run || run.runId !== data.runId || isTerminalWorkflowRunStatus(run.status)) return
    const previous = nodeProgress.value[data.nodeId] ?? { text: '', reasoning: '', tool: '' }
    const next = { ...previous }
    if (data.textDelta) {
      const merged = `${next.text}${data.textDelta}`
      next.text = merged.length > 6000 ? merged.slice(-6000) : merged
    }
    if (data.reasoningDelta) {
      const merged = `${next.reasoning}${data.reasoningDelta}`
      next.reasoning = merged.length > 2000 ? merged.slice(-2000) : merged
    }
    if (data.toolEvent) {
      next.tool = `${data.toolEvent.tool} ${data.toolEvent.phase === 'start' ? '执行中' : data.toolEvent.success === false ? '失败' : '完成'}`
    }
    if (data.fileChange) {
      next.fileChanges = [...(next.fileChanges ?? []), data.fileChange.filePath].slice(-20)
    }
    if (data.truncated) next.truncated = true
    if (data.loop) next.loop = data.loop
    nodeProgress.value = { ...nodeProgress.value, [data.nodeId]: next }
  }

  function handleNodeSettled(data: WorkflowNodeSettledPayload): void {
    const run = currentRunForEvents(data.runId)
    if (!run || isTerminalWorkflowRunStatus(run.status)) return
    const state = ensureNodeState(run, data.nodeId, data.kind, data.title)
    const visit = ensureVisit(state, data.visit)
    let attempt = visit.attempts.find(item => item.attempt === data.attempt)
    if (!attempt && data.kind !== 'loop') {
      attempt = { attempt: data.attempt, status: data.status, startedAt: nowIso() }
      visit.attempts.push(attempt)
    }
    if (attempt) {
      attempt.status = data.status
      attempt.finishedAt = nowIso()
      if (data.error) attempt.error = data.error
    }
    if (data.status === 'completed') {
      visit.status = 'completed'
      visit.finishedAt = nowIso()
      if (data.verdict) visit.verdict = data.verdict
      if (data.handoffSummary !== undefined) visit.handoffSummary = data.handoffSummary
      state.status = 'completed'
    } else if (data.status === 'aborted') {
      visit.status = 'aborted'
      visit.finishedAt = nowIso()
      state.status = 'aborted'
    } else {
      // 失败尝试：仍待下一次重试或最终收口，节点保持运行态等待后续事件/终态
      run.status = 'running'
    }
    if (nodeProgress.value[data.nodeId]) {
      const remaining = { ...nodeProgress.value }
      delete remaining[data.nodeId]
      nodeProgress.value = remaining
    }
  }

  function handleTransition(data: WorkflowTransitionPayload): void {
    const run = currentRunForEvents(data.runId)
    if (!run || isTerminalWorkflowRunStatus(run.status)) return
    run.currentNodeId = data.toNodeId
    run.transitions.push({
      at: nowIso(),
      from: data.fromNodeId,
      ...(data.toNodeId ? { to: data.toNodeId } : {}),
      ...(data.edgeId ? { edgeId: data.edgeId } : {}),
      when: data.when,
    })
  }

  function handleComplete(data: WorkflowCompletePayload): void {
    const run = currentRunForEvents(data.runId)
    if (run && isTerminalWorkflowRunStatus(run.status)) return
    if (run) {
      run.status = data.status
      run.currentNodeId = undefined
      if (data.finishedAt) run.finishedAt = data.finishedAt
      if (data.terminalReason) run.terminalReason = data.terminalReason
      if (data.status !== 'completed') {
        const terminalNodeStatus = data.status === 'aborted' ? 'aborted' : 'failed'
        for (const state of Object.values(run.nodeStates)) {
          if (state.status === 'running') state.status = terminalNodeStatus
          for (const visit of state.visits) {
            if (visit.status === 'running') visit.status = terminalNodeStatus
            for (const attempt of visit.attempts) {
              if (attempt.status === 'running') attempt.status = terminalNodeStatus
            }
          }
        }
      }
    }
    if (run) {
      if (data.status === 'completed') void notify(C().app.name, C().workflow.ui.runCompleted)
      else if (data.status === 'failed') void notify(C().app.name, C().workflow.ui.runFailed)
      else if (data.status === 'aborted') void notify(C().app.name, C().workflow.ui.runAborted)
    }
    aiMode.clear('workflow', data.runId)
    nodeProgress.value = {}
    if (currentNovelId) void loadRuns(currentNovelId)
  }

  function subscribeWorkflowEvents(novelId: string): () => void {
    selectNovel(novelId)
    eventCleanup?.()
    const unsubs: Array<() => void> = []
    const guarded = <T>(fn: (payload: T) => void) => (payload: T): void => {
      if (currentNovelId !== novelId) return
      fn(payload)
    }
    unsubs.push(window.inkmind.workflow.onNodeStart(guarded(handleNodeStart)))
    unsubs.push(window.inkmind.workflow.onNodeProgress(guarded(handleNodeProgress)))
    unsubs.push(window.inkmind.workflow.onNodeSettled(guarded(handleNodeSettled)))
    unsubs.push(window.inkmind.workflow.onTransition(guarded(handleTransition)))
    unsubs.push(window.inkmind.workflow.onComplete(guarded(handleComplete)))
    const cleanup = (): void => {
      for (const unsubscribe of unsubs.splice(0)) {
        try { unsubscribe() } catch { /* ignore */ }
      }
      if (eventCleanup === cleanup) eventCleanup = null
    }
    eventCleanup = cleanup
    return cleanup
  }

  function togglePanel(): void {
    panelOpen.value = !panelOpen.value
  }

  function setPanelOpen(open: boolean): void {
    panelOpen.value = open
  }

  function findWorkflow(workflowId: string): WorkflowDefinition | null {
    return workflows.value.find(item => item.id === workflowId) ?? null
  }

  function findRun(runId: string): WorkflowRun | null {
    if (activeRun.value?.runId === runId) return activeRun.value
    return runs.value.find(run => run.runId === runId) ?? null
  }

  return {
    workflows, runs, activeRun, liveRun, activeWorkflow, loading, error, runsError, panelOpen, nodeProgress, nodeTemplates,
    hasActiveRun, runProgress,
    selectNovel, loadWorkflows, loadRuns, createWorkflow, updateWorkflow, deleteWorkflow,
    loadNodeTemplates, saveNodeTemplate, deleteNodeTemplate,
    runWorkflow, abortRun, loadAttemptDetail, subscribeWorkflowEvents, togglePanel, setPanelOpen,
    findWorkflow, findRun,
  }
})
