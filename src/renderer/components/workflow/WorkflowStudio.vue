<script setup lang="ts">
import { shortcut } from '@renderer/utils/shortcut'
// 工作流画布工作台：工作流列表 + 可拖拽节点库 + 自由连线画布 + 属性/校验面板
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import {
  NAlert,
  NButton,
  NCheckbox,
  NInput,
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
  WorkflowParameter,
  WorkflowPromptNode,
  WorkflowDecisionNode,
  WorkflowRun,
  WorkflowRunStatus,
} from '@shared/types/workflow'
import type { WorkKind } from '@shared/work-kind'
import { C } from '@shared/app-config'
import {
  autoLayoutWorkflowGraph,
  cloneWorkflowNode,
  newWorkflowUid,
  parseWorkflowGraph,
  removeWorkflowEdges,
  removeWorkflowNodes,
  workflowDefaultAgentId,
} from '@shared/workflow/graph'
import { createWorkflowNodeFromPreset, getWorkflowNodePreset, listWorkflowNodePresets, type WorkflowNodePreset } from '@shared/workflow/presets'
import { normalizeWorkflowParameters } from '@shared/workflow/parameters'
import { nodeTemplateToPreset } from '@shared/workflow/node-templates'
import { listWorkflowTemplates, type WorkflowTemplate } from '@shared/workflow/templates'
import { useWorkflowStore } from '../../stores/workflow'
import { registerEscapeLayer } from '../../utils/escape-layers'
import { registerPendingSave } from '../../utils/pending-saves'
import { describeThrown } from '../../utils/errors'
import { clonePlain } from '../../utils/plain-clone'
import WorkflowNodeCard, { type WorkflowNodeCardData } from './WorkflowNodeCard.vue'
import WorkflowAttemptDialog from './WorkflowAttemptDialog.vue'

const props = defineProps<{ novelId: string; projectKind?: WorkKind }>()
const ui = C().workflow.ui
const config = C().workflow
const kind = computed<WorkKind>(() => props.projectKind ?? 'novel')
const message = useMessage()
const store = useWorkflowStore()
const {
  workflows, runs, activeRun, hasActiveRun, loading, panelOpen, nodeProgress, nodeTemplates,
  error: storeError, runsError,
} = storeToRefs(store)

const agents = ref<AgentMeta[]>([])
const agentLoadError = ref('')
const selectedWorkflowId = ref<string | null>(null)
const draftWorkflowId = ref<string | null>(null)
const draftGraph = ref<WorkflowGraph | null>(null)
const draftName = ref('')
const draftDescription = ref('')
const draftParameters = ref<WorkflowParameter[]>([])
const selectedNodeId = ref<string | null>(null)
const selectedEdgeId = ref<string | null>(null)
const writesDraft = ref('')
const loopItemsDraft = ref('')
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

const createDialogShow = ref(false)
const createTemplateId = ref<string | null>(null)
const createName = ref('')
const createNameTouched = ref(false)
const createSubmitting = ref(false)
const clipboardHasNode = ref(false)
const canUndo = ref(false)
const canRedo = ref(false)
const draggingPresetId = ref<string | null>(null)
const paletteActiveId = ref<string | null>(null)
const canvasRef = ref<HTMLElement | null>(null)
const runParamsDialogShow = ref(false)
const runParamValues = ref<Record<string, string>>({})
const nodeTemplateDialogShow = ref(false)
const nodeTemplateLabel = ref('')
const nodeTemplateDescription = ref('')
const nodeTemplateSubmitting = ref(false)

const templates = computed(() => listWorkflowTemplates(kind.value).map(template => ({
  template,
  nodeCount: template.buildGraph().nodes.length,
})))
const selectedTemplate = computed<WorkflowTemplate | null>(() =>
  templates.value.find(item => item.template.id === createTemplateId.value)?.template ?? null)
const customPalettePresets = computed(() => nodeTemplates.value
  .filter(template => template.projectKind === kind.value)
  .map(template => nodeTemplateToPreset(template)))
const palettePresets = computed(() => [...listWorkflowNodePresets(kind.value), ...customPalettePresets.value])
const paletteGroups = computed(() => ([
  { kind: 'prompt' as const, label: ui.promptKindLabel, presets: palettePresets.value.filter(item => item.kind === 'prompt') },
  { kind: 'decision' as const, label: ui.decisionKindLabel, presets: palettePresets.value.filter(item => item.kind === 'decision') },
  { kind: 'loop' as const, label: ui.loopKindLabel, presets: palettePresets.value.filter(item => item.kind === 'loop') },
]).filter(group => group.presets.length > 0))
const paletteActivePreset = computed(() => palettePresets.value.find(item => item.id === paletteActiveId.value) ?? null)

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
interface WorkflowHistoryEntry {
  graph: WorkflowGraph
  parameters: WorkflowParameter[]
}
let undoStack: WorkflowHistoryEntry[] = []
let redoStack: WorkflowHistoryEntry[] = []
let lastHistoryKey = ''
let lastHistoryAt = 0
let clipboardNodeText = ''
/** 每个工作流上次运行的参数值（仅会话内存，用于运行对话框预填） */
const paramValuesByWorkflow = new Map<string, Record<string, string>>()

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
const selectedEdgeLabel = computed(() => selectedEdge.value ? edgeLabel(selectedEdge.value) : '')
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
    const parsed = parseWorkflowGraph(draftGraph.value)
    if (!parsed.graph) errors.push(...parsed.errors)
  }
  errors.push(...normalizeWorkflowParameters(draftParameters.value).errors)
  return errors
})

const defaultDecisionAgentId = computed(() => workflowDefaultAgentId(kind.value))

function agentLabel(agentId: string | undefined): string {
  if (!agentId) return '（默认判断代理）'
  return agents.value.find(agent => agent.agentId === agentId)?.label ?? agentId
}

function cloneGraph(graph: WorkflowGraph): WorkflowGraph {
  return clonePlain(graph)
}

function nodeTitleForAgent(node: WorkflowNode): string {
  if (node.kind === 'prompt') return node.agentId
  if (node.kind === 'decision') return node.agentId ?? defaultDecisionAgentId.value
  return ''
}

function flowNodeData(node: WorkflowNode): WorkflowNodeCardData {
  const runtime = canvasNodeStates.value[node.id]
  return {
    node,
    agentLabel: node.kind === 'loop' ? '' : agentLabel(nodeTitleForAgent(node)),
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
    selected: selectedNodeId.value === node.id,
    draggable: !editingLocked.value,
    connectable: !editingLocked.value,
    selectable: true,
  }))
})

function edgeTone(edge: WorkflowEdge, source: WorkflowNode | undefined): 'next' | 'true' | 'false' | 'loop' | 'exit' {
  if (source?.kind === 'loop') return edge.when === 'always' ? 'loop' : 'exit'
  if (source?.kind === 'decision') return edge.when === 'pass' ? 'true' : 'false'
  return 'next'
}

function edgeColor(edge: WorkflowEdge, source: WorkflowNode | undefined): string {
  const tone = edgeTone(edge, source)
  if (tone === 'true') return 'var(--ink-cat-green)'
  if (tone === 'false') return 'var(--ink-cat-red)'
  if (tone === 'loop') return 'var(--ink-cat-violet)'
  if (tone === 'exit') return 'var(--ink-cat-teal)'
  return 'var(--ink-cat-blue)'
}

function edgeLabel(edge: WorkflowEdge): string {
  const graph = draftGraph.value
  const source = graph?.nodes.find(node => node.id === edge.from)
  if (source?.kind === 'loop') return edge.when === 'always' ? ui.loopBodyEdgeLabel : ui.loopExitEdgeLabel
  if (source?.kind === 'decision') return edge.when === 'pass' ? ui.decisionTrueLabel : ui.decisionFalseLabel
  return ui.edgeNextLabel
}

