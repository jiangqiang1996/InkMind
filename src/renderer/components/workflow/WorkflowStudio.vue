<script setup lang="ts">
// 工作流画布工作台：左侧工作流列表 + 中央 Vue Flow 画布 + 右侧属性/校验面板
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import {
  NAlert,
  NButton,
  NInput,
  NInputNumber,
  NModal,
  NPopconfirm,
  NSelect,
  NSpin,
  NTag,
  useMessage,
} from 'naive-ui'
import {
  MarkerType,
  VueFlow,
  useVueFlow,
  type Connection,
  type Edge,
  type EdgeMouseEvent,
  type Node,
  type NodeDragEvent,
  type NodeMouseEvent,
  type NodeTypesObject,
} from '@vue-flow/core'
import '@vue-flow/core/dist/style.css'
import '@vue-flow/core/dist/theme-default.css'
import type { AgentMeta } from '@shared/types/agent'
import type {
  WorkflowAttemptDetail,
  WorkflowDefinition,
  WorkflowEdge,
  WorkflowEdgeWhen,
  WorkflowGraph,
  WorkflowNode,
  WorkflowPromptNode,
  WorkflowReviewNode,
  WorkflowRun,
  WorkflowRunStatus,
} from '@shared/types/workflow'
import { C } from '@shared/app-config'
import {
  appendPromptPair,
  newWorkflowUid,
  pairedReviewNode,
  removePromptPair,
  reviewedPromptNode,
  validateWorkflowGraph,
} from '@shared/workflow/graph'
import { useWorkflowStore } from '../../stores/workflow'
import { registerEscapeLayer } from '../../utils/escape-layers'
import { registerPendingSave } from '../../utils/pending-saves'
import { describeThrown } from '../../utils/errors'
import WorkflowNodeCard, { type WorkflowNodeCardData } from './WorkflowNodeCard.vue'
import WorkflowAttemptDialog from './WorkflowAttemptDialog.vue'

const props = defineProps<{ novelId: string }>()
const ui = C().workflow.ui
const config = C().workflow
const message = useMessage()
const store = useWorkflowStore()
const { workflows, runs, activeRun, hasActiveRun, loading, panelOpen, nodeProgress, error: storeError } = storeToRefs(store)

const agents = ref<AgentMeta[]>([])
const selectedWorkflowId = ref<string | null>(null)
const draftWorkflowId = ref<string | null>(null)
const draftGraph = ref<WorkflowGraph | null>(null)
const draftName = ref('')
const draftDescription = ref('')
const selectedNodeId = ref<string | null>(null)
const selectedEdgeId = ref<string | null>(null)
const writesDraft = ref('')
const saveState = ref<'saved' | 'saving' | 'error'>('saved')
const saveError = ref('')
const runInput = ref('')
const historyOpen = ref(false)
const runDialogLoading = ref(false)
const viewedRun = ref<WorkflowRun | null>(null)
const showRunDialog = ref(false)
const attemptDialogShow = ref(false)
const attemptDialogLoading = ref(false)
const attemptDetail = ref<WorkflowAttemptDetail | null>(null)

const flowId = `wf-${Math.random().toString(36).slice(2, 10)}`
const flow = useVueFlow(flowId)
const nodeTypes = { workflow: WorkflowNodeCard } as unknown as NodeTypesObject

let saveTimer: number | undefined
let viewportTimer: number | undefined
let editRevision = 0
let lastSavedRevision = 0
let saveChain: Promise<boolean> = Promise.resolve(true)
let pendingViewport: { workflowId: string; viewport: { x: number; y: number; zoom: number } } | null = null
let unregisterEscape: (() => void) | null = null
let unregisterPendingSave: (() => void) | null = null
let attemptRequestVersion = 0
let runDialogRequestVersion = 0

const selectedWorkflow = computed<WorkflowDefinition | null>(() =>
  workflows.value.find(item => item.id === selectedWorkflowId.value) ?? null)
const selectedNode = computed<WorkflowNode | null>(() => {
  const graph = draftGraph.value
  if (!graph || !selectedNodeId.value) return null
  return graph.nodes.find(node => node.id === selectedNodeId.value) ?? null
})
const selectedEdge = computed<WorkflowEdge | null>(() => {
  const graph = draftGraph.value
  if (!graph || !selectedEdgeId.value) return null
  return graph.edges.find(edge => edge.id === selectedEdgeId.value) ?? null
})
const selectedEdgeFromTitle = computed(() => {
  const edge = selectedEdge.value
  const graph = draftGraph.value
  if (!edge || !graph) return ''
  return graph.nodes.find(node => node.id === edge.from)?.title ?? edge.from
})
const selectedEdgeToTitle = computed(() => {
  const edge = selectedEdge.value
  const graph = draftGraph.value
  if (!edge || !graph) return ''
  return graph.nodes.find(node => node.id === edge.to)?.title ?? edge.to
})
const selectedEdgeLabel = computed(() => {
  const edge = selectedEdge.value
  if (!edge) return ''
  return edge.when === 'always' ? '配套边' : edge.when === 'pass' ? ui.edgePassLabel : ui.edgeFailLabel
})
const activeWorkflowId = computed(() => hasActiveRun.value ? activeRun.value?.workflowId ?? null : null)
const editingLocked = computed(() => activeWorkflowId.value === selectedWorkflowId.value && selectedWorkflowId.value !== null)
const runDisabled = computed(() => !selectedWorkflowId.value || !draftGraph.value || validationErrors.value.length > 0 || hasActiveRun.value || loading.value)
const runForCanvas = computed<WorkflowRun | null>(() => {
  const run = activeRun.value
  if (!run || run.workflowId !== selectedWorkflowId.value) return null
  return run
})
const canvasNodeStates = computed(() => runForCanvas.value?.nodeStates ?? {})
const takenEdgeIds = computed(() => new Set((runForCanvas.value?.transitions ?? []).map(item => item.edgeId).filter((id): id is string => !!id)))

const validationErrors = computed<string[]>(() => {
  const errors: string[] = []
  if (!draftName.value.trim()) errors.push('工作流名称无效')
  if (draftName.value.length > config.nameMaxLength) errors.push('工作流名称过长')
  if (draftDescription.value.length > config.descriptionMaxLength) errors.push('工作流描述过长')
  if (!draftGraph.value) {
    errors.push('请选择或新建一条工作流')
  } else {
    errors.push(...validateWorkflowGraph(draftGraph.value))
  }
  return errors
})

