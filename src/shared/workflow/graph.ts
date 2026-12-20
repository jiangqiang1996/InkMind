// 工作流图校验与节点/边构造（主进程与渲染层共用的纯函数真源）
import { C, compiledRegex } from '../app-config.js'
import { INKMIND_DIR } from '../protocol.js'
import { isSafeRelativePath, normalizePathSegmentForCompare } from '../rel-path.js'
import { agentIds } from '../types/agent.js'
import type {
  WorkflowEdge,
  WorkflowEdgeWhen,
  WorkflowGraph,
  WorkflowNode,
  WorkflowPromptNode,
  WorkflowReviewNode,
  WorkflowViewport,
} from '../types/workflow.js'

export interface ParsedWorkflowGraph {
  graph: WorkflowGraph | null
  errors: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max && !value.includes('\0')
}

function isAgentId(value: unknown): value is string {
  return nonEmptyString(value, C().workflow.agentIdMaxLength) && compiledRegex(C().customAgent.idPattern).test(value.trim())
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isSafeId(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && compiledRegex(C().validation.safeIdPattern).test(value)
}

export function newWorkflowUid(prefix: 'p' | 'r' | 'e'): string {
  const raw = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID().replace(/-/g, '')
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`
  return `${prefix}-${raw.slice(0, 12)}`
}

export function isWorkflowNodeId(value: unknown): value is string {
  return isSafeId(value, C().workflow.nodeIdMaxLength)
}

/** 校验位置对象（节点与视口共用） */
export function normalizeWorkflowPoint(raw: unknown): { x: number; y: number } | null {
  if (!isRecord(raw) || !isFiniteNumber(raw.x) || !isFiniteNumber(raw.y)) return null
  return { x: raw.x, y: raw.y }
}

export function normalizeWorkflowViewport(raw: unknown): WorkflowViewport | null {
  if (!isRecord(raw) || !isFiniteNumber(raw.x) || !isFiniteNumber(raw.y) || !isFiniteNumber(raw.zoom)) return null
  if (raw.zoom <= 0) return null
  return { x: raw.x, y: raw.y, zoom: raw.zoom }
}

/** 解析并严格校验图形态，错误聚合返回（不抛异常，供编辑器与主进程共用） */
export function parseWorkflowGraph(raw: unknown): ParsedWorkflowGraph {
  const errors: string[] = []
  if (!isRecord(raw)) return { graph: null, errors: ['工作流图结构无效'] }
  const rawNodes = raw.nodes
  const rawEdges = raw.edges
  if (!Array.isArray(rawNodes)) errors.push('节点列表无效')
  if (!Array.isArray(rawEdges)) errors.push('连边列表无效')
  if (!Array.isArray(rawNodes) || !Array.isArray(rawEdges)) return { graph: null, errors }

  if (rawNodes.length === 0) errors.push('工作流至少需要一个执行节点')
  if (rawNodes.length > C().workflow.nodesMaxLength) errors.push(`节点数量不能超过 ${C().workflow.nodesMaxLength}`)
  if (rawEdges.length > C().workflow.edgesMaxLength) errors.push(`连边数量不能超过 ${C().workflow.edgesMaxLength}`)

  const nodes: WorkflowNode[] = []
  const nodeIds = new Set<string>()
  for (const [index, item] of rawNodes.entries()) {
    const label = `节点[${index + 1}]`
    if (!isRecord(item)) { errors.push(`${label}结构无效`); continue }
    const id = item.id
    if (!isWorkflowNodeId(id)) { errors.push(`${label} ID 无效`); continue }
    if (nodeIds.has(id)) { errors.push(`节点 ID 重复：${id}`); continue }
    nodeIds.add(id)
    const title = item.title
    if (!nonEmptyString(title, C().workflow.titleMaxLength)) { errors.push(`${label}名称无效`); continue }
    const position = normalizeWorkflowPoint(item.position)
    if (!position) { errors.push(`${label}坐标无效`); continue }

    if (item.kind === 'prompt') {
      const instruction = item.instruction
      if (!nonEmptyString(instruction, C().workflow.instructionMaxLength)) { errors.push(`${label}指令无效`) }
      const agentId = item.agentId
      if (!isAgentId(agentId)) { errors.push(`${label}执行代理无效`) }
      const outputMode = item.outputMode
      if (outputMode !== 'write' && outputMode !== 'readonly') { errors.push(`${label}输出模式无效`) }
      let writes: string[] = []
      if (outputMode === 'write') {
        const rawWrites = item.writes
        if (!Array.isArray(rawWrites) || rawWrites.length === 0 || rawWrites.length > C().workflow.writesMaxLength) {
          errors.push(`${label}产出文件路径无效`)
        } else {
          const normalizedWrites: string[] = []
          for (const path of rawWrites) {
            const normalized = isSafeRelativePath(path) ? path.replaceAll('\\', '/') : null
            if (
              normalized === null
              || normalized.length > C().workflow.pathMaxLength
              || normalized.split('/').some(segment => normalizePathSegmentForCompare(segment) === normalizePathSegmentForCompare(INKMIND_DIR))
            ) {
              errors.push(`${label}产出文件路径无效：${String(path)}`)
              continue
            }
            normalizedWrites.push(normalized)
          }
          writes = [...new Set(normalizedWrites)]
        }
      } else if (item.writes !== undefined && (!Array.isArray(item.writes) || item.writes.length > 0)) {
        errors.push(`${label}只读节点不得声明产出文件`)
      }
      let maxVisits: number | undefined
      if (item.maxVisits !== undefined) {
        if (!Number.isInteger(item.maxVisits) || (item.maxVisits as number) < 1 || (item.maxVisits as number) > C().workflow.maxVisitsLimit) {
          errors.push(`${label}访问次数上限无效`)
        } else {
          maxVisits = item.maxVisits as number
        }
      }
      if (typeof instruction !== 'string' || typeof agentId !== 'string' || (outputMode !== 'write' && outputMode !== 'readonly')) continue
      const node: WorkflowPromptNode = {
        id,
        kind: 'prompt',
        title: title.trim(),
        position,
        instruction: typeof instruction === 'string' ? instruction.trim() : '',
        agentId: typeof agentId === 'string' ? agentId.trim() : '',
        outputMode: outputMode === 'write' ? 'write' : 'readonly',
        writes,
        ...(maxVisits === undefined ? {} : { maxVisits }),
      }
      nodes.push(node)
    } else if (item.kind === 'review') {
      const criteria = item.criteria
      if (!nonEmptyString(criteria, C().workflow.criteriaMaxLength)) errors.push(`${label}审查标准无效`)
      let agentId: string | undefined
      if (item.agentId !== undefined && item.agentId !== null) {
        if (!isAgentId(item.agentId)) errors.push(`${label}审查代理无效`)
        else agentId = item.agentId.trim()
      }
      const node: WorkflowReviewNode = {
        id,
        kind: 'review',
        title: title.trim(),
        position,
        criteria: typeof criteria === 'string' ? criteria.trim() : '',
        ...(agentId === undefined ? {} : { agentId }),
      }
      nodes.push(node)
    } else {
      errors.push(`${label}形态无效`)
    }
  }

  const edges: WorkflowEdge[] = []
  const edgeIds = new Set<string>()
  for (const [index, item] of rawEdges.entries()) {
    const label = `连边[${index + 1}]`
    if (!isRecord(item)) { errors.push(`${label}结构无效`); continue }
    if (!isSafeId(item.id, C().workflow.nodeIdMaxLength) || edgeIds.has(item.id)) { errors.push(`${label} ID 无效或重复`); continue }
    if (typeof item.from !== 'string' || typeof item.to !== 'string') { errors.push(`${label}端点无效`); continue }
    const when = item.when
    if (when !== 'always' && when !== 'pass' && when !== 'fail') { errors.push(`${label}条件无效`); continue }
    if (!nodeIds.has(item.from) || !nodeIds.has(item.to)) { errors.push(`${label}指向不存在的节点`); continue }
    edgeIds.add(item.id)
    edges.push({ id: item.id, from: item.from, to: item.to, when })
  }

  const entryNodeId = typeof raw.entryNodeId === 'string' ? raw.entryNodeId : ''
  if (!entryNodeId || !nodeIds.has(entryNodeId)) {
    errors.push('入口节点无效')
  }

  const graph: WorkflowGraph = { entryNodeId, nodes, edges }
  if (errors.length === 0) errors.push(...validateWorkflowGraph(graph))
  return { graph: errors.length === 0 ? graph : null, errors }
}

/** 结构校验：配对、连边规则、可达性与成功终点（允许成环） */
export function validateWorkflowGraph(graph: WorkflowGraph): string[] {
  const errors: string[] = []
  const byId = new Map(graph.nodes.map(node => [node.id, node]))
  if (graph.nodes.length === 0) return ['工作流至少需要一个执行节点']
  const entry = byId.get(graph.entryNodeId)
  if (!entry || entry.kind !== 'prompt') errors.push('入口节点必须是执行节点')

  // 内置代理成员资格（自定义代理由主进程在保存/运行时叠加校验）
  const knownAgents = agentIds()
  for (const node of graph.nodes) {
    const agentId = node.kind === 'prompt' ? node.agentId : node.agentId
    if (agentId && knownAgents.size > 0 && !knownAgents.has(agentId) && !compiledRegex(C().customAgent.idPattern).test(agentId)) {
      errors.push(`节点「${node.title}」的代理无效：${agentId}`)
    }
  }

  const incoming = new Map<string, WorkflowEdge[]>(graph.nodes.map(node => [node.id, []]))
  const outgoing = new Map<string, WorkflowEdge[]>(graph.nodes.map(node => [node.id, []]))
  for (const edge of graph.edges) {
    if (!byId.has(edge.from) || !byId.has(edge.to)) { errors.push('连边指向不存在的节点'); continue }
    incoming.get(edge.to)!.push(edge)
    outgoing.get(edge.from)!.push(edge)
  }

  for (const node of graph.nodes) {
    const outs = outgoing.get(node.id)!
    const ins = incoming.get(node.id)!
    if (node.kind === 'prompt') {
      if (outs.length !== 1) {
        errors.push(`执行节点「${node.title}」必须且只能连接一个审查节点`)
      } else {
        const edge = outs[0]!
        const target = byId.get(edge.to)
        if (edge.when !== 'always' || !target || target.kind !== 'review') {
          errors.push(`执行节点「${node.title}」只能以无条件边连到审查节点`)
        }
      }
      for (const edge of ins) {
        const source = byId.get(edge.from)
        if (!source || source.kind !== 'review' || edge.when === 'always') {
          errors.push(`执行节点「${node.title}」只能由审查节点的通过/未通过边进入`)
          break
        }
      }
    } else {
      if (ins.length !== 1) {
        errors.push(`审查节点「${node.title}」必须且只能审查一个执行节点`)
      } else {
        const source = byId.get(ins[0]!.from)
        if (!source || source.kind !== 'prompt' || ins[0]!.when !== 'always') {
          errors.push(`审查节点「${node.title}」必须只接收配套执行节点的无条件边`)
        }
      }
      let passCount = 0
      let failCount = 0
      for (const edge of outs) {
        if (edge.when === 'pass') passCount += 1
        else if (edge.when === 'fail') failCount += 1
        else { errors.push(`审查节点「${node.title}」只能使用通过/未通过条件边`); continue }
        const target = byId.get(edge.to)
        if (!target || target.kind !== 'prompt') errors.push(`审查节点「${node.title}」的条件边只能指向执行节点`)
      }
      if (passCount > 1) errors.push(`审查节点「${node.title}」最多只能有一条通过边`)
      if (failCount > 1) errors.push(`审查节点「${node.title}」最多只能有一条未通过边`)
    }
  }

  // 可达性 + 成功终点
  if (entry && entry.kind === 'prompt') {
    const reached = new Set<string>()
    const stack = [entry.id]
    while (stack.length > 0) {
      const id = stack.pop()!
      if (reached.has(id)) continue
      reached.add(id)
      for (const edge of outgoing.get(id) ?? []) stack.push(edge.to)
    }
    for (const node of graph.nodes) {
      if (!reached.has(node.id)) errors.push(`节点「${node.title}」从入口不可达`)
    }
    let hasSuccessExit = false
    for (const node of graph.nodes) {
      if (node.kind !== 'review' || !reached.has(node.id)) continue
      if (!(outgoing.get(node.id) ?? []).some(edge => edge.when === 'pass')) hasSuccessExit = true
    }
    if (!hasSuccessExit) errors.push('工作流没有可达的成功终点（至少需要一个不连通过边的审查节点）')
  }
  return errors
}

export function normalizeWorkflowGraph(raw: unknown): WorkflowGraph {
  const parsed = parseWorkflowGraph(raw)
  if (!parsed.graph) throw new Error(parsed.errors[0] ?? '工作流图无效')
  return parsed.graph
}

/** 配套审查节点（每个执行节点的唯一 always 出边终点） */
export function pairedReviewNode(graph: WorkflowGraph, promptId: string): WorkflowReviewNode | undefined {
  const edge = graph.edges.find(item => item.from === promptId && item.when === 'always')
  if (!edge) return undefined
  const target = graph.nodes.find(node => node.id === edge.to)
  return target?.kind === 'review' ? target : undefined
}

export function reviewedPromptNode(graph: WorkflowGraph, reviewId: string): WorkflowPromptNode | undefined {
  const edge = graph.edges.find(item => item.to === reviewId && item.when === 'always')
  if (!edge) return undefined
  const source = graph.nodes.find(node => node.id === edge.from)
  return source?.kind === 'prompt' ? source : undefined
}

export function reviewOutgoingEdge(graph: WorkflowGraph, reviewId: string, when: 'pass' | 'fail'): WorkflowEdge | undefined {
  return graph.edges.find(edge => edge.from === reviewId && edge.when === when)
}

/** 新建工作流的初始图：一个执行节点 + 配套审查节点（未通过自动回到执行节点） */
export function starterWorkflowGraph(agentId = C().workflow.defaultAgentId): WorkflowGraph {
  const promptId = newWorkflowUid('p')
  const reviewId = newWorkflowUid('r')
  const pairEdge = newWorkflowUid('e')
  const failEdge = newWorkflowUid('e')
  const ui = C().workflow.ui
  return {
    entryNodeId: promptId,
    nodes: [
      {
        id: promptId,
        kind: 'prompt',
        title: ui.defaultPromptTitle,
        position: { x: 80, y: 160 },
        instruction: ui.defaultPromptInstruction,
        agentId,
        outputMode: 'readonly',
        writes: [],
      } satisfies WorkflowPromptNode,
      {
        id: reviewId,
        kind: 'review',
        title: ui.defaultReviewTitle,
        position: { x: 460, y: 160 },
        criteria: ui.defaultReviewCriteria,
        agentId: C().workflow.defaultReviewerAgentId,
      } satisfies WorkflowReviewNode,
    ],
    edges: [
      { id: pairEdge, from: promptId, to: reviewId, when: 'always' },
      { id: failEdge, from: reviewId, to: promptId, when: 'fail' },
    ],
  }
}

/** 在现有图末尾追加一对执行+审查节点，并自动接到当前末端（若提供 tailReviewId） */
export function appendPromptPair(
  graph: WorkflowGraph,
  options: { title: string; instruction: string; agentId: string; criteria: string; reviewerAgentId?: string; position: { x: number; y: number }; tailReviewId?: string },
): { graph: WorkflowGraph; promptId: string; reviewId: string } {
  const promptId = newWorkflowUid('p')
  const reviewId = newWorkflowUid('r')
  const newNodes: WorkflowNode[] = [
    {
      id: promptId,
      kind: 'prompt',
      title: options.title,
      position: options.position,
      instruction: options.instruction,
      agentId: options.agentId,
      outputMode: 'readonly',
      writes: [],
    },
    {
      id: reviewId,
      kind: 'review',
      title: options.title ? `${options.title} · 审查` : C().workflow.ui.defaultReviewTitle,
      position: { x: options.position.x + 380, y: options.position.y },
      criteria: options.criteria,
      ...(options.reviewerAgentId ? { agentId: options.reviewerAgentId } : {}),
    },
  ]
  const newEdges: WorkflowEdge[] = [
    { id: newWorkflowUid('e'), from: promptId, to: reviewId, when: 'always' },
    { id: newWorkflowUid('e'), from: reviewId, to: promptId, when: 'fail' },
  ]
  const edges = [...graph.edges]
  if (options.tailReviewId) {
    const existingPass = edges.find(edge => edge.from === options.tailReviewId && edge.when === 'pass')
    if (existingPass) {
      // 选中的审查节点已在链中：把新节点插入其后（原通过边改指向新执行节点，新审查节点再指回原后继）
      edges[edges.indexOf(existingPass)] = { ...existingPass, to: promptId }
      edges.push({ id: newWorkflowUid('e'), from: reviewId, to: existingPass.to, when: 'pass' })
    } else {
      edges.push({ id: newWorkflowUid('e'), from: options.tailReviewId, to: promptId, when: 'pass' })
    }
  }
  // 新建工作流时若还没有 tail，第一对自动成为入口；调用方对空图负责另行处理
  return {
    graph: { entryNodeId: graph.entryNodeId || promptId, nodes: [...graph.nodes, ...newNodes], edges: [...edges, ...newEdges] },
    promptId,
    reviewId,
  }
}

/** 删除一对执行+审查节点及其全部连边；外部指向被删执行节点的条件边改接到其原通过后继，入口被删时改选剩余执行节点 */
export function removePromptPair(graph: WorkflowGraph, promptId: string): WorkflowGraph {
  const review = pairedReviewNode(graph, promptId)
  const reviewId = review?.id
  const removeIds = new Set([promptId, ...(reviewId ? [reviewId] : [])])
  const successor = reviewId
    ? graph.edges.find(edge => edge.from === reviewId && edge.when === 'pass')?.to
    : undefined
  const edges: WorkflowEdge[] = []
  for (const edge of graph.edges) {
    if (removeIds.has(edge.from)) continue
    if (removeIds.has(edge.to)) {
      if (successor && !removeIds.has(successor)) edges.push({ ...edge, to: successor })
      continue
    }
    edges.push(edge)
  }
  return {
    entryNodeId: graph.entryNodeId === promptId ? (graph.nodes.find(node => node.kind === 'prompt' && !removeIds.has(node.id))?.id ?? '') : graph.entryNodeId,
    nodes: graph.nodes.filter(node => !removeIds.has(node.id)),
    edges,
  }
}

export function isConditionalEdge(when: WorkflowEdgeWhen): boolean {
  return when === 'pass' || when === 'fail'
}