const flowEdges = computed<Edge[]>(() => {
  const graph = draftGraph.value
  if (!graph) return []
  return graph.edges.map(edge => {
    const source = graph.nodes.find(node => node.id === edge.from)
    const taken = takenEdgeIds.value.has(edge.id)
    const tone = edgeTone(edge, source)
    const sourceHandle = source?.kind === 'prompt'
      ? 'next'
      : source?.kind === 'decision'
        ? edge.when
        : edge.when === 'always' ? 'body' : 'exit'
    return {
      id: edge.id,
      source: edge.from,
      target: edge.to,
      sourceHandle,
      targetHandle: 'in',
      type: 'default',
      label: edgeLabel(edge),
      labelStyle: { fill: edgeColor(edge, source), fontSize: '10px', fontWeight: '600' },
      labelBgStyle: { fill: 'var(--ink-panel)', fillOpacity: 0.88 },
      markerEnd: MarkerType.ArrowClosed,
      class: `wf-edge wf-edge--${tone}${taken ? ' is-taken' : ''}${selectedEdgeId.value === edge.id ? ' is-selected' : ''}`,
      style: {
        stroke: edgeColor(edge, source),
        strokeWidth: taken ? 2.8 : 1.7,
        ...(tone === 'false' || tone === 'exit' ? { strokeDasharray: '6 4' } : {}),
      },
    }
  })
})