function agentLabel(agentId: string | undefined): string {
  if (!agentId) return '（默认审查代理）'
  return agents.value.find(agent => agent.agentId === agentId)?.label ?? agentId
}

function cloneGraph(graph: WorkflowGraph): WorkflowGraph {
  return JSON.parse(JSON.stringify(graph)) as WorkflowGraph
}

function flowNodeData(node: WorkflowNode): WorkflowNodeCardData {
  const runtime = canvasNodeStates.value[node.id]
  return {
    node,
    agentLabel: agentLabel(node.kind === 'prompt' ? node.agentId : (node.agentId ?? config.defaultReviewerAgentId)),
    entry: draftGraph.value?.entryNodeId === node.id,
    ...(runtime ? { runtime: { status: runtime.status, visits: runtime.visits } } : {}),
    ...(nodeProgress.value[node.id] ? { progress: nodeProgress.value[node.id] } : {}),
    locked: editingLocked.value,
  }
}

const flowNodes = computed<Node[]>(() => {
  const graph = draftGraph.value
  if (!graph) return []
  return graph.nodes.map(node => ({
    id: node.id,
    type: 'workflow',
    position: { x: node.position.x, y: node.position.y },
    data: flowNodeData(node) as unknown as Record<string, unknown>,
    draggable: !editingLocked.value,
    connectable: !editingLocked.value,
    selectable: true,
  }))
})

function edgeColor(when: WorkflowEdgeWhen): string {
  if (when === 'pass') return 'var(--ink-success)'
  if (when === 'fail') return 'var(--ink-error)'
  return 'var(--ink-text-sub)'
}

const flowEdges = computed<Edge[]>(() => {
  const graph = draftGraph.value
  if (!graph) return []
  return graph.edges.map(edge => {
    const taken = takenEdgeIds.value.has(edge.id)
    return {
      id: edge.id,
      source: edge.from,
      target: edge.to,
      sourceHandle: edge.when === 'always' ? 'pair' : edge.when,
      targetHandle: 'in',
      type: 'default',
      ...(edge.when === 'pass' ? { label: ui.edgePassLabel } : edge.when === 'fail' ? { label: ui.edgeFailLabel } : {}),
      markerEnd: MarkerType.ArrowClosed,
      class: `wf-edge wf-edge--${edge.when}${taken ? ' is-taken' : ''}${selectedEdgeId.value === edge.id ? ' is-selected' : ''}`,
      style: {
        stroke: edgeColor(edge.when),
        strokeWidth: taken ? 2.6 : 1.5,
        ...(edge.when === 'fail' ? { strokeDasharray: '6 4' } : {}),
      },
    }
  })
})

const agentOptions = computed(() => agents.value.map(agent => ({ label: agent.label, value: agent.agentId })))
const reviewerOptions = computed(() => [
  { label: `默认（${agentLabel(config.defaultReviewerAgentId)}）`, value: '__default__' },
  ...agentOptions.value,
])

function runStatusText(status: WorkflowRunStatus | undefined): string {
  if (status === 'completed') return ui.runCompleted
  if (status === 'failed') return ui.runFailed
  if (status === 'aborted') return ui.runAborted
  if (status === 'running' || status === 'pending') return ui.runningBadge
  return ''
}

function nodeStatusText(status: string): string {
  if (status === 'running') return ui.statusRunning
  if (status === 'completed') return ui.statusCompleted
  if (status === 'failed') return ui.statusFailed
  if (status === 'aborted') return ui.statusAborted
  return ui.statusPending
}

async function handleSelectWorkflow(workflowId: string): Promise<void> {
  if (workflowId === selectedWorkflowId.value) return
  if (!(await flushSave())) {
    message.warning(`当前工作流未保存：${saveError.value || ui.saveFailed}`)
    return
  }
  await flushViewportSave()
  selectWorkflow(workflowId)
}

function selectWorkflow(workflowId: string): void {
  const workflow = workflows.value.find(item => item.id === workflowId)
  if (!workflow) return
  if (saveTimer !== undefined) { window.clearTimeout(saveTimer); saveTimer = undefined }
  if (viewportTimer !== undefined) { window.clearTimeout(viewportTimer); viewportTimer = undefined }
  pendingViewport = null
  editRevision = 0
  lastSavedRevision = 0
  selectedWorkflowId.value = workflow.id
  draftWorkflowId.value = workflow.id
  draftGraph.value = cloneGraph(workflow.graph)
  draftName.value = workflow.name
  draftDescription.value = workflow.description ?? ''
  selectedNodeId.value = null
  selectedEdgeId.value = null
  saveState.value = 'saved'
  saveError.value = ''
  void nextTick(() => {
    if (workflow.viewport) void flow.setViewport({ ...workflow.viewport })
    else {
      flow.fitView({ padding: 0.2, duration: 0 })
    }
  })
}

function scheduleSave(): void {
  if (!draftGraph.value || editingLocked.value) return
  editRevision += 1
  if (saveTimer !== undefined) window.clearTimeout(saveTimer)
  saveState.value = 'saving'
  saveError.value = ''
  saveTimer = window.setTimeout(() => { void flushSave() }, config.saveDebounceMs)
}

async function flushSave(): Promise<boolean> {
  if (saveTimer !== undefined) {
    window.clearTimeout(saveTimer)
    saveTimer = undefined
  }
  if (!draftWorkflowId.value || !draftGraph.value) return true
  if (editingLocked.value) return true
  for (;;) {
    const revision = editRevision
    if (revision <= lastSavedRevision) return true
    if (validationErrors.value.length > 0) {
      saveState.value = 'error'
      saveError.value = validationErrors.value[0] ?? ''
      return false
    }
    const workflowId = draftWorkflowId.value
    const graph = draftGraph.value
    if (!workflowId || !graph) return true
    const payload = {
      name: draftName.value.trim(),
      description: draftDescription.value,
      graph: cloneGraph(graph),
    }
    saveState.value = 'saving'
    const task = saveChain.then(async (): Promise<boolean> => {
      if (revision <= lastSavedRevision) return true
      try {
        await store.updateWorkflow(props.novelId, workflowId, payload)
        if (draftWorkflowId.value === workflowId) lastSavedRevision = Math.max(lastSavedRevision, revision)
        if (revision === editRevision && draftWorkflowId.value === workflowId) {
          saveState.value = 'saved'
          saveError.value = ''
        }
        return true
      } catch (err) {
        if (revision === editRevision) {
          saveState.value = 'error'
          saveError.value = describeThrown(err, ui.saveFailed)
        }
        return false
      }
    })
    saveChain = task.catch(() => false)
    if (!(await task)) return false
  }
}

