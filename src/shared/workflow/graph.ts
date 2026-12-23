// 工作流图校验、节点/边构造与布局（主进程与渲染层共用的纯函数真源）
import { C, compiledRegex } from '../app-config.js'
import { INKMIND_DIR } from '../protocol.js'
import { isSafeRelativePath, normalizePathSegmentForCompare } from '../rel-path.js'
import { agentIds } from '../types/agent.js'
import type { WorkKind } from '../work-kind.js'
import { WORKFLOW_ITEM_PLACEHOLDER } from '../types/workflow.js'
import type {
  WorkflowDecisionNode,
  WorkflowEdge,
  WorkflowEdgeWhen,
  WorkflowGraph,
  WorkflowLoopNode,
  WorkflowNode,
  WorkflowNodeKind,
  WorkflowPoint,
  WorkflowPromptNode,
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

export function newWorkflowUid(prefix: 'p' | 'd' | 'l' | 'e'): string {
  const raw = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID().replace(/-/g, '')
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`
  return `${prefix}-${raw.slice(0, 12)}`
}

export function isWorkflowNodeId(value: unknown): value is string {
  return isSafeId(value, C().workflow.nodeIdMaxLength)
}

/** 校验位置对象（节点与视口共用） */
export function normalizeWorkflowPoint(raw: unknown): WorkflowPoint | null {
  if (!isRecord(raw) || !isFiniteNumber(raw.x) || !isFiniteNumber(raw.y)) return null
  return { x: raw.x, y: raw.y }
}

export function normalizeWorkflowViewport(raw: unknown): WorkflowViewport | null {
  if (!isRecord(raw) || !isFiniteNumber(raw.x) || !isFiniteNumber(raw.y) || !isFiniteNumber(raw.zoom)) return null
  if (raw.zoom <= 0) return null
  return { x: raw.x, y: raw.y, zoom: raw.zoom }
}

export function hasWorkflowItemPlaceholder(text: string): boolean {
  return text.includes(WORKFLOW_ITEM_PLACEHOLDER)
}

/** 将 {{item}} 占位符替换为当前循环项（函数式替换防 $ 序列注入） */
export function resolveWorkflowItemTemplate(template: string, item: string): string {
  return template.replaceAll(WORKFLOW_ITEM_PLACEHOLDER, () => item)
}

/** 写入路径模板校验：允许 {{item}} 与参数占位符 {{key}}，替换为占位段后必须仍是合法的工作空间相对路径。
 *  以 / 结尾的目录级声明（如 集纲/）表示节点可写该目录下运行期才确定文件名的产物。 */
export function normalizeArtifactTemplatePath(raw: unknown): { path: string } | { error: string } {
  if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0')) return { error: '路径为空或非法' }
  const normalized = raw.trim().replaceAll('\\', '/')
  if (normalized.length > C().workflow.pathMaxLength) return { error: '路径过长' }
  const dirScope = normalized.endsWith('/')
  const target = dirScope ? normalized.slice(0, -1) : normalized
  if (!target) return { error: '路径为空或非法' }
  const probe = target.replace(/\{\{[^{}\/\\]{1,128}\}\}/g, 'item')
  if (!isSafeRelativePath(probe)) return { error: '路径越界或形态非法' }
  if (probe.split('/').some(segment => normalizePathSegmentForCompare(segment) === normalizePathSegmentForCompare(INKMIND_DIR))) {
    return { error: '不得写入配置目录' }
  }
  return { path: normalized }
}

/** 写入路径是否命中声明：精确路径，或以 / 结尾的目录级声明（目录声明覆盖其下任意产物，如 集纲/）。
 *  session 写守卫与工具权限判定共用同一口径，避免两处对目录声明的解释漂移。 */
export function matchesDeclaredWrite(declaredWrites: readonly string[], relPath: string): boolean {
  const normalized = relPath.replaceAll('\\', '/')
  return declaredWrites.some(entry => {
    const declared = entry.replaceAll('\\', '/')
    return declared === normalized || (declared.endsWith('/') && normalized.startsWith(declared))
  })
}

function normalizeLoopItems(raw: unknown, label: string, errors: string[]): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > C().workflow.loopItemsMaxLength) {
    errors.push(`${label}循环项列表无效（需要 1–${C().workflow.loopItemsMaxLength} 项）`)
    return []
  }
  const items: string[] = []
  for (const [index, value] of raw.entries()) {
    if (typeof value !== 'string') {
      errors.push(`${label}循环项[${index + 1}]无效`)
      continue
    }
    const trimmed = value.trim()
    if (!trimmed || trimmed.length > C().workflow.loopItemMaxLength || trimmed.includes('\0') || /[\r\n]/.test(trimmed)
      || trimmed.includes('{{') || trimmed.includes('}}')) {
      errors.push(`${label}循环项[${index + 1}]无效`)
      continue
    }
    items.push(trimmed)
  }
  return items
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

  if (rawNodes.length === 0) errors.push('工作流至少需要一个节点')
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
      if (!nonEmptyString(instruction, C().workflow.instructionMaxLength)) errors.push(`${label}指令无效`)
      const agentId = item.agentId
      if (!isAgentId(agentId)) errors.push(`${label}执行代理无效`)
      const outputMode = item.outputMode
      if (outputMode !== 'write' && outputMode !== 'readonly') errors.push(`${label}输出模式无效`)
      let writes: string[] = []
      if (outputMode === 'write') {
        const rawWrites = item.writes
        if (!Array.isArray(rawWrites) || rawWrites.length === 0 || rawWrites.length > C().workflow.writesMaxLength) {
          errors.push(`${label}产出文件路径无效`)
        } else {
          const normalizedWrites: string[] = []
          for (const path of rawWrites) {
            const normalized = normalizeArtifactTemplatePath(path)
            if ('error' in normalized) {
              errors.push(`${label}产出文件路径无效：${String(path)}`)
              continue
            }
            normalizedWrites.push(normalized.path)
          }
          writes = [...new Set(normalizedWrites)]
        }
      } else if (item.writes !== undefined && (!Array.isArray(item.writes) || item.writes.length > 0)) {
        errors.push(`${label}只读节点不得声明产出文件`)
      }
      if (typeof instruction !== 'string' || !isAgentId(agentId) || (outputMode !== 'write' && outputMode !== 'readonly')) continue
      const node: WorkflowPromptNode = {
        id,
        kind: 'prompt',
        title: title.trim(),
        position,
        instruction: instruction.trim(),
        agentId: agentId.trim(),
        outputMode,
        writes,
      }
      nodes.push(node)
    } else if (item.kind === 'decision') {
      const instruction = item.instruction
      if (!nonEmptyString(instruction, C().workflow.instructionMaxLength)) errors.push(`${label}判断提示词无效`)
      let agentId: string | undefined
      if (item.agentId !== undefined && item.agentId !== null) {
        if (!isAgentId(item.agentId)) errors.push(`${label}判断代理无效`)
        else agentId = item.agentId.trim()
      }
      if (typeof instruction !== 'string') continue
      const node: WorkflowDecisionNode = {
        id,
        kind: 'decision',
        title: title.trim(),
        position,
        instruction: instruction.trim(),
        ...(agentId === undefined ? {} : { agentId }),
      }
      nodes.push(node)
    } else if (item.kind === 'loop') {
      const items = normalizeLoopItems(item.items, label, errors)
      const node: WorkflowLoopNode = {
        id,
        kind: 'loop',
        title: title.trim(),
        position,
        items,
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

/** 结构校验：入口、自由连线规则、可达性与成功终点（允许任意循环，不限制访问次数） */
export function validateWorkflowGraph(graph: WorkflowGraph): string[] {
  const errors: string[] = []
  const byId = new Map(graph.nodes.map(node => [node.id, node]))
  if (graph.nodes.length === 0) return ['工作流至少需要一个节点']
  if (!byId.has(graph.entryNodeId)) errors.push('入口节点无效')

  // 内置代理成员资格（自定义代理由主进程在保存/运行时叠加校验）
  const knownAgents = agentIds()
  for (const node of graph.nodes) {
    const agentId = node.kind === 'prompt' ? node.agentId : node.kind === 'decision' ? node.agentId : undefined
    if (agentId && knownAgents.size > 0 && !knownAgents.has(agentId) && !compiledRegex(C().customAgent.idPattern).test(agentId)) {
      errors.push(`节点「${node.title}」的代理无效：${agentId}`)
    }
  }

  const incoming = new Map<string, WorkflowEdge[]>(graph.nodes.map(node => [node.id, []]))
  const outgoing = new Map<string, WorkflowEdge[]>(graph.nodes.map(node => [node.id, []]))
  for (const edge of graph.edges) {
    if (!byId.has(edge.from) || !byId.has(edge.to)) { errors.push('连边指向不存在的节点'); continue }
    if (edge.from === edge.to) errors.push(`节点「${byId.get(edge.from)!.title}」不能连接到自身`)
    incoming.get(edge.to)!.push(edge)
    outgoing.get(edge.from)!.push(edge)
  }

  for (const node of graph.nodes) {
    const outs = outgoing.get(node.id)!
    if (node.kind === 'prompt') {
      if (outs.length > 1) errors.push(`执行节点「${node.title}」最多只能有一条出边`)
      if (outs.some(edge => edge.when !== 'always')) errors.push(`执行节点「${node.title}」的出边必须是无条件边`)
    } else if (node.kind === 'decision') {
      const passCount = outs.filter(edge => edge.when === 'pass').length
      const failCount = outs.filter(edge => edge.when === 'fail').length
      if (outs.some(edge => edge.when === 'always')) errors.push(`判断节点「${node.title}」不能使用无条件边`)
      if (passCount > 1) errors.push(`判断节点「${node.title}」最多只能有一条真分支`)
      if (failCount > 1) errors.push(`判断节点「${node.title}」最多只能有一条假分支`)
    } else {
      const bodyCount = outs.filter(edge => edge.when === 'always').length
      const exitCount = outs.filter(edge => edge.when === 'pass').length
      if (outs.some(edge => edge.when === 'fail')) errors.push(`循环节点「${node.title}」不能使用假分支边`)
      if (bodyCount !== 1) errors.push(`循环节点「${node.title}」必须且只能连接一条循环体边`)
      if (exitCount > 1) errors.push(`循环节点「${node.title}」最多只能有一条完成出口`)
    }
  }

  // 可达性 + 成功终点
  const entry = byId.get(graph.entryNodeId)
  if (entry) {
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
      if (!reached.has(node.id)) continue
      const outs = outgoing.get(node.id) ?? []
      if (node.kind === 'prompt' && outs.length === 0) hasSuccessExit = true
      else if (node.kind === 'decision' && !outs.some(edge => edge.when === 'pass')) hasSuccessExit = true
      else if (node.kind === 'loop' && !outs.some(edge => edge.when === 'pass')) hasSuccessExit = true
    }
    if (!hasSuccessExit) errors.push('工作流没有可达的成功终点（需要至少一个无出边的执行节点、无真分支的判断节点或无完成出口的循环节点）')
  }
  return errors
}

export function normalizeWorkflowGraph(raw: unknown): WorkflowGraph {
  const parsed = parseWorkflowGraph(raw)
  if (!parsed.graph) throw new Error(parsed.errors[0] ?? '工作流图无效')
  return parsed.graph
}

export function outgoingEdges(graph: WorkflowGraph, nodeId: string): WorkflowEdge[] {
  return graph.edges.filter(edge => edge.from === nodeId)
}

export function incomingEdges(graph: WorkflowGraph, nodeId: string): WorkflowEdge[] {
  return graph.edges.filter(edge => edge.to === nodeId)
}

export function outgoingEdge(graph: WorkflowGraph, nodeId: string, when: WorkflowEdgeWhen): WorkflowEdge | undefined {
  return graph.edges.find(edge => edge.from === nodeId && edge.when === when)
}

/** 指定作品领域的默认工作流代理（执行/判断缺省代理的唯一来源） */
export function workflowDefaultAgentId(kind: WorkKind): string {
  return kind === 'screenplay' ? C().agents.screenplayGeneralId : C().agents.novelGeneralId
}

/** 新建空白工作流的初始图：单个只读执行节点（无出边即成功终点） */
export function starterWorkflowGraph(projectKind: WorkKind = 'novel'): WorkflowGraph {
  const promptId = newWorkflowUid('p')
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
        agentId: workflowDefaultAgentId(projectKind),
        outputMode: 'readonly',
        writes: [],
      } satisfies WorkflowPromptNode,
    ],
    edges: [],
  }
}

/** 删除任意节点集合及其全部连边；入口被删时改选剩余第一个节点 */
export function removeWorkflowNodes(graph: WorkflowGraph, nodeIds: readonly string[]): WorkflowGraph {
  const removeIds = new Set(nodeIds)
  const nodes = graph.nodes.filter(node => !removeIds.has(node.id))
  const edges = graph.edges.filter(edge => !removeIds.has(edge.from) && !removeIds.has(edge.to))
  const entryNodeId = removeIds.has(graph.entryNodeId) ? (nodes[0]?.id ?? '') : graph.entryNodeId
  return { entryNodeId, nodes, edges }
}

export function removeWorkflowEdges(graph: WorkflowGraph, edgeIds: readonly string[]): WorkflowGraph {
  const removeIds = new Set(edgeIds)
  return { ...graph, edges: graph.edges.filter(edge => !removeIds.has(edge.id)) }
}

/** 复制节点（生成新 ID，保留全部配置与位置偏移） */
export function cloneWorkflowNode(node: WorkflowNode, offset: WorkflowPoint = { x: 40, y: 40 }): WorkflowNode {
  const prefix = node.kind === 'prompt' ? 'p' : node.kind === 'decision' ? 'd' : 'l'
  const id = newWorkflowUid(prefix)
  const position = { x: node.position.x + offset.x, y: node.position.y + offset.y }
  if (node.kind === 'prompt') return { ...node, id, position, writes: [...node.writes] }
  if (node.kind === 'decision') return { ...node, id, position }
  return { ...node, id, position, items: [...node.items] }
}

/** 自动布局：按最小层深（考虑循环出口在循环体之后）分层排布，返回新图 */
export function autoLayoutWorkflowGraph(graph: WorkflowGraph): WorkflowGraph {
  const byId = new Map(graph.nodes.map(node => [node.id, node]))
  const distances = new Map<string, number>()
  if (byId.has(graph.entryNodeId)) {
    const queue: Array<{ id: string; depth: number }> = [{ id: graph.entryNodeId, depth: 0 }]
    while (queue.length > 0) {
      const current = queue.shift()!
      const previous = distances.get(current.id)
      if (previous !== undefined && previous <= current.depth) continue
      distances.set(current.id, current.depth)
      const source = byId.get(current.id)
      for (const edge of graph.edges) {
        if (edge.from !== current.id) continue
        const weight = source?.kind === 'loop' && edge.when === 'pass' ? 2 : 1
        queue.push({ id: edge.to, depth: current.depth + weight })
      }
    }
  }
  const maxKnown = Math.max(0, ...distances.values())
  for (const node of graph.nodes) if (!distances.has(node.id)) distances.set(node.id, maxKnown + 1)
  const layers = new Map<number, string[]>()
  for (const node of graph.nodes) {
    const layer = distances.get(node.id) ?? 0
    const bucket = layers.get(layer) ?? []
    bucket.push(node.id)
    layers.set(layer, bucket)
  }
  const positions = new Map<string, WorkflowPoint>()
  for (const [layer, ids] of layers) {
    ids.forEach((id, row) => {
      positions.set(id, { x: 80 + layer * 320, y: 80 + row * 190 })
    })
  }
  return {
    ...graph,
    nodes: graph.nodes.map(node => ({ ...node, position: positions.get(node.id) ?? node.position })),
  }
}

export function isConditionalEdge(when: WorkflowEdgeWhen): boolean {
  return when === 'pass' || when === 'fail'
}

export function nodeKindLabel(kind: WorkflowNodeKind): string {
  if (kind === 'prompt') return '执行'
  if (kind === 'decision') return '判断'
  return '循环'
}