const agentOptions = computed(() => agents.value.map(agent => ({ label: agent.label, value: agent.agentId })))
const decisionAgentOptions = computed(() => [
  { label: `默认（${agentLabel(defaultDecisionAgentId.value)}）`, value: '__default__' },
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

function updateHistoryFlags(): void {
  canUndo.value = undoStack.length > 0
  canRedo.value = redoStack.length > 0
}

function resetHistory(): void {
  undoStack = []
  redoStack = []
  lastHistoryKey = ''
  lastHistoryAt = 0
  updateHistoryFlags()
}

function historySnapshot(): WorkflowHistoryEntry | null {
  if (!draftGraph.value) return null
  return {
    graph: cloneGraph(draftGraph.value),
    parameters: draftParameters.value.map(parameter => ({ ...parameter })),
  }
}

function restoreHistory(entry: WorkflowHistoryEntry): void {
  draftGraph.value = entry.graph
  draftParameters.value = entry.parameters.map(parameter => ({ ...parameter }))
  if (selectedNodeId.value && !draftGraph.value.nodes.some(node => node.id === selectedNodeId.value)) selectedNodeId.value = null
  if (selectedEdgeId.value && !draftGraph.value.edges.some(edge => edge.id === selectedEdgeId.value)) selectedEdgeId.value = null
}

function beginHistory(key: string): void {
  const snapshot = historySnapshot()
  if (!snapshot) return
  const now = Date.now()
  if (key !== '' && key === lastHistoryKey && now - lastHistoryAt < 600) {
    lastHistoryAt = now
    return
  }
  undoStack.push(snapshot)
  if (undoStack.length > 50) undoStack.shift()
  redoStack = []
  lastHistoryKey = key
  lastHistoryAt = now
  updateHistoryFlags()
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
  resetHistory()
  selectedWorkflowId.value = workflow.id
  draftWorkflowId.value = workflow.id
  draftGraph.value = cloneGraph(workflow.graph)
  draftName.value = workflow.name
  draftDescription.value = workflow.description ?? ''
  draftParameters.value = (workflow.parameters ?? []).map(parameter => ({ ...parameter }))
  paletteActiveId.value = null
  selectedNodeId.value = null
  selectedEdgeId.value = null
  saveState.value = 'saved'
  saveError.value = ''
  void nextTick(() => {
    if (workflow.viewport) void flow.setViewport({ ...workflow.viewport })
    else flow.fitView({ padding: 0.2, duration: 0 })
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
      parameters: draftParameters.value.map(parameter => ({ ...parameter })),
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
  const graph = draftGraph.value
  if (!graph || editingLocked.value) return
  const dragged = (event as unknown as { nodes?: Array<{ id: string; position: { x: number; y: number } }> }).nodes ?? [event.node]
  let moved = false
  for (const item of dragged) {
    const node = graph.nodes.find(candidate => candidate.id === item.id)
    if (!node) continue
    if (node.position.x === item.position.x && node.position.y === item.position.y) continue
    if (!moved) beginHistory(`move:${item.id}`)
    moved = true
    node.position = { x: item.position.x, y: item.position.y }
  }
  if (moved) scheduleSave()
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
  if (source.id === target.id) {
    message.warning(ui.cannotConnectSelf)
    return
  }
  let when: WorkflowEdgeWhen
  if (source.kind === 'prompt') {
    if (connection.sourceHandle !== 'next') return
    when = 'always'
  } else if (source.kind === 'decision') {
    if (connection.sourceHandle === 'pass') when = 'pass'
    else if (connection.sourceHandle === 'fail') when = 'fail'
    else { message.warning(ui.connectHint); return }
  } else {
    if (connection.sourceHandle === 'body') when = 'always'
    else if (connection.sourceHandle === 'exit') when = 'pass'
    else { message.warning(ui.connectHint); return }
  }
  const existing = graph.edges.find(edge => edge.from === source.id && edge.when === when)
  if (existing?.to === target.id) return
  beginHistory(`connect:${source.id}:${target.id}:${when}`)
  const edges = existing ? graph.edges.filter(edge => edge.id !== existing.id) : [...graph.edges]
  edges.push({ id: newWorkflowUid('e'), from: source.id, to: target.id, when })
  draftGraph.value = { ...graph, edges }
  scheduleSave()
}

function deleteSelectedNode(): void {
  const graph = draftGraph.value
  const node = selectedNode.value
  if (!graph || !node || editingLocked.value) return
  if (graph.nodes.length <= 1) {
    message.warning(ui.cannotDeleteLastNode)
    return
  }
  beginHistory(`delete-node:${node.id}`)
  draftGraph.value = removeWorkflowNodes(graph, [node.id])
  selectedNodeId.value = null
  selectedEdgeId.value = null
  scheduleSave()
}

function deleteSelectedEdge(): void {
  const graph = draftGraph.value
  const edge = selectedEdge.value
  if (!graph || !edge || editingLocked.value) return
  beginHistory(`delete-edge:${edge.id}`)
  draftGraph.value = removeWorkflowEdges(graph, [edge.id])
  selectedEdgeId.value = null
  scheduleSave()
}

function patchNode(patch: Record<string, unknown>, key: string): void {
  const node = selectedNode.value
  if (!node || editingLocked.value) return
  beginHistory(key)
  Object.assign(node, patch)
  scheduleSave()
}

function setEntry(): void {
  const node = selectedNode.value
  const graph = draftGraph.value
  if (!node || !graph || editingLocked.value) return
  beginHistory(`entry:${node.id}`)
  graph.entryNodeId = node.id
  scheduleSave()
}

function updatePromptTitle(value: string): void {
  const node = selectedNode.value
  if (!node) return
  patchNode({ title: value }, `node:${node.id}:title`)
}
function updatePromptInstruction(value: string): void {
  const node = selectedNode.value
  if (!node) return
  patchNode({ instruction: value }, `node:${node.id}:instruction`)
}
function updatePromptAgent(agentId: string): void {
  const node = selectedNode.value
  if (!node) return
  patchNode({ agentId }, `node:${node.id}:agent`)
}
function updatePromptOutputMode(mode: 'write' | 'readonly'): void {
  const node = selectedNode.value
  if (!node || node.kind !== 'prompt') return
  if (mode === 'readonly') {
    writesDraft.value = ''
    patchNode({ outputMode: 'readonly', writes: [] }, `node:${node.id}:outputMode`)
  } else {
    writesDraft.value = node.writes.join('\n')
    patchNode({ outputMode: 'write', writes: node.writes.length > 0 ? node.writes : [] }, `node:${node.id}:outputMode`)
  }
}
function updatePromptWrites(text: string): void {
  const node = selectedNode.value
  if (!node) return
  writesDraft.value = text
  const writes = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  patchNode({ writes }, `node:${node.id}:writes`)
}
function updateDecisionInstruction(value: string): void {
  const node = selectedNode.value
  if (!node) return
  patchNode({ instruction: value }, `node:${node.id}:decision-instruction`)
}
function updateDecisionAgent(value: string | null): void {
  const node = selectedNode.value
  if (!node) return
  patchNode({ agentId: value === null || value === '__default__' ? undefined : value }, `node:${node.id}:decision-agent`)
}
function updateLoopItems(text: string): void {
  const node = selectedNode.value
  if (!node || node.kind !== 'loop') return
  loopItemsDraft.value = text
  const items = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  patchNode({ items }, `node:${node.id}:loop-items`)
}

/** 占位符展示文本（模板内不能用含 `}}` 的模板字符串，否则会提前闭合插值） */
function parameterToken(key: string | undefined): string {
  return `{{${key && key.trim() ? key.trim() : 'key'}}}`
}

function nextParameterKey(): string {
  const used = new Set(draftParameters.value.map(parameter => parameter.key))
  let index = draftParameters.value.length + 1
  while (used.has(`param${index}`)) index += 1
  return `param${index}`
}

function addParameter(): void {
  if (editingLocked.value) return
  beginHistory('parameter:add')
  draftParameters.value = [...draftParameters.value, { key: nextParameterKey(), label: '新参数' }]
  scheduleSave()
}

function updateParameter(index: number, patch: Partial<WorkflowParameter>, field: string): void {
  if (editingLocked.value) return
  const current = draftParameters.value[index]
  if (!current) return
  beginHistory(`parameter:${index}:${field}`)
  const next = draftParameters.value.map((item, itemIndex) => itemIndex === index ? { ...item, ...patch } : item)
  const updated = next[index]!
  for (const key of ['description', 'defaultValue'] as const) {
    if (updated[key] === '') delete updated[key]
  }
  draftParameters.value = next
  scheduleSave()
}

function removeParameter(index: number): void {
  if (editingLocked.value) return
  beginHistory(`parameter:remove:${index}`)
  draftParameters.value = draftParameters.value.filter((_, itemIndex) => itemIndex !== index)
  scheduleSave()
}

/** 参数占位符一键插入当前节点指令（执行/判断节点） */
function insertParameterPlaceholder(parameterKey: string): void {
  const node = selectedNode.value
  if (!node || editingLocked.value) return
  const token = `{{${parameterKey}}}`
  const append = (text: string): string => text ? `${text}\n${token}` : token
  if (node.kind === 'prompt') updatePromptInstruction(append(node.instruction))
  else if (node.kind === 'decision') updateDecisionInstruction(append(node.instruction))
}

function ensureNodeLimit(graph: WorkflowGraph): boolean {
  if (graph.nodes.length < config.nodesMaxLength) return true
  message.warning(ui.nodesLimitReached.replace('{max}', String(config.nodesMaxLength)))
  return false
}

function selectNodeFromPalette(preset: WorkflowNodePreset, position?: { x: number; y: number }): void {
  const graph = draftGraph.value
  if (!graph || editingLocked.value) return
  if (!ensureNodeLimit(graph)) return
  let target = position
  if (!target) {
    const bounds = canvasRef.value?.getBoundingClientRect()
    if (bounds && bounds.width > 0 && bounds.height > 0) {
      target = flow.screenToFlowCoordinate({ x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 })
    } else {
      target = { x: 120, y: 120 }
    }
    const offset = (graph.nodes.length % 5) * 24
    const base = { x: target.x + offset, y: target.y + offset }
    const slots = [[0, 0], [300, 0], [0, 190], [300, 190], [-300, 0], [-300, 190], [0, -190], [300, -190]]
    const collides = (point: { x: number; y: number }): boolean => graph.nodes.some(node =>
      Math.abs(node.position.x - point.x) < 220 && Math.abs(node.position.y - point.y) < 130)
    target = slots.map(([dx, dy]) => ({ x: base.x + (dx ?? 0), y: base.y + (dy ?? 0) })).find(point => !collides(point)) ?? base
  }
  const node = createWorkflowNodeFromPreset(preset, target)
  beginHistory(`add:${node.id}`)
  draftGraph.value = {
    ...graph,
    entryNodeId: graph.entryNodeId || node.id,
    nodes: [...graph.nodes, node],
  }
  selectedNodeId.value = node.id
  selectedEdgeId.value = null
  scheduleSave()
}

function handlePaletteClick(preset: WorkflowNodePreset): void {
  paletteActiveId.value = paletteActiveId.value === preset.id ? null : preset.id
}

function isCustomPreset(preset: WorkflowNodePreset): boolean {
  return nodeTemplates.value.some(template => template.id === preset.id)
}

function onPaletteDragStart(event: DragEvent, preset: WorkflowNodePreset): void {
  if (editingLocked.value) {
    event.preventDefault()
    return
  }
  draggingPresetId.value = preset.id
  paletteActiveId.value = preset.id
  event.dataTransfer?.setData('application/x-inkmind-workflow-node', preset.id)
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'copy'
}

function onPaletteDragEnd(): void {
  draggingPresetId.value = null
}

function onCanvasDragOver(event: DragEvent): void {
  if (editingLocked.value || !draggingPresetId.value) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
}

function onCanvasDrop(event: DragEvent): void {
  event.preventDefault()
  const presetId = event.dataTransfer?.getData('application/x-inkmind-workflow-node') || draggingPresetId.value
  draggingPresetId.value = null
  if (!presetId || editingLocked.value) return
  const preset = palettePresets.value.find(item => item.id === presetId) ?? getWorkflowNodePreset(presetId)
  if (!preset) return
  const position = flow.screenToFlowCoordinate({ x: event.clientX, y: event.clientY })
  selectNodeFromPalette(preset, position)
}

function openNodeTemplateDialog(): void {
  const node = selectedNode.value
  if (!node || editingLocked.value) return
  nodeTemplateLabel.value = node.title
  nodeTemplateDescription.value = ''
  nodeTemplateDialogShow.value = true
}

async function confirmSaveNodeTemplate(): Promise<void> {
  const node = selectedNode.value
  if (!node || nodeTemplateSubmitting.value) return
  const label = nodeTemplateLabel.value.trim()
  if (!label) {
    message.warning(ui.titleLabel)
    return
  }
  nodeTemplateSubmitting.value = true
  try {
    await store.saveNodeTemplate({
      projectKind: kind.value,
      label,
      ...(nodeTemplateDescription.value.trim() ? { description: nodeTemplateDescription.value.trim() } : {}),
      node: clonePlain(node),
    })
    nodeTemplateDialogShow.value = false
    message.success(ui.nodeTemplateSaved.replace('{name}', label))
  } catch (err) {
    message.error(describeThrown(err, '节点模板保存失败'))
  } finally {
    nodeTemplateSubmitting.value = false
  }
}

async function handleDeleteNodeTemplate(preset: WorkflowNodePreset): Promise<void> {
  try {
    await store.deleteNodeTemplate(preset.id)
    if (paletteActiveId.value === preset.id) paletteActiveId.value = null
    message.success(ui.nodeTemplateDeleted)
  } catch (err) {
    message.error(describeThrown(err, '节点模板删除失败'))
  }
}

function copySelectedNode(notifyUser = true): boolean {
  const node = selectedNode.value
  if (!node || !draftGraph.value) return false
  clipboardNodeText = JSON.stringify(node)
  clipboardHasNode.value = true
  if (notifyUser) message.success(ui.nodeCopied)
  return true
}

function pasteNode(notifyUser = true): void {
  const graph = draftGraph.value
  if (!graph || editingLocked.value) return
  if (!ensureNodeLimit(graph)) return
  if (!clipboardNodeText) {
    message.warning(ui.clipboardEmpty)
    return
  }
  let source: WorkflowNode
  try {
    source = JSON.parse(clipboardNodeText) as WorkflowNode
  } catch {
    message.warning(ui.clipboardEmpty)
    return
  }
  const node = cloneWorkflowNode(source, { x: 40, y: 40 })
  source.position = { x: node.position.x, y: node.position.y }
  clipboardNodeText = JSON.stringify(source)
  beginHistory(`paste:${node.id}`)
  draftGraph.value = { ...graph, nodes: [...graph.nodes, node] }
  selectedNodeId.value = node.id
  selectedEdgeId.value = null
  if (notifyUser) message.success(ui.nodePasted)
  scheduleSave()
}

function cutSelectedNode(): void {
  if (!copySelectedNode(false)) return
  deleteSelectedNode()
}

function duplicateSelectedNode(): void {
  const graph = draftGraph.value
  const node = selectedNode.value
  if (!graph || !node || editingLocked.value) return
  if (!ensureNodeLimit(graph)) return
  const copy = cloneWorkflowNode(node, { x: 40, y: 40 })
  beginHistory(`duplicate:${copy.id}`)
  draftGraph.value = { ...graph, nodes: [...graph.nodes, copy] }
  selectedNodeId.value = copy.id
  selectedEdgeId.value = null
  scheduleSave()
}

function undo(): void {
  const snapshot = historySnapshot()
  if (!snapshot || editingLocked.value || undoStack.length === 0) return
  redoStack.push(snapshot)
  restoreHistory(undoStack.pop()!)
  lastHistoryKey = ''
  updateHistoryFlags()
  scheduleSave()
}

function redo(): void {
  const snapshot = historySnapshot()
  if (!snapshot || editingLocked.value || redoStack.length === 0) return
  undoStack.push(snapshot)
  restoreHistory(redoStack.pop()!)
  lastHistoryKey = ''
  updateHistoryFlags()
  scheduleSave()
}

function autoLayout(): void {
  const graph = draftGraph.value
  if (!graph || editingLocked.value) return
  beginHistory('auto-layout')
  draftGraph.value = autoLayoutWorkflowGraph(graph)
  scheduleSave()
  void nextTick(() => flow.fitView({ padding: 0.2, duration: 150 }))
}

function openCreateDialog(): void {
  createTemplateId.value = null
  createName.value = ui.newWorkflowName
  createNameTouched.value = false
  createDialogShow.value = true
}

function chooseTemplate(template: WorkflowTemplate | null): void {
  createTemplateId.value = template?.id ?? null
  if (!createNameTouched.value) createName.value = template ? template.name : ui.newWorkflowName
}

async function confirmCreateWorkflow(): Promise<void> {
  if (createSubmitting.value) return
  if (!createName.value.trim()) {
    message.warning(ui.workflowNamePlaceholder)
    return
  }
  createSubmitting.value = true
  try {
    if (!(await flushSave())) {
      message.warning(`当前工作流未保存：${saveError.value || ui.saveFailed}`)
      return
    }
    await flushViewportSave()
    const workflow = await store.createWorkflow(
      props.novelId,
      createName.value.trim(),
      createTemplateId.value ? { templateId: createTemplateId.value } : {},
    )
    createDialogShow.value = false
    selectWorkflow(workflow.id)
    message.success(ui.newWorkflowCreated.replace('{name}', workflow.name))
  } catch (err) {
    message.error(describeThrown(err, '新建工作流失败'))
  } finally {
    createSubmitting.value = false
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
    draftParameters.value = []
    if (workflows.value.length > 0) selectWorkflow(workflows.value[0]!.id)
  } catch (err) {
    message.error(describeThrown(err, '删除工作流失败'))
  }
}

async function handleDeleteWorkflowConfirm(): Promise<void> {
  await handleDeleteWorkflow()
}

/** 运行入口：有参数定义时先弹参数对话框，否则直接运行 */
function requestRun(): void {
  if (!selectedWorkflowId.value || runDisabled.value) return
  if (draftParameters.value.length === 0) {
    void handleRun()
    return
  }
  const previous = paramValuesByWorkflow.get(selectedWorkflowId.value) ?? {}
  runParamValues.value = Object.fromEntries(draftParameters.value.map(parameter =>
    [parameter.key, previous[parameter.key] ?? parameter.defaultValue ?? '']))
  runParamsDialogShow.value = true
}

async function confirmRunParams(): Promise<void> {
  const missing = draftParameters.value
    .filter(parameter => parameter.required && !(runParamValues.value[parameter.key] ?? '').trim())
    .map(parameter => parameter.label)
  if (missing.length > 0) {
    message.warning(ui.runParamsRequiredMissing.replace('{names}', missing.join('、')))
    return
  }
  runParamsDialogShow.value = false
  await handleRun()
}

async function handleRun(): Promise<void> {
  const workflowId = selectedWorkflowId.value
  if (!workflowId || runDisabled.value) return
  try {
    if (!(await flushSave())) {
      message.warning(`当前工作流未保存：${saveError.value || ui.saveFailed}`)
      return
    }
    await flushViewportSave()
    if (validationErrors.value.length > 0) return
    const params = draftParameters.value.length > 0
      ? Object.fromEntries(draftParameters.value.map(parameter =>
          [parameter.key, runParamValues.value[parameter.key] ?? parameter.defaultValue ?? '']))
      : undefined
    const runId = await store.runWorkflow(props.novelId, workflowId, runInput.value, params)
    if (params) paramValuesByWorkflow.set(workflowId, params)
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
    viewedRun.value = result.run ?? null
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
  agentLoadError.value = ''
  try {
    const result = await window.inkmind.agent.list()
    agents.value = result.agents
  } catch (err) {
    agents.value = []
    agentLoadError.value = describeThrown(err, ui.agentsLoadFailed)
    console.warn('[workflow] 代理列表加载失败:', err)
  }
}

function openHistory(): void {
  historyOpen.value = !historyOpen.value
  if (historyOpen.value) void store.loadRuns(props.novelId)
}

function isTypingTarget(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null
  if (!element) return false
  const tag = element.tagName?.toLowerCase()
  return tag === 'input' || tag === 'textarea' || tag === 'select' || element.isContentEditable
    || !!element.closest?.(
      '.n-modal, .n-dialog, .n-popover, .n-select-menu, button, a, [role="button"], [role="menuitem"], [role="tab"], [role="treeitem"], [role="option"]',
    )
}

function handleWorkflowKeydown(event: KeyboardEvent): void {
  if (!panelOpen.value || createDialogShow.value || attemptDialogShow.value || showRunDialog.value
    || runParamsDialogShow.value || nodeTemplateDialogShow.value) return
  if (isTypingTarget(event.target)) return
  const mod = event.ctrlKey || event.metaKey
  const key = event.key.toLowerCase()
  if (mod && key === 'c') {
    if (selectedNode.value) {
      event.preventDefault()
      copySelectedNode()
    }
    return
  }
  if (mod && key === 'v') {
    if (clipboardHasNode.value) {
      event.preventDefault()
      pasteNode()
    }
    return
  }
  if (mod && key === 'x') {
    if (selectedNode.value) {
      event.preventDefault()
      cutSelectedNode()
    }
    return
  }
  if (mod && key === 'd') {
    if (selectedNode.value) {
      event.preventDefault()
      duplicateSelectedNode()
    }
    return
  }
  if (mod && key === 'z') {
    event.preventDefault()
    if (event.shiftKey) redo()
    else undo()
    return
  }
  if (mod && key === 'y') {
    event.preventDefault()
    redo()
    return
  }
  if (!mod && (key === 'delete' || key === 'backspace')) {
    if (selectedNode.value) {
      event.preventDefault()
      deleteSelectedNode()
    } else if (selectedEdge.value) {
      event.preventDefault()
      deleteSelectedEdge()
    }
  }
}

watch(panelOpen, open => {
  if (open) {
    if (workflows.value.length > 0 && (!selectedWorkflowId.value || !workflows.value.some(item => item.id === selectedWorkflowId.value))) {
      selectWorkflow(workflows.value[0]!.id)
    } else if (selectedWorkflowId.value && draftWorkflowId.value !== selectedWorkflowId.value) {
      selectWorkflow(selectedWorkflowId.value)
    }
    void loadAgents()
    void store.loadNodeTemplates()
  } else {
    void flushSave()
    void flushViewportSave()
  }
})

watch(() => selectedNode.value, node => {
  writesDraft.value = node?.kind === 'prompt' ? node.writes.join('\n') : ''
  loopItemsDraft.value = node?.kind === 'loop' ? node.items.join('\n') : ''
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
  document.addEventListener('keydown', handleWorkflowKeydown)
  if (panelOpen.value) {
    void store.loadNodeTemplates()
    if (!selectedWorkflowId.value && workflows.value.length > 0) selectWorkflow(workflows.value[0]!.id)
  }
  unregisterEscape = registerEscapeLayer(() => {
    if (!panelOpen.value) return false
    if (attemptDialogShow.value || showRunDialog.value || createDialogShow.value
      || runParamsDialogShow.value || nodeTemplateDialogShow.value) return false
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
  document.removeEventListener('keydown', handleWorkflowKeydown)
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
        <NButton size="small" quaternary data-testid="workflow-undo" :disabled="!canUndo || editingLocked" :title="shortcut('撤销 (Ctrl+Z)')" @click="undo">↶</NButton>
        <NButton size="small" quaternary data-testid="workflow-redo" :disabled="!canRedo || editingLocked" :title="shortcut('重做 (Ctrl+Y)')" @click="redo">↷</NButton>
        <NButton size="small" quaternary data-testid="workflow-auto-layout" :disabled="!selectedWorkflowId || editingLocked" @click="autoLayout">{{ ui.autoLayout }}</NButton>
        <NButton size="small" quaternary data-testid="workflow-open-history" @click="openHistory">{{ ui.openHistory }} ({{ runs.length }})</NButton>
        <NButton size="small" quaternary aria-label="关闭工作流画布" @click="store.setPanelOpen(false)">✕</NButton>
      </header>

      <div class="wf-studio-body">
        <aside class="wf-side wf-side-left">
          <section class="wf-panel-section">
            <div class="wf-side-head">
              <span>{{ ui.workflowListTitle }}</span>
              <NButton size="tiny" type="primary" secondary data-testid="workflow-create" @click="openCreateDialog">{{ ui.newWorkflow }}</NButton>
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
              <NAlert v-if="runsError" type="error" size="small" class="wf-side-alert">{{ runsError }}</NAlert>
              <p v-else-if="runs.length === 0" class="wf-hint">{{ ui.noRuns }}</p>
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
          </section>

          <section class="wf-panel-section wf-node-library" data-testid="workflow-node-library">
            <div class="wf-side-head">
              <span>{{ ui.nodeLibraryTitle }}</span>
              <span v-if="customPalettePresets.length > 0" class="wf-hint">{{ ui.nodeTemplateCount.replace('{count}', String(customPalettePresets.length)) }}</span>
            </div>
            <p class="wf-hint">{{ ui.nodeLibraryHint }}</p>
            <div v-for="group in paletteGroups" :key="group.kind" class="wf-palette-group">
              <div class="wf-palette-group-title">{{ group.label }}</div>
              <div v-for="preset in group.presets" :key="preset.id" class="wf-palette-row">
                <button
                  type="button"
                  class="wf-palette-item"
                  :class="[`wf-palette-item--${preset.kind}`, { 'is-active': paletteActiveId === preset.id, 'is-custom': isCustomPreset(preset) }]"
                  :data-testid="`workflow-palette-${preset.id}`"
                  :draggable="!editingLocked"
                  :disabled="editingLocked"
                  :title="preset.description"
                  @dragstart="onPaletteDragStart($event, preset)"
                  @dragend="onPaletteDragEnd"
                  @click="handlePaletteClick(preset)"
                >
                  <span class="wf-palette-dot" aria-hidden="true" />
                  <span class="wf-palette-text">
                    <span class="wf-palette-label">{{ preset.label }}</span>
                    <span class="wf-palette-desc">{{ preset.description }}</span>
                  </span>
                </button>
                <NPopconfirm v-if="isCustomPreset(preset)" @positive-click="handleDeleteNodeTemplate(preset)">
                  <template #trigger>
                    <button
                      type="button"
                      class="wf-palette-remove"
                      :aria-label="ui.nodeTemplateDeleteTitle"
                      :title="ui.nodeTemplateDeleteTitle"
                      @click.stop
                      @mousedown.stop
                    >✕</button>
                  </template>
                  {{ ui.nodeTemplateDeleteConfirm.replace('{name}', preset.label) }}
                </NPopconfirm>
              </div>
            </div>
            <p v-if="paletteActivePreset" class="wf-hint wf-palette-active-hint" data-testid="workflow-palette-hint">
              {{ ui.paletteClickHint.replace('{label}', paletteActivePreset.label) }}
            </p>
          </section>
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
              <NButton size="tiny" type="primary" data-testid="workflow-run" :disabled="runDisabled" @click="requestRun">{{ ui.runButton }}</NButton>
              <NPopconfirm v-if="hasActiveRun" @positive-click="handleAbort">
                <template #trigger>
                  <NButton size="tiny" type="error" secondary data-testid="workflow-abort">{{ ui.abortButton }}</NButton>
                </template>
                确定中止当前工作流运行吗？已完成的节点结果不会回滚。
              </NPopconfirm>
              <span v-if="hasActiveRun" class="wf-running-hint">{{ ui.runningBadge }}</span>
            </div>
          </div>
          <div
            ref="canvasRef"
            class="wf-canvas"
            data-testid="workflow-canvas"
            @dragover="onCanvasDragOver"
            @drop="onCanvasDrop"
          >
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
              :selection-key-code="null"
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
              <NButton type="primary" @click="openCreateDialog">{{ ui.newWorkflow }}</NButton>
            </div>
          </div>
          <div v-if="draftGraph" class="wf-canvas-foot">
            <span class="wf-shortcut-hint">{{ ui.shortcutHint }}</span>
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

            <section class="wf-panel-section wf-parameters" data-testid="workflow-parameters">
              <div class="wf-side-head">
                <h3>{{ ui.parametersTitle }}</h3>
                <NButton size="tiny" secondary data-testid="workflow-parameter-add" :disabled="editingLocked" @click="addParameter">{{ ui.parameterAdd }}</NButton>
              </div>
              <p class="wf-hint">{{ ui.parametersHint }}</p>
              <p v-if="draftParameters.length === 0" class="wf-hint">{{ ui.parametersEmpty }}</p>
              <div v-for="(parameter, index) in draftParameters" :key="index" class="wf-param-editor" :data-testid="`workflow-parameter-${index}`">
                <div class="wf-param-editor-row">
                  <NInput
                    :value="parameter.key"
                    size="tiny"
                    :data-testid="`workflow-parameter-key-${index}`"
                    :placeholder="ui.parameterKeyPlaceholder"
                    :disabled="editingLocked"
                    @update:value="value => updateParameter(index, { key: value }, 'key')"
                  />
                  <NInput
                    :value="parameter.label"
                    size="tiny"
                    :data-testid="`workflow-parameter-label-${index}`"
                    :placeholder="ui.parameterLabelPlaceholder"
                    :disabled="editingLocked"
                    @update:value="value => updateParameter(index, { label: value }, 'label')"
                  />
                  <NButton size="tiny" quaternary :aria-label="ui.parameterRemove" :title="ui.parameterRemove" :disabled="editingLocked" @click="removeParameter(index)">✕</NButton>
                </div>
                <NInput
                  :value="parameter.defaultValue ?? ''"
                  size="tiny"
                  :placeholder="ui.parameterDefaultPlaceholder"
                  :disabled="editingLocked"
                  @update:value="value => updateParameter(index, { defaultValue: value }, 'default')"
                />
                <NInput
                  :value="parameter.description ?? ''"
                  size="tiny"
                  :placeholder="ui.parameterDescriptionPlaceholder"
                  :disabled="editingLocked"
                  @update:value="value => updateParameter(index, { description: value }, 'description')"
                />
                <div class="wf-param-editor-flags">
                  <NCheckbox
                    :checked="parameter.required === true"
                    :disabled="editingLocked"
                    @update:checked="value => updateParameter(index, { required: value }, 'required')"
                  >{{ ui.parameterRequired }}</NCheckbox>
                  <NCheckbox
                    :checked="parameter.multiline === true"
                    :disabled="editingLocked"
                    @update:checked="value => updateParameter(index, { multiline: value }, 'multiline')"
                  >{{ ui.parameterMultiline }}</NCheckbox>
                  <code class="wf-param-token">{{ parameterToken(parameter.key) }}</code>
                </div>
              </div>
            </section>

            <section class="wf-panel-section">
              <h3>{{ ui.propertiesTitle }}</h3>
              <p v-if="!selectedNode && !selectedEdge" class="wf-hint">{{ ui.selectNodeHint }}</p>
              <template v-if="selectedNode">
                <div class="wf-node-badge" :class="`wf-node-badge--${selectedNode.kind}`">
                  {{ selectedNode.kind === 'prompt' ? ui.promptKindLabel : selectedNode.kind === 'decision' ? ui.decisionKindLabel : ui.loopKindLabel }}
                  <NTag v-if="draftGraph.entryNodeId === selectedNode.id" size="tiny" type="info">{{ ui.entryBadge }}</NTag>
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
                      :autosize="{ minRows: 4, maxRows: 12 }"
                      :placeholder="ui.instructionPlaceholder"
                      :disabled="editingLocked"
                      @update:value="updatePromptInstruction"
                    />
                  </label>
                  <div v-if="draftParameters.length > 0" class="wf-param-chips">
                    <span>{{ ui.parameterInsertHint }}</span>
                    <button
                      v-for="(parameter, index) in draftParameters"
                      :key="index"
                      type="button"
                      class="wf-param-chip"
                      :title="ui.parameterChipTitle"
                      :disabled="editingLocked"
                      @click="insertParameterPlaceholder(parameter.key)"
                    >{{ parameterToken(parameter.key) }}</button>
                  </div>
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
                      :autosize="{ minRows: 3, maxRows: 10 }"
                      :placeholder="ui.writesPlaceholder"
                      :disabled="editingLocked"
                      @update:value="updatePromptWrites"
                    />
                  </label>
                </template>
                <template v-else-if="selectedNode.kind === 'decision'">
                  <label class="wf-field">
                    <span>{{ ui.decisionInstructionLabel }}</span>
                    <NInput
                      :value="(selectedNode as WorkflowDecisionNode).instruction"
                      type="textarea"
                      size="small"
                      data-testid="workflow-decision-instruction-input"
                      :autosize="{ minRows: 5, maxRows: 14 }"
                      :placeholder="ui.decisionInstructionPlaceholder"
                      :disabled="editingLocked"
                      @update:value="updateDecisionInstruction"
                    />
                  </label>
                  <div v-if="draftParameters.length > 0" class="wf-param-chips">
                    <span>{{ ui.parameterInsertHint }}</span>
                    <button
                      v-for="(parameter, index) in draftParameters"
                      :key="index"
                      type="button"
                      class="wf-param-chip"
                      :title="ui.parameterChipTitle"
                      :disabled="editingLocked"
                      @click="insertParameterPlaceholder(parameter.key)"
                    >{{ parameterToken(parameter.key) }}</button>
                  </div>
                  <label class="wf-field">
                    <span>{{ ui.decisionAgentLabel }}</span>
                    <NSelect
                      :value="(selectedNode as WorkflowDecisionNode).agentId ?? '__default__'"
                      size="small"
                      :options="decisionAgentOptions"
                      :placeholder="ui.decisionAgentPlaceholder"
                      :disabled="editingLocked"
                      @update:value="updateDecisionAgent"
                    />
                  </label>
                  <p class="wf-hint">{{ ui.connectHint }}</p>
                </template>
                <template v-else>
                  <label class="wf-field">
                    <span>{{ ui.loopItemsLabel }}</span>
                    <NInput
                      :value="loopItemsDraft"
                      type="textarea"
                      size="small"
                      data-testid="workflow-loop-items-input"
                      :autosize="{ minRows: 5, maxRows: 14 }"
                      :placeholder="ui.loopItemsPlaceholder"
                      :disabled="editingLocked"
                      @update:value="updateLoopItems"
                    />
                  </label>
                  <p class="wf-hint">{{ ui.loopItemsHint }}</p>
                </template>
                <div class="wf-node-actions">
                  <NButton v-if="draftGraph.entryNodeId !== selectedNode.id" size="tiny" secondary :disabled="editingLocked" @click="setEntry">{{ ui.entryBadge }}</NButton>
                  <NButton size="tiny" secondary data-testid="workflow-node-template-save" :disabled="editingLocked" @click="openNodeTemplateDialog">{{ ui.nodeTemplateSave }}</NButton>
                  <NPopconfirm @positive-click="deleteSelectedNode">
                    <template #trigger>
                      <NButton size="tiny" type="error" secondary data-testid="workflow-delete-node" :disabled="editingLocked">{{ ui.deleteNode }}</NButton>
                    </template>
                    确定删除节点「{{ selectedNode.title }}」及其全部连线吗？可使用 {{ shortcut('Ctrl+Z') }} 撤销。
                  </NPopconfirm>
                </div>
              </template>
              <template v-else-if="selectedEdge">
                <p class="wf-hint">{{ selectedEdgeLabel }}：{{ selectedEdgeFromTitle }} → {{ selectedEdgeToTitle }}</p>
                <NPopconfirm @positive-click="deleteSelectedEdge">
                  <template #trigger>
                    <NButton size="tiny" type="error" secondary :disabled="editingLocked">删除连线</NButton>
                  </template>
                  确定删除这条连线吗？可使用 {{ shortcut('Ctrl+Z') }} 撤销。
                </NPopconfirm>
              </template>
            </section>

            <NAlert v-if="agentLoadError" type="warning" size="small" class="wf-side-alert">{{ agentLoadError }}</NAlert>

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
        :show="createDialogShow"
        preset="card"
        :title="ui.templateDialogTitle"
        style="width: min(760px, 92vw)"
        :bordered="false"
        @update:show="value => { createDialogShow = value }"
      >
        <div class="wf-template-dialog">
          <label class="wf-field">
            <span>{{ ui.templateNameLabel }}</span>
            <NInput :value="createName" data-testid="workflow-create-name" :maxlength="config.nameMaxLength" @update:value="value => { createName = value; createNameTouched = true }" />
          </label>
          <p class="wf-hint">{{ ui.templateUseHint }}</p>
          <div class="wf-template-grid" data-testid="workflow-template-list">
            <button
              type="button"
              class="wf-template-card wf-template-card--blank"
              :class="{ selected: createTemplateId === null }"
              data-testid="workflow-template-blank"
              @click="chooseTemplate(null)"
            >
              <strong>{{ ui.templateBlankName }}</strong>
              <span>{{ ui.templateBlankDescription }}</span>
            </button>
            <button
              v-for="item in templates"
              :key="item.template.id"
              type="button"
              class="wf-template-card"
              :class="{ selected: createTemplateId === item.template.id }"
              :data-testid="`workflow-template-${item.template.id}`"
              @click="chooseTemplate(item.template)"
            >
              <span class="wf-template-badge">{{ item.template.badge }}</span>
              <strong>{{ item.template.name }}</strong>
              <span>{{ item.template.description }}</span>
              <em>{{ ui.templateStepCount.replace('{count}', String(item.nodeCount)) }}</em>
              <em v-if="(item.template.parameters?.length ?? 0) > 0">{{ ui.templateParamCount.replace('{count}', String(item.template.parameters?.length ?? 0)) }}</em>
            </button>
            <p v-if="templates.length === 0" class="wf-hint">{{ ui.templateEmpty }}</p>
          </div>
          <div v-if="selectedTemplate" class="wf-template-summary">
            {{ selectedTemplate.description }}
            <div v-if="(selectedTemplate.parameters?.length ?? 0) > 0" class="wf-param-chips">
              <span v-for="parameter in (selectedTemplate.parameters ?? [])" :key="parameter.key" class="wf-param-chip">{{ parameter.label }}</span>
            </div>
          </div>
        </div>
        <template #footer>
          <div class="wf-dialog-footer">
            <NButton @click="createDialogShow = false">{{ ui.templateCancel }}</NButton>
            <NButton type="primary" data-testid="workflow-create-confirm" :loading="createSubmitting" :disabled="createSubmitting" @click="confirmCreateWorkflow">{{ ui.templateCreate }}</NButton>
          </div>
        </template>
      </NModal>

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
          <div v-if="viewedRun.params && Object.keys(viewedRun.params).length > 0" class="wf-run-params">
            <span v-for="(value, key) in viewedRun.params" :key="key" class="wf-run-param">{{ key }}：{{ value }}</span>
          </div>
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
              <div v-if="state.kind !== 'loop' && visit.attempts.length > 0" class="wf-run-attempts">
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

      <NModal
        :show="runParamsDialogShow"
        preset="card"
        :title="ui.runParamsTitle"
        style="width: min(560px, 92vw)"
        :bordered="false"
        @update:show="value => { runParamsDialogShow = value }"
      >
        <p class="wf-hint">{{ ui.runParamsHint }}</p>
        <div v-for="(parameter, index) in draftParameters" :key="index" class="wf-field">
          <span>
            {{ parameter.label }}<em v-if="parameter.required" class="wf-required">*</em>
            <code class="wf-param-token">{{ parameterToken(parameter.key) }}</code>
          </span>
          <NInput
            v-if="parameter.multiline"
            type="textarea"
            :autosize="{ minRows: 2, maxRows: 8 }"
            :data-testid="`workflow-run-param-${parameter.key}`"
            :value="runParamValues[parameter.key] ?? ''"
            :placeholder="parameter.description ?? ''"
            @update:value="value => { runParamValues = { ...runParamValues, [parameter.key]: value } }"
          />
          <NInput
            v-else
            :data-testid="`workflow-run-param-${parameter.key}`"
            :value="runParamValues[parameter.key] ?? ''"
            :placeholder="parameter.description ?? ''"
            @update:value="value => { runParamValues = { ...runParamValues, [parameter.key]: value } }"
          />
          <span v-if="parameter.description" class="wf-hint">{{ parameter.description }}</span>
        </div>
        <label class="wf-field">
          <span>{{ ui.runInputLabel }}</span>
          <NInput
            v-model:value="runInput"
            type="textarea"
            :autosize="{ minRows: 2, maxRows: 5 }"
            :placeholder="ui.runInputPlaceholder"
          />
        </label>
        <template #footer>
          <div class="wf-dialog-footer">
            <NButton @click="runParamsDialogShow = false">{{ ui.runParamsCancel }}</NButton>
            <NButton type="primary" data-testid="workflow-run-params-confirm" @click="confirmRunParams">{{ ui.runParamsConfirm }}</NButton>
          </div>
        </template>
      </NModal>

      <NModal
        :show="nodeTemplateDialogShow"
        preset="card"
        :title="ui.nodeTemplateDialogTitle"
        style="width: min(480px, 92vw)"
        :bordered="false"
        @update:show="value => { nodeTemplateDialogShow = value }"
      >
        <label class="wf-field">
          <span>{{ ui.nodeTemplateNameLabel }}</span>
          <NInput
            :value="nodeTemplateLabel"
            data-testid="workflow-node-template-name"
            :maxlength="config.titleMaxLength"
            @update:value="value => { nodeTemplateLabel = value }"
          />
        </label>
        <label class="wf-field">
          <span>{{ ui.nodeTemplateDescriptionLabel }}</span>
          <NInput
            :value="nodeTemplateDescription"
            type="textarea"
            :autosize="{ minRows: 2, maxRows: 4 }"
            :maxlength="config.descriptionMaxLength"
            @update:value="value => { nodeTemplateDescription = value }"
          />
        </label>
        <template #footer>
          <div class="wf-dialog-footer">
            <NButton @click="nodeTemplateDialogShow = false">{{ ui.nodeTemplateSaveCancel }}</NButton>
            <NButton type="primary" data-testid="workflow-node-template-confirm" :loading="nodeTemplateSubmitting" :disabled="nodeTemplateSubmitting" @click="confirmSaveNodeTemplate">{{ ui.nodeTemplateSaveConfirm }}</NButton>
          </div>
        </template>
      </NModal>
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
.wf-side { width: 280px; flex-shrink: 0; border-right: 1px solid var(--ink-border); background: var(--ink-panel); padding: 12px; overflow: auto; }
.wf-side-right { width: 340px; border-right: none; border-left: 1px solid var(--ink-border); }
.wf-side-head { display: flex; align-items: center; justify-content: space-between; font-size: 12px; font-weight: 600; margin-bottom: 8px; }
.wf-side-empty { padding: 20px 8px; color: var(--ink-text-sub); font-size: 12px; text-align: center; }
.wf-hint { font-size: 11px; color: var(--ink-text-sub); line-height: 1.5; margin: 4px 0; }
.wf-workflow-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; max-height: 180px; overflow: auto; }
.wf-workflow-item { width: 100%; border: 1px solid transparent; background: transparent; border-radius: var(--ink-radius-sm); padding: 7px 9px; display: flex; align-items: center; justify-content: space-between; gap: 6px; cursor: pointer; text-align: left; font-size: 12px; color: var(--ink-text); }
.wf-workflow-item:hover { background: var(--ink-surface-hover); }
.wf-workflow-item.active { background: var(--ink-accent-soft); border-color: var(--ink-accent-line); color: var(--ink-accent); }
.wf-workflow-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wf-workflow-running { font-size: 10px; color: var(--ink-warning); white-space: nowrap; }
.wf-side-alert { margin-top: 8px; }
.wf-node-library { margin-top: 4px; }
.wf-palette-group { margin-bottom: 10px; }
.wf-palette-group-title { font-size: 10px; color: var(--ink-text-sub); margin: 4px 0 5px; }
.wf-palette-item {
  --wf-item-color: var(--ink-cat-blue);
  width: 100%;
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 7px 8px;
  margin-bottom: 5px;
  border: 1px solid var(--ink-border-light);
  border-left: 3px solid var(--wf-item-color);
  border-radius: var(--ink-radius-sm);
  background: var(--ink-surface-card);
  color: var(--ink-text);
  text-align: left;
  cursor: grab;
}
.wf-palette-item:hover { border-color: var(--wf-item-color); box-shadow: var(--ink-shadow-sm); }
.wf-palette-item:disabled { opacity: 0.5; cursor: not-allowed; }
.wf-palette-item--decision { --wf-item-color: var(--ink-cat-amber); }
.wf-palette-item--loop { --wf-item-color: var(--ink-cat-violet); }
.wf-palette-dot { width: 7px; height: 7px; margin-top: 4px; border-radius: 999px; background: var(--wf-item-color); flex-shrink: 0; }
.wf-palette-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.wf-palette-label { font-size: 12px; font-weight: 600; color: var(--wf-item-color); }
.wf-palette-desc { font-size: 10px; line-height: 1.35; color: var(--ink-text-sub); }
.wf-main { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.wf-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 8px 12px; border-bottom: 1px solid var(--ink-border); background: var(--ink-panel); }
.wf-toolbar-group { display: flex; align-items: center; gap: 6px; }
.wf-run-bar { flex-wrap: wrap; }
.wf-running-hint { font-size: 11px; color: var(--ink-warning); }
.wf-canvas { flex: 1; min-height: 0; position: relative; background: var(--ink-bg-sub); }
.wf-canvas :deep(.vue-flow) { width: 100%; height: 100%; }
.wf-canvas-empty { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; color: var(--ink-text-sub); }
.wf-canvas-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 6px 12px; border-top: 1px solid var(--ink-border); background: var(--ink-panel); font-size: 11px; color: var(--ink-text-sub); }
.wf-shortcut-hint { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wf-canvas-run-status { color: var(--ink-accent); white-space: nowrap; }
.wf-panel-section { padding-bottom: 12px; margin-bottom: 12px; border-bottom: 1px solid var(--ink-border-light); }
.wf-panel-section h3 { margin: 0 0 8px; font-size: 12px; font-weight: 600; }
.wf-field { display: flex; flex-direction: column; gap: 4px; margin-bottom: 10px; font-size: 11px; color: var(--ink-text-sub); }
.wf-node-badge { display: flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 600; margin-bottom: 10px; padding: 4px 8px; border-radius: var(--ink-radius-sm); background: var(--ink-cat-blue-soft); color: var(--ink-cat-blue); }
.wf-node-badge--decision { background: var(--ink-cat-amber-soft); color: var(--ink-cat-amber); }
.wf-node-badge--loop { background: var(--ink-cat-violet-soft); color: var(--ink-cat-violet); }
.wf-node-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.wf-validation-list { margin: 0; padding-left: 16px; font-size: 11px; color: var(--ink-error); line-height: 1.6; }
.wf-valid-ok { margin: 0; font-size: 11px; color: var(--ink-success); }
.wf-history-list { margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--ink-border-light); }
.wf-history-item { width: 100%; display: flex; flex-direction: column; align-items: flex-start; gap: 2px; padding: 6px 8px; margin-bottom: 4px; border: 1px solid transparent; border-radius: var(--ink-radius-sm); background: transparent; cursor: pointer; font-size: 12px; color: var(--ink-text); text-align: left; }
.wf-history-item:hover { background: var(--ink-surface-hover); }
.wf-history-sub { font-size: 10px; color: var(--ink-text-sub); }
.wf-template-dialog { display: flex; flex-direction: column; gap: 10px; }
.wf-template-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; max-height: 52vh; overflow: auto; }
.wf-template-card { display: flex; flex-direction: column; align-items: flex-start; gap: 5px; padding: 12px; border: 1.5px solid var(--ink-border); border-radius: var(--ink-radius-md); background: var(--ink-surface-card); color: var(--ink-text); text-align: left; cursor: pointer; }
.wf-template-card:hover { border-color: var(--ink-accent-line); }
.wf-template-card.selected { border-color: var(--ink-accent); background: var(--ink-accent-soft); box-shadow: var(--ink-focus); }
.wf-template-card strong { font-size: 13px; }
.wf-template-card span { font-size: 11px; line-height: 1.5; color: var(--ink-text-sub); }
.wf-template-card em { font-size: 10px; font-style: normal; color: var(--ink-accent); }
.wf-template-card--blank { border-style: dashed; justify-content: center; }
.wf-template-badge { padding: 1px 7px; border-radius: var(--ink-radius-pill); background: var(--ink-surface-tint); color: var(--ink-accent); font-size: 10px !important; }
.wf-template-summary { padding: 8px 10px; border-radius: var(--ink-radius-sm); background: var(--ink-panel-sub); color: var(--ink-text-sub); font-size: 11px; line-height: 1.5; }
.wf-dialog-footer { display: flex; justify-content: flex-end; gap: 8px; }
.wf-dialog-loading { display: flex; justify-content: center; padding: 20px; }
.wf-run-detail { display: flex; flex-direction: column; gap: 10px; max-height: 64vh; overflow: auto; font-size: 12px; }
.wf-run-detail-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.wf-run-params { display: flex; flex-wrap: wrap; gap: 6px; }
.wf-run-param { padding: 2px 8px; border-radius: var(--ink-radius-pill); background: var(--ink-panel-sub); color: var(--ink-text-sub); font-size: 11px; }
.wf-run-node { border: 1px solid var(--ink-border-light); border-radius: var(--ink-radius-sm); padding: 8px; }
.wf-run-node-title { display: flex; align-items: center; gap: 8px; font-weight: 600; margin-bottom: 6px; }
.wf-run-visit { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 4px 0; border-top: 1px dashed var(--ink-border-light); font-size: 11px; }
.wf-run-attempts { display: flex; flex-wrap: wrap; gap: 4px; width: 100%; }
.wf-pass { color: var(--ink-success); }
.wf-fail { color: var(--ink-error); }
.wf-palette-row { display: flex; align-items: stretch; gap: 4px; margin-bottom: 5px; }
.wf-palette-row .wf-palette-item { margin-bottom: 0; flex: 1; min-width: 0; }
.wf-palette-item.is-active { border-color: var(--wf-item-color); background: var(--ink-accent-soft); box-shadow: var(--ink-focus); }
.wf-palette-item.is-custom { border-style: dashed; }
.wf-palette-remove { flex-shrink: 0; width: 24px; border: 1px solid var(--ink-border-light); border-radius: var(--ink-radius-sm); background: transparent; color: var(--ink-text-sub); cursor: pointer; }
.wf-palette-remove:hover { color: var(--ink-error); border-color: var(--ink-error); }
.wf-palette-active-hint { padding: 5px 8px; border-radius: var(--ink-radius-sm); background: var(--ink-accent-soft); color: var(--ink-accent); }
.wf-parameters .wf-side-head { margin-bottom: 4px; }
.wf-parameters h3 { margin: 0; }
.wf-param-editor { display: flex; flex-direction: column; gap: 6px; padding: 8px; margin-bottom: 8px; border: 1px solid var(--ink-border-light); border-radius: var(--ink-radius-sm); background: var(--ink-surface-card); }
.wf-param-editor-row { display: flex; gap: 4px; align-items: center; }
.wf-param-editor-row > :nth-child(1) { width: 34%; }
.wf-param-editor-row > :nth-child(2) { flex: 1; min-width: 0; }
.wf-param-editor-flags { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: 11px; color: var(--ink-text-sub); }
.wf-param-token { font-size: 10px; padding: 1px 5px; border-radius: var(--ink-radius-xs); background: var(--ink-panel-sub); color: var(--ink-accent); }
.wf-param-chips { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; margin: -4px 0 10px; font-size: 10px; color: var(--ink-text-sub); }
.wf-param-chip { border: 1px solid var(--ink-border-light); border-radius: var(--ink-radius-pill); background: var(--ink-panel-sub); color: var(--ink-accent); padding: 1px 7px; font-size: 10px; cursor: pointer; }
.wf-param-chip:disabled { cursor: not-allowed; opacity: 0.6; }
.wf-required { color: var(--ink-error); font-style: normal; margin: 0 2px; }
@media (max-width: 1100px) {
  .wf-studio-header { padding: 8px 10px; gap: 6px; flex-wrap: wrap; }
  .wf-name-input { width: 160px; }
  .wf-side { width: 220px; padding: 8px; }
  .wf-side-right { width: 270px; }
  .wf-template-grid { grid-template-columns: 1fr; }
}
.wf-studio-enter-active, .wf-studio-leave-active { transition: opacity var(--ink-duration-fast) var(--ink-ease-out); }
.wf-studio-enter-from, .wf-studio-leave-to { opacity: 0; }
</style>