function scheduleViewportSave(): void {
  const workflowId = draftWorkflowId.value
  const viewport = flow.viewport?.value
  if (!workflowId || !viewport) return
  pendingViewport = { workflowId, viewport: { x: viewport.x, y: viewport.y, zoom: viewport.zoom } }
  if (viewportTimer !== undefined) window.clearTimeout(viewportTimer)
  viewportTimer = window.setTimeout(() => {
    viewportTimer = undefined
    void flushViewportSave()
  }, config.saveDebounceMs)
}

async function flushViewportSave(): Promise<void> {
  if (viewportTimer !== undefined) {
    window.clearTimeout(viewportTimer)
    viewportTimer = undefined
  }
  const pending = pendingViewport
  pendingViewport = null
  if (!pending) return
  try {
    await store.updateWorkflow(props.novelId, pending.workflowId, { viewport: pending.viewport })
  } catch (err) {
    console.warn('[workflow] 视口保存失败，保留当前编辑内容:', err)
  }
}

function handleMoveEnd(): void {
  scheduleViewportSave()
}

function handleNodeDragStop(event: NodeDragEvent): void {
  if (!draftGraph.value || editingLocked.value) return
  const node = draftGraph.value.nodes.find(item => item.id === event.node.id)
  if (!node) return
  node.position = { x: event.node.position.x, y: event.node.position.y }
  scheduleSave()
}

function handleNodeClick(event: NodeMouseEvent): void {
  selectedNodeId.value = event.node.id
  selectedEdgeId.value = null
}

function handleEdgeClick(event: EdgeMouseEvent): void {
  selectedEdgeId.value = event.edge.id
  selectedNodeId.value = null
}

function clearSelection(): void {
  selectedNodeId.value = null
  selectedEdgeId.value = null
}

function handleConnect(connection: Connection): void {
  const graph = draftGraph.value
  if (!graph || editingLocked.value) return
  const source = graph.nodes.find(node => node.id === connection.source)
  const target = graph.nodes.find(node => node.id === connection.target)
  if (!source || !target) return
  if (connection.sourceHandle === 'pair') {
    if (source.kind !== 'prompt' || target.kind !== 'review') {
      message.warning('执行节点只能连接到审查节点')
      return
    }
    const existing = graph.edges.find(edge => edge.from === source.id && edge.when === 'always')
    if (existing?.to === target.id) return
    const targetIncoming = graph.edges.find(edge => edge.to === target.id && edge.when === 'always')
    if (targetIncoming && targetIncoming.from !== source.id) {
      message.warning('该审查节点已配对其它执行节点')
      return
    }
    if (existing) graph.edges = graph.edges.filter(edge => edge.id !== existing.id)
    graph.edges = [...graph.edges, { id: newWorkflowUid('e'), from: source.id, to: target.id, when: 'always' }]
  } else {
    const when: 'pass' | 'fail' | null = connection.sourceHandle === 'pass' ? 'pass' : connection.sourceHandle === 'fail' ? 'fail' : null
    if (!when || source.kind !== 'review' || target.kind !== 'prompt') {
      message.warning(ui.connectHint)
      return
    }
    graph.edges = graph.edges.filter(edge => !(edge.from === source.id && edge.when === when))
    graph.edges = [...graph.edges, { id: newWorkflowUid('e'), from: source.id, to: target.id, when }]
  }
  scheduleSave()
}

function addNode(): void {
  const graph = draftGraph.value
  if (!graph || editingLocked.value) return
  const promptCount = graph.nodes.filter(node => node.kind === 'prompt').length
  const number = promptCount + 1
  const selected = selectedNode.value
  let tailReviewId: string | undefined
  if (selected) {
    if (selected.kind === 'review') tailReviewId = selected.id
    else tailReviewId = pairedReviewNode(graph, selected.id)?.id
  }
  if (!tailReviewId) {
    const openReview = graph.nodes.find(node =>
      node.kind === 'review' && !graph.edges.some(edge => edge.from === node.id && edge.when === 'pass'))
    tailReviewId = openReview?.id
  }
  const maxX = graph.nodes.reduce((max, node) => Math.max(max, node.position.x), 0)
  const result = appendPromptPair(graph, {
    title: ui.defaultNextPromptTitle.replace('{n}', String(number)),
    instruction: ui.defaultNextPromptInstruction,
    agentId: config.defaultAgentId,
    criteria: ui.defaultReviewCriteria,
    reviewerAgentId: config.defaultReviewerAgentId,
    position: { x: maxX + 300, y: 160 },
    ...(tailReviewId ? { tailReviewId } : {}),
  })
  draftGraph.value = result.graph
  selectedNodeId.value = result.promptId
  selectedEdgeId.value = null
  scheduleSave()
}

function deleteSelectedNode(): void {
  const graph = draftGraph.value
  const node = selectedNode.value
  if (!graph || !node || editingLocked.value) return
  const promptCount = graph.nodes.filter(item => item.kind === 'prompt').length
  if (promptCount <= 1) {
    message.warning('工作流至少需要保留一个执行节点')
    return
  }
  const promptId = node.kind === 'prompt' ? node.id : reviewedPromptNode(graph, node.id)?.id
  if (!promptId) return
  draftGraph.value = removePromptPair(graph, promptId)
  selectedNodeId.value = null
  selectedEdgeId.value = null
  scheduleSave()
}

function deleteSelectedEdge(): void {
  const graph = draftGraph.value
  if (!graph || !selectedEdgeId.value || editingLocked.value) return
  graph.edges = graph.edges.filter(edge => edge.id !== selectedEdgeId.value)
  selectedEdgeId.value = null
  scheduleSave()
}

function patchNode(patch: Record<string, unknown>): void {
  const node = selectedNode.value
  if (!node || editingLocked.value) return
  Object.assign(node, patch)
  scheduleSave()
}

function setEntry(): void {
  const node = selectedNode.value
  if (!node || node.kind !== 'prompt' || !draftGraph.value || editingLocked.value) return
  draftGraph.value.entryNodeId = node.id
  scheduleSave()
}

function updatePromptTitle(title: string): void {
  patchNode({ title })
}
function updatePromptInstruction(instruction: string): void {
  patchNode({ instruction })
}
function updatePromptAgent(agentId: string): void {
  patchNode({ agentId })
}
function updatePromptOutputMode(mode: 'write' | 'readonly'): void {
  const node = selectedNode.value
  if (!node || node.kind !== 'prompt') return
  if (mode === 'readonly') {
    writesDraft.value = ''
    patchNode({ outputMode: 'readonly', writes: [] })
  } else {
    writesDraft.value = node.writes.join('\n')
    patchNode({ outputMode: 'write', writes: node.writes.length > 0 ? node.writes : [] })
  }
}
function updatePromptWrites(text: string): void {
  // 保留输入框原始文本（含末尾换行与空行），只在落盘字段里裁剪为有效路径行
  writesDraft.value = text
  const writes = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  patchNode({ writes })
}
function updatePromptMaxVisits(value: number | null): void {
  patchNode({ maxVisits: value === null || value === undefined ? undefined : value })
}
function updateReviewCriteria(criteria: string): void {
  patchNode({ criteria })
}
function updateReviewAgent(value: string | null): void {
  patchNode({ agentId: value === null || value === '__default__' ? undefined : value })
}

function autoLayout(): void {
  const graph = draftGraph.value
  if (!graph || editingLocked.value) return
  let index = 0
  const placed = new Set<string>()
  for (const node of graph.nodes) {
    if (node.kind !== 'prompt' || placed.has(node.id)) continue
    const review = pairedReviewNode(graph, node.id)
    node.position = { x: 80 + index * 560, y: 160 }
    placed.add(node.id)
    if (review) {
      review.position = { x: 80 + index * 560 + 280, y: 160 }
      placed.add(review.id)
    }
    index += 1
  }
  let extra = index
  for (const node of graph.nodes) {
    if (placed.has(node.id)) continue
    node.position = { x: 80 + extra * 280, y: 460 }
    extra += 1
  }
  scheduleSave()
  void nextTick(() => flow.fitView({ padding: 0.2, duration: 150 }))
}

async function handleCreateWorkflow(): Promise<void> {
  if (!(await flushSave())) {
    message.warning(`当前工作流未保存：${saveError.value || ui.saveFailed}`)
    return
  }
  await flushViewportSave()
  try {
    const workflow = await store.createWorkflow(props.novelId, ui.newWorkflowName)
    selectWorkflow(workflow.id)
    message.success(ui.newWorkflowCreated.replace('{name}', workflow.name))
  } catch (err) {
    message.error(describeThrown(err, '新建工作流失败'))
  }
}

async function handleDeleteWorkflow(): Promise<void> {
  const workflow = selectedWorkflow.value
  if (!workflow) return
  if (saveTimer !== undefined) { window.clearTimeout(saveTimer); saveTimer = undefined }
  if (viewportTimer !== undefined) { window.clearTimeout(viewportTimer); viewportTimer = undefined }
  pendingViewport = null
  await saveChain
  try {
    await store.deleteWorkflow(props.novelId, workflow.id)
    message.success(ui.workflowDeleted)
    editRevision = 0
    lastSavedRevision = 0
    selectedWorkflowId.value = null
    draftWorkflowId.value = null
    draftGraph.value = null
    if (workflows.value.length > 0) selectWorkflow(workflows.value[0]!.id)
  } catch (err) {
    message.error(describeThrown(err, '删除工作流失败'))
  }
}

async function handleDeleteWorkflowConfirm(): Promise<void> {
  await handleDeleteWorkflow()
}

async function handleRun(): Promise<void> {
  if (!selectedWorkflowId.value || runDisabled.value) return
  try {
    if (!(await flushSave())) {
      message.warning(`当前工作流未保存：${saveError.value || ui.saveFailed}`)
      return
    }
    await flushViewportSave()
    if (validationErrors.value.length > 0) return
    const runId = await store.runWorkflow(props.novelId, selectedWorkflowId.value, runInput.value)
    message.success(`已启动工作流运行（${runId}）`)
  } catch (err) {
    message.error(describeThrown(err, '启动运行失败'))
  }
}

async function handleAbort(): Promise<void> {
  const run = activeRun.value
  if (!run) return
  try {
    await store.abortRun(props.novelId, run.runId)
  } catch (err) {
    message.error(describeThrown(err, '中止失败'))
  }
}

async function openAttempt(runId: string, nodeId: string, visit: number, attempt: number): Promise<void> {
  const version = ++attemptRequestVersion
  attemptDialogShow.value = true
  attemptDialogLoading.value = true
  attemptDetail.value = null
  try {
    const detail = await store.loadAttemptDetail(props.novelId, runId, nodeId, visit, attempt)
    if (version !== attemptRequestVersion) return
    attemptDetail.value = detail
  } catch (err) {
    if (version === attemptRequestVersion) message.error(describeThrown(err, '尝试详情加载失败'))
  } finally {
    if (version === attemptRequestVersion) attemptDialogLoading.value = false
  }
}

async function openRunDialog(runId: string): Promise<void> {
  const version = ++runDialogRequestVersion
  showRunDialog.value = true
  runDialogLoading.value = true
  viewedRun.value = store.findRun(runId)
  try {
    const result = await window.inkmind.workflow.runDetail({ novelId: props.novelId, runId })
    if (version !== runDialogRequestVersion) return
    if (result.run) viewedRun.value = result.run
  } catch (err) {
    if (version === runDialogRequestVersion) message.error(describeThrown(err, '运行详情加载失败'))
  } finally {
    if (version === runDialogRequestVersion) runDialogLoading.value = false
  }
}

function zoomBy(factor: number): void {
  const zoom = (flow.viewport?.value?.zoom ?? 1) * factor
  void flow.zoomTo(Math.min(2, Math.max(0.25, zoom)), { duration: 120 })
}
function fitCanvas(): void {
  void flow.fitView({ padding: 0.2, duration: 150 })
}
function resetZoom(): void {
  void flow.zoomTo(1, { duration: 120 })
}

function formatTime(value: string | undefined): string {
  if (!value) return ''
  const date = new Date(value)
  return Number.isNaN(date.valueOf()) ? value : date.toLocaleString('zh-CN')
}

async function loadAgents(): Promise<void> {
  try {
    const result = await window.inkmind.agent.list()
    agents.value = result.agents
  } catch {
    agents.value = []
  }
}

function openHistory(): void {
  historyOpen.value = !historyOpen.value
  if (historyOpen.value) void store.loadRuns(props.novelId)
}

watch(panelOpen, open => {
  if (open) {
    if (workflows.value.length > 0 && (!selectedWorkflowId.value || !workflows.value.some(item => item.id === selectedWorkflowId.value))) {
      selectWorkflow(workflows.value[0]!.id)
    } else if (selectedWorkflowId.value && draftWorkflowId.value !== selectedWorkflowId.value) {
      selectWorkflow(selectedWorkflowId.value)
    }
    void loadAgents()
  } else {
    void flushSave()
    void flushViewportSave()
  }
})

watch(() => selectedNode.value, node => {
  writesDraft.value = node?.kind === 'prompt' ? node.writes.join('\n') : ''
})

watch(() => workflows.value, list => {
  if (!panelOpen.value) return
  if (selectedWorkflowId.value && !list.some(item => item.id === selectedWorkflowId.value)) {
    selectedWorkflowId.value = null
    draftWorkflowId.value = null
    draftGraph.value = null
    if (list.length > 0) selectWorkflow(list[0]!.id)
  } else if (!selectedWorkflowId.value && list.length > 0) {
    selectWorkflow(list[0]!.id)
  }
})

onMounted(() => {
  void loadAgents()
  if (panelOpen.value) {
    if (!selectedWorkflowId.value && workflows.value.length > 0) selectWorkflow(workflows.value[0]!.id)
  }
  unregisterEscape = registerEscapeLayer(() => {
    if (!panelOpen.value) return false
    if (attemptDialogShow.value || showRunDialog.value) return false
    void flushSave()
    void flushViewportSave()
    store.setPanelOpen(false)
    return true
  })
  unregisterPendingSave = registerPendingSave({
    hasPending: () => saveTimer !== undefined
      || editRevision > lastSavedRevision
      || saveState.value === 'saving'
      || viewportTimer !== undefined
      || pendingViewport !== null,
    flush: async () => {
      const saved = await flushSave()
      await flushViewportSave()
      return saved
    },
  })
})

onUnmounted(() => {
  unregisterPendingSave?.()
  unregisterPendingSave = null
  void flushSave()
  void flushViewportSave()
  unregisterEscape?.()
})
</script>

<template>
  <Transition name="wf-studio">
    <section v-if="panelOpen" class="wf-studio" role="dialog" :aria-label="ui.studioTitle" data-testid="workflow-studio">
      <header class="wf-studio-header">
        <div class="wf-studio-title">{{ ui.studioTitle }}</div>
        <div class="wf-studio-meta-line">
          <NInput
            v-if="draftGraph"
            :value="draftName"
            size="small"
            class="wf-name-input"
            :placeholder="ui.workflowNamePlaceholder"
            :disabled="editingLocked"
            @update:value="value => { draftName = value; scheduleSave() }"
          />
          <span class="wf-save-state" :class="`is-${saveState}`" data-testid="workflow-save-state">
            {{ saveState === 'saving' ? ui.savePending : saveState === 'error' ? (saveError || ui.saveFailed) : ui.saved }}
          </span>
        </div>
        <div class="wf-studio-header-spacer" />
        <NButton size="small" quaternary data-testid="workflow-add-node" :disabled="!selectedWorkflowId || editingLocked" @click="addNode">{{ ui.addPromptPair }}</NButton>
        <NButton size="small" quaternary data-testid="workflow-auto-layout" :disabled="!selectedWorkflowId || editingLocked" @click="autoLayout">{{ ui.autoLayout }}</NButton>
        <NButton size="small" quaternary data-testid="workflow-open-history" @click="openHistory">{{ ui.openHistory }} ({{ runs.length }})</NButton>
        <NButton size="small" quaternary aria-label="关闭工作流画布" @click="store.setPanelOpen(false)">✕</NButton>
      </header>

      <div class="wf-studio-body">
        <aside class="wf-side wf-side-left">
          <div class="wf-side-head">
            <span>{{ ui.workflowListTitle }}</span>
            <NButton size="tiny" type="primary" secondary data-testid="workflow-create" @click="handleCreateWorkflow">{{ ui.newWorkflow }}</NButton>
          </div>
          <div v-if="loading" class="wf-side-empty"><NSpin size="small" /></div>
          <div v-else-if="workflows.length === 0" class="wf-side-empty">
            <p>{{ ui.emptyWorkflowList }}</p>
            <p class="wf-hint">{{ ui.emptyWorkflowListHint }}</p>
          </div>
          <ul v-else class="wf-workflow-list">
            <li v-for="workflow in workflows" :key="workflow.id">
              <button
                type="button"
                class="wf-workflow-item"
                data-testid="workflow-item"
                :data-workflow-id="workflow.id"
                :class="{ active: workflow.id === selectedWorkflowId }"
                @click="handleSelectWorkflow(workflow.id)"
              >
                <span class="wf-workflow-name">{{ workflow.name }}</span>
                <span v-if="activeRun?.workflowId === workflow.id && !['completed', 'failed', 'aborted'].includes(activeRun.status)" class="wf-workflow-running">{{ ui.runningBadge }}</span>
              </button>
            </li>
          </ul>
          <NAlert v-if="storeError" type="error" size="small" class="wf-side-alert">{{ storeError }}</NAlert>
          <div v-if="historyOpen" class="wf-history-list">
            <div class="wf-side-head"><span>{{ ui.runHistoryTitle }}</span></div>
            <p v-if="runs.length === 0" class="wf-hint">{{ ui.noRuns }}</p>
            <button
              v-for="run in runs"
              :key="run.runId"
              type="button"
              class="wf-history-item"
              data-testid="workflow-run-item"
              @click="openRunDialog(run.runId)"
            >
              <span>{{ run.workflowName }}</span>
              <span class="wf-history-sub">{{ runStatusText(run.status) }} · {{ formatTime(run.startedAt) }}</span>
            </button>
          </div>
        </aside>

        <main class="wf-main">
          <div class="wf-toolbar">
            <div class="wf-toolbar-group">
              <NButton size="tiny" quaternary :aria-label="ui.zoomOut" @click="zoomBy(1 / 1.2)">−</NButton>
              <NButton size="tiny" quaternary :aria-label="ui.zoomFit" @click="fitCanvas">{{ ui.zoomFit }}</NButton>
              <NButton size="tiny" quaternary :aria-label="ui.zoomIn" @click="zoomBy(1.2)">＋</NButton>
              <NButton size="tiny" quaternary @click="resetZoom">{{ ui.resetZoom }}</NButton>
            </div>
            <div class="wf-toolbar-group wf-run-bar">
              <NInput
                v-model:value="runInput"
                size="tiny"
                data-testid="workflow-run-input"
                :placeholder="ui.runInputPlaceholder"
                :disabled="hasActiveRun"
                style="max-width: 280px"
              />
              <NButton size="tiny" type="primary" data-testid="workflow-run" :disabled="runDisabled" @click="handleRun">{{ ui.runButton }}</NButton>
              <NPopconfirm v-if="hasActiveRun" @positive-click="handleAbort">
                <template #trigger>
                  <NButton size="tiny" type="error" secondary data-testid="workflow-abort">{{ ui.abortButton }}</NButton>
                </template>
                确定中止当前工作流运行吗？已完成的节点结果不会回滚。
              </NPopconfirm>
              <span v-if="hasActiveRun" class="wf-running-hint">{{ ui.runningBadge }}</span>
            </div>
          </div>
          <div class="wf-canvas">
            <VueFlow
              v-if="draftGraph"
              :id="flowId"
              :nodes="flowNodes"
              :edges="flowEdges"
              :node-types="nodeTypes"
              :min-zoom="0.2"
              :max-zoom="2"
              :nodes-draggable="!editingLocked"
              :nodes-connectable="!editingLocked"
              :edges-updatable="false"
              :delete-key-code="null"
              fit-view-on-init
              @connect="handleConnect"
              @node-click="handleNodeClick"
              @edge-click="handleEdgeClick"
              @pane-click="clearSelection"
              @node-drag-stop="handleNodeDragStop"
              @move-end="handleMoveEnd"
            />
            <div v-else class="wf-canvas-empty">
              <p>{{ ui.emptyWorkflowList }}</p>
              <NButton type="primary" @click="handleCreateWorkflow">{{ ui.newWorkflow }}</NButton>
            </div>
          </div>
          <div v-if="draftGraph" class="wf-canvas-foot">
            <span>{{ ui.connectHint }}</span>
            <span v-if="runForCanvas" class="wf-canvas-run-status">
              {{ runStatusText(runForCanvas.status) }}<template v-if="runForCanvas.terminalReason">：{{ runForCanvas.terminalReason }}</template>
            </span>
          </div>
        </main>

        <aside class="wf-side wf-side-right">
          <template v-if="draftGraph">
            <section class="wf-panel-section">
              <h3>{{ ui.workflowListTitle }}</h3>
              <label class="wf-field">
                <span>{{ ui.titleLabel }}</span>
                <NInput
                  :value="draftName"
                  size="small"
                  data-testid="workflow-title-input"
                  :disabled="editingLocked"
                  @update:value="value => { draftName = value; scheduleSave() }"
                />
              </label>
              <label class="wf-field">
                <span>{{ ui.workflowDescriptionPlaceholder }}</span>
                <NInput
                  :value="draftDescription"
                  type="textarea"
                  size="small"
                  :autosize="{ minRows: 2, maxRows: 4 }"
                  :disabled="editingLocked"
                  @update:value="value => { draftDescription = value; scheduleSave() }"
                />
              </label>
              <NPopconfirm @positive-click="handleDeleteWorkflowConfirm">
                <template #trigger>
                  <NButton size="tiny" type="error" secondary :disabled="editingLocked">{{ ui.deleteWorkflow }}</NButton>
                </template>
                {{ ui.deleteWorkflowConfirm.replace('{name}', draftName) }}
              </NPopconfirm>
            </section>

            <section class="wf-panel-section">
              <h3>{{ ui.propertiesTitle }}</h3>
              <p v-if="!selectedNode && !selectedEdge" class="wf-hint">{{ ui.selectNodeHint }}</p>
              <template v-if="selectedNode">
                <div class="wf-node-badge">
                  {{ selectedNode.kind === 'prompt' ? ui.promptKindLabel : ui.reviewKindLabel }}
                  <NTag v-if="selectedNode.kind === 'prompt' && draftGraph.entryNodeId === selectedNode.id" size="tiny" type="info">{{ ui.entryBadge }}</NTag>
                </div>
                <label class="wf-field">
                  <span>{{ ui.titleLabel }}</span>
                  <NInput
                    :value="selectedNode.title"
                    size="small"
                    data-testid="workflow-node-title-input"
                    :disabled="editingLocked"
                    @update:value="updatePromptTitle"
                  />
                </label>
                <template v-if="selectedNode.kind === 'prompt'">
                  <label class="wf-field">
                    <span>{{ ui.instructionLabel }}</span>
                    <NInput
                      :value="(selectedNode as WorkflowPromptNode).instruction"
                      type="textarea"
                      size="small"
                      data-testid="workflow-node-instruction-input"
                      :autosize="{ minRows: 4, maxRows: 10 }"
                      :placeholder="ui.instructionPlaceholder"
                      :disabled="editingLocked"
                      @update:value="updatePromptInstruction"
                    />
                  </label>
                  <label class="wf-field">
                    <span>{{ ui.agentLabel }}</span>
                    <NSelect
                      :value="(selectedNode as WorkflowPromptNode).agentId"
                      size="small"
                      :options="agentOptions"
                      :placeholder="ui.agentPlaceholder"
                      :disabled="editingLocked"
                      @update:value="updatePromptAgent"
                    />
                  </label>
                  <label class="wf-field">
                    <span>{{ ui.outputModeLabel }}</span>
                    <NSelect
                      :value="(selectedNode as WorkflowPromptNode).outputMode"
                      size="small"
                      :disabled="editingLocked"
                      :options="[{ label: ui.outputReadonly, value: 'readonly' }, { label: ui.outputWrite, value: 'write' }]"
                      @update:value="(value: 'write' | 'readonly') => updatePromptOutputMode(value)"
                    />
                  </label>
                  <label v-if="(selectedNode as WorkflowPromptNode).outputMode === 'write'" class="wf-field">
                    <span>{{ ui.writesLabel }}</span>
                    <NInput
                      :value="writesDraft"
                      type="textarea"
                      size="small"
                      :autosize="{ minRows: 3, maxRows: 8 }"
                      :placeholder="ui.writesPlaceholder"
                      :disabled="editingLocked"
                      @update:value="updatePromptWrites"
                    />
                  </label>
                  <label class="wf-field">
                    <span>{{ ui.maxVisitsLabel }}</span>
                    <NInputNumber
                      :value="(selectedNode as WorkflowPromptNode).maxVisits ?? null"
                      size="small"
                      :min="1"
                      :max="config.maxVisitsLimit"
                      :placeholder="String(config.defaultMaxVisits)"
                      :disabled="editingLocked"
                      @update:value="updatePromptMaxVisits"
                    />
                    <span class="wf-hint">{{ ui.maxVisitsHint.replace('{default}', String(config.defaultMaxVisits)) }}</span>
                  </label>
                  <div class="wf-node-actions">
                    <NButton v-if="draftGraph.entryNodeId !== selectedNode.id" size="tiny" secondary :disabled="editingLocked" @click="setEntry">{{ ui.entryBadge }}</NButton>
                    <NPopconfirm @positive-click="deleteSelectedNode">
                      <template #trigger>
                        <NButton size="tiny" type="error" secondary data-testid="workflow-delete-node" :disabled="editingLocked">{{ ui.deleteNode }}</NButton>
                      </template>
                      删除该执行节点及其配对的审查节点？删除后可重新保存工作流恢复。
                    </NPopconfirm>
                  </div>
                </template>
                <template v-else>
                  <label class="wf-field">
                    <span>{{ ui.criteriaLabel }}</span>
                    <NInput
                      :value="(selectedNode as WorkflowReviewNode).criteria"
                      type="textarea"
                      size="small"
                      data-testid="workflow-review-criteria-input"
                      :autosize="{ minRows: 4, maxRows: 10 }"
                      :placeholder="ui.criteriaPlaceholder"
                      :disabled="editingLocked"
                      @update:value="updateReviewCriteria"
                    />
                  </label>
                  <label class="wf-field">
                    <span>{{ ui.reviewerAgentLabel }}</span>
                    <NSelect
                      :value="(selectedNode as WorkflowReviewNode).agentId ?? '__default__'"
                      size="small"
                      :options="reviewerOptions"
                      :disabled="editingLocked"
                      @update:value="updateReviewAgent"
                    />
                  </label>
                  <div class="wf-node-actions">
                    <NPopconfirm @positive-click="deleteSelectedNode">
                      <template #trigger>
                        <NButton size="tiny" type="error" secondary :disabled="editingLocked">{{ ui.deleteNode }}</NButton>
                      </template>
                      删除该审查节点后，关联的执行节点可重新连接其它审查节点。确定删除吗？
                    </NPopconfirm>
                  </div>
                </template>
              </template>
              <template v-else-if="selectedEdge">
                <p class="wf-hint">{{ selectedEdgeLabel }}：{{ selectedEdgeFromTitle }} → {{ selectedEdgeToTitle }}</p>
                <NPopconfirm @positive-click="deleteSelectedEdge">
                  <template #trigger>
                    <NButton size="tiny" type="error" secondary :disabled="editingLocked">删除连线</NButton>
                  </template>
                  确定删除这条连线吗？
                </NPopconfirm>
              </template>
            </section>

            <section class="wf-panel-section wf-validation" data-testid="workflow-validation">
              <h3>{{ ui.validationTitle }}</h3>
              <p v-if="validationErrors.length === 0" class="wf-valid-ok">{{ ui.validationOk }}</p>
              <ul v-else class="wf-validation-list">
                <li v-for="(issue, index) in validationErrors" :key="index">{{ issue }}</li>
              </ul>
            </section>
          </template>
          <div v-else class="wf-side-empty">
            <p>{{ ui.emptyWorkflowList }}</p>
          </div>
        </aside>
      </div>

      <NModal
        :show="showRunDialog"
        preset="card"
        :title="ui.runHistoryTitle"
        style="width: min(760px, 92vw)"
        :bordered="false"
        @update:show="value => { showRunDialog = value }"
      >
        <div v-if="runDialogLoading" class="wf-dialog-loading"><NSpin size="small" /></div>
        <div v-else-if="!viewedRun" class="wf-hint">{{ ui.noRuns }}</div>
        <div v-else class="wf-run-detail">
          <div class="wf-run-detail-head">
            <strong>{{ viewedRun.workflowName }}</strong>
            <NTag size="small" :type="viewedRun.status === 'completed' ? 'success' : viewedRun.status === 'failed' ? 'error' : 'default'">
              {{ runStatusText(viewedRun.status) }}
            </NTag>
            <span>{{ viewedRun.runId }}</span>
          </div>
          <p v-if="viewedRun.terminalReason" class="wf-hint">{{ viewedRun.terminalReason }}</p>
          <div v-for="state in Object.values(viewedRun.nodeStates)" :key="state.nodeId" class="wf-run-node">
            <div class="wf-run-node-title">
              <span>{{ state.title }}</span>
              <NTag size="tiny">{{ nodeStatusText(state.status) }}</NTag>
            </div>
            <div v-for="visit in state.visits" :key="visit.visit" class="wf-run-visit">
              <span>{{ ui.visitLabel.replace('{visit}', String(visit.visit)) }} · {{ nodeStatusText(visit.status) }}</span>
              <span v-if="visit.verdict" :class="visit.verdict.pass ? 'wf-pass' : 'wf-fail'">
                {{ visit.verdict.pass ? ui.verdictPass : ui.verdictFail }}
              </span>
              <span v-if="visit.error" class="wf-fail">{{ visit.error }}</span>
              <div class="wf-run-attempts">
                <NButton
                  v-for="attempt in visit.attempts"
                  :key="attempt.attempt"
                  size="tiny"
                  quaternary
                  @click="openAttempt(viewedRun!.runId, state.nodeId, visit.visit, attempt.attempt)"
                >
                  {{ ui.attemptLabel.replace('{attempt}', String(attempt.attempt)) }} · {{ nodeStatusText(attempt.status) }}
                </NButton>
              </div>
            </div>
          </div>
        </div>
      </NModal>

      <WorkflowAttemptDialog
        v-model:show="attemptDialogShow"
        :attempt="attemptDetail"
        :loading="attemptDialogLoading"
      />
    </section>
  </Transition>
</template>

<style scoped>
.wf-studio {
  position: fixed;
  inset: 0;
  z-index: var(--ink-z-blocking);
  display: flex;
  flex-direction: column;
  background: var(--ink-bg);
  color: var(--ink-text);
}
.wf-studio-header {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--ink-border);
  background: var(--ink-panel);
}
.wf-studio-title { font-size: 14px; font-weight: 700; white-space: nowrap; }
.wf-studio-meta-line { display: flex; align-items: center; gap: 8px; min-width: 0; }
.wf-name-input { width: 220px; }
.wf-save-state { font-size: 11px; color: var(--ink-text-sub); white-space: nowrap; }
.wf-save-state.is-error { color: var(--ink-error); }
.wf-studio-header-spacer { flex: 1; }
.wf-studio-body { flex: 1; min-height: 0; display: flex; }
.wf-side { width: 260px; flex-shrink: 0; border-right: 1px solid var(--ink-border); background: var(--ink-panel); padding: 12px; overflow: auto; }
.wf-side-right { width: 320px; border-right: none; border-left: 1px solid var(--ink-border); }
.wf-side-head { display: flex; align-items: center; justify-content: space-between; font-size: 12px; font-weight: 600; margin-bottom: 8px; }
.wf-side-empty { padding: 20px 8px; color: var(--ink-text-sub); font-size: 12px; text-align: center; }
.wf-hint { font-size: 11px; color: var(--ink-text-sub); line-height: 1.5; margin: 4px 0; }
.wf-workflow-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
.wf-workflow-item { width: 100%; border: 1px solid transparent; background: transparent; border-radius: var(--ink-radius-sm); padding: 7px 9px; display: flex; align-items: center; justify-content: space-between; gap: 6px; cursor: pointer; text-align: left; font-size: 12px; color: var(--ink-text); }
.wf-workflow-item:hover { background: var(--ink-surface-hover); }
.wf-workflow-item.active { background: var(--ink-accent-soft); border-color: var(--ink-accent-line); color: var(--ink-accent); }
.wf-workflow-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wf-workflow-running { font-size: 10px; color: var(--ink-warning); white-space: nowrap; }
.wf-side-alert { margin-top: 8px; }
.wf-main { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.wf-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 8px 12px; border-bottom: 1px solid var(--ink-border); background: var(--ink-panel); }
.wf-toolbar-group { display: flex; align-items: center; gap: 6px; }
.wf-run-bar { flex-wrap: wrap; }
.wf-running-hint { font-size: 11px; color: var(--ink-warning); }
.wf-canvas { flex: 1; min-height: 0; position: relative; background: var(--ink-bg-sub); }
.wf-canvas :deep(.vue-flow) { width: 100%; height: 100%; }
.wf-canvas-empty { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; color: var(--ink-text-sub); }
.wf-canvas-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 6px 12px; border-top: 1px solid var(--ink-border); background: var(--ink-panel); font-size: 11px; color: var(--ink-text-sub); }
.wf-canvas-run-status { color: var(--ink-accent); }
.wf-panel-section { padding-bottom: 12px; margin-bottom: 12px; border-bottom: 1px solid var(--ink-border-light); }
.wf-panel-section h3 { margin: 0 0 8px; font-size: 12px; font-weight: 600; }
.wf-field { display: flex; flex-direction: column; gap: 4px; margin-bottom: 10px; font-size: 11px; color: var(--ink-text-sub); }
.wf-node-badge { display: flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 600; margin-bottom: 10px; }
.wf-node-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.wf-validation-list { margin: 0; padding-left: 16px; font-size: 11px; color: var(--ink-error); line-height: 1.6; }
.wf-valid-ok { margin: 0; font-size: 11px; color: var(--ink-success); }
.wf-history-list { margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--ink-border-light); }
.wf-history-item { width: 100%; display: flex; flex-direction: column; align-items: flex-start; gap: 2px; padding: 6px 8px; margin-bottom: 4px; border: 1px solid transparent; border-radius: var(--ink-radius-sm); background: transparent; cursor: pointer; font-size: 12px; color: var(--ink-text); text-align: left; }
.wf-history-item:hover { background: var(--ink-surface-hover); }
.wf-history-sub { font-size: 10px; color: var(--ink-text-sub); }
.wf-dialog-loading { display: flex; justify-content: center; padding: 20px; }
.wf-run-detail { display: flex; flex-direction: column; gap: 10px; max-height: 64vh; overflow: auto; font-size: 12px; }
.wf-run-detail-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.wf-run-node { border: 1px solid var(--ink-border-light); border-radius: var(--ink-radius-sm); padding: 8px; }
.wf-run-node-title { display: flex; align-items: center; gap: 8px; font-weight: 600; margin-bottom: 6px; }
.wf-run-visit { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 4px 0; border-top: 1px dashed var(--ink-border-light); font-size: 11px; }
.wf-run-attempts { display: flex; flex-wrap: wrap; gap: 4px; width: 100%; }
.wf-pass { color: var(--ink-success); }
.wf-fail { color: var(--ink-error); }
@media (max-width: 1100px) {
  .wf-studio-header { padding: 8px 10px; gap: 6px; flex-wrap: wrap; }
  .wf-name-input { width: 160px; }
  .wf-side { width: 210px; padding: 8px; }
  .wf-side-right { width: 250px; }
}
.wf-studio-enter-active, .wf-studio-leave-active { transition: opacity var(--ink-duration-fast) var(--ink-ease-out); }
.wf-studio-enter-from, .wf-studio-leave-to { opacity: 0; }
</style>

