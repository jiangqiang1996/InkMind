// 工作流定义存储（画布图 CRUD 与落盘校验单一实现）
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { C, compiledRegex } from '../../shared/app-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { agentLabels } from '../../shared/types/agent.js'
import {
  WORKFLOW_SCHEMA_VERSION,
  type WorkflowDefinition,
  type WorkflowGraph,
  type WorkflowParameter,
  type WorkflowViewport,
} from '../../shared/types/workflow.js'
import { agentDomainOf, type WorkKind } from '../../shared/work-kind.js'
import { normalizeWorkflowViewport, parseWorkflowGraph, starterWorkflowGraph, workflowDefaultAgentId } from '../../shared/workflow/graph.js'
import { normalizeWorkflowParameters } from '../../shared/workflow/parameters.js'
import { getWorkflowTemplate } from '../../shared/workflow/templates.js'
import { writeJson } from '../fs/json-ops.js'
import { listCustomAgents } from '../fs/custom-agent-store.js'
import { defaultScopeFor, effectiveScopes } from '../fs/agent-config.js'
import { writeLog } from '../logger.js'

export function workflowsDir(cwd: string): string {
  return join(cwd, INKMIND_DIR, C().paths.workflowsDir)
}

function isSafeWorkflowId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 100 && compiledRegex(C().validation.safeIdPattern).test(value)
}

function validateName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > C().workflow.nameMaxLength || value.includes('\0')) {
    throw new Error('工作流名称无效')
  }
  return value.trim()
}

export function validateDescription(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > C().workflow.descriptionMaxLength || value.includes('\0')) {
    throw new Error('工作流描述无效')
  }
  return value
}

function parseRecord(raw: unknown, novelId: string, fileHint?: string): WorkflowDefinition | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Partial<WorkflowDefinition>
  const expectedId = fileHint ? basename(fileHint).replace(/\.json$/, '') : undefined
  if (record.schemaVersion !== WORKFLOW_SCHEMA_VERSION || !isSafeWorkflowId(record.id) || (expectedId !== undefined && record.id !== expectedId)) {
    return null
  }
  if (typeof record.createdAt !== 'string' || typeof record.updatedAt !== 'string') return null
  try {
    const name = validateName(record.name)
    const description = validateDescription(record.description)
    const parsed = parseWorkflowGraph(record.graph)
    if (!parsed.graph) return null
    let parameters: WorkflowParameter[] | undefined
    if (record.parameters !== undefined) {
      const normalized = normalizeWorkflowParameters(record.parameters)
      if (normalized.errors.length > 0) return null
      if (normalized.parameters.length > 0) parameters = normalized.parameters
    }
    let viewport: WorkflowViewport | undefined
    if (record.viewport !== undefined) {
      const normalized = normalizeWorkflowViewport(record.viewport)
      if (!normalized) return null
      viewport = normalized
    }
    return {
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      id: record.id,
      novelId,
      name,
      ...(description !== undefined ? { description } : {}),
      graph: parsed.graph,
      ...(parameters ? { parameters } : {}),
      ...(viewport ? { viewport } : {}),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    }
  } catch (error) {
    console.warn(`[workflow-definition-store] 工作流记录校验失败，已忽略${fileHint ? `: ${fileHint}` : ''}`, error)
    return null
  }
}

export async function listWorkflows(cwd: string, novelId: string): Promise<WorkflowDefinition[]> {
  const dir = workflowsDir(cwd)
  let files: string[]
  try {
    files = await readdir(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[workflow-definition-store] 工作流目录读取失败:', error)
    return []
  }
  const parsed = await Promise.all(files.map(async file => {
    if (!file.endsWith('.json')) return null
    try {
      return parseRecord(JSON.parse(await readFile(join(dir, file), 'utf-8')) as unknown, novelId, join(dir, file))
    } catch (error) {
      console.warn(`[workflow-definition-store] 工作流文件读取失败，已跳过: ${file}`, error)
      return null
    }
  }))
  return parsed.filter((item): item is WorkflowDefinition => item !== null).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

export async function getWorkflow(cwd: string, novelId: string, workflowId: string): Promise<WorkflowDefinition | null> {
  if (!isSafeWorkflowId(workflowId)) throw new Error('工作流 ID 无效')
  try {
    return parseRecord(JSON.parse(await readFile(join(workflowsDir(cwd), `${workflowId}.json`), 'utf-8')) as unknown, novelId, `${workflowId}.json`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      writeLog('warn', 'workflow', `workflow_read_failed id=${workflowId} detail=${String(error)}`)
    }
    return null
  }
}

const updateQueues = new Map<string, Promise<unknown>>()
function withUpdateLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = updateQueues.get(key) ?? Promise.resolve()
  const result = previous.then(task)
  const tracked = result.catch(() => undefined)
  updateQueues.set(key, tracked)
  void tracked.then(() => { if (updateQueues.get(key) === tracked) updateQueues.delete(key) })
  return result
}

export async function createWorkflow(
  cwd: string,
  input: { novelId: string; name: string; description?: string; templateId?: string; projectKind: WorkKind; agentDir: string },
): Promise<WorkflowDefinition> {
  const dir = workflowsDir(cwd)
  await mkdir(dir, { recursive: true })
  const now = new Date().toISOString()
  let graph = starterWorkflowGraph(input.projectKind)
  let description = input.description === undefined ? undefined : validateDescription(input.description)
  let parameters: WorkflowParameter[] | undefined
  if (input.templateId !== undefined) {
    const template = getWorkflowTemplate(input.templateId)
    if (!template) throw new Error('工作流模板不存在')
    if (template.projectKind !== input.projectKind) {
      throw new Error(`模板「${template.name}」不适用于当前${input.projectKind === 'screenplay' ? '剧本' : '小说'}项目`)
    }
    const parsed = parseWorkflowGraph(template.buildGraph())
    if (!parsed.graph) throw new Error(parsed.errors[0] ?? '工作流模板图无效')
    graph = parsed.graph
    if (description === undefined) description = template.description
    if (template.parameters && template.parameters.length > 0) {
      const normalized = normalizeWorkflowParameters(template.parameters)
      if (normalized.errors.length > 0) throw new Error(normalized.errors[0] ?? '工作流模板参数无效')
      parameters = normalized.parameters
    }
  }
  await assertWorkflowAgentsRegistered(input.agentDir, graph, input.projectKind)
  const definition: WorkflowDefinition = {
    schemaVersion: WORKFLOW_SCHEMA_VERSION,
    id: randomUUID(),
    novelId: input.novelId,
    name: validateName(input.name),
    ...(description !== undefined ? { description } : {}),
    graph,
    ...(parameters ? { parameters } : {}),
    createdAt: now,
    updatedAt: now,
  }
  await writeJson(join(dir, `${definition.id}.json`), definition)
  return definition
}

export async function updateWorkflow(
  cwd: string,
  input: {
    novelId: string
    workflowId: string
    name?: string
    description?: string
    graph?: unknown
    parameters?: unknown
    viewport?: unknown
  },
): Promise<WorkflowDefinition> {
  return withUpdateLock(String(input.workflowId), async () => {
    const existing = await getWorkflow(cwd, input.novelId, input.workflowId)
    if (!existing) throw new Error('工作流不存在')
    let graph: WorkflowGraph = existing.graph
    if (input.graph !== undefined) {
      const parsed = parseWorkflowGraph(input.graph)
      if (!parsed.graph) throw new Error(parsed.errors[0] ?? '工作流图无效')
      graph = parsed.graph
    }
    let viewport = existing.viewport
    if (input.viewport !== undefined) {
      const normalized = normalizeWorkflowViewport(input.viewport)
      if (!normalized) throw new Error('画布视口无效')
      viewport = normalized
    }
    let parameters = existing.parameters
    if (input.parameters !== undefined) {
      const normalized = normalizeWorkflowParameters(input.parameters)
      if (normalized.errors.length > 0) throw new Error(normalized.errors[0] ?? '运行参数无效')
      parameters = normalized.parameters.length > 0 ? normalized.parameters : undefined
    }
    const updated: WorkflowDefinition = {
      ...existing,
      name: input.name === undefined ? existing.name : validateName(input.name),
      ...(input.description === undefined ? (existing.description !== undefined ? { description: existing.description } : {}) : { description: validateDescription(input.description) }),
      graph,
      ...(viewport ? { viewport } : {}),
      updatedAt: new Date().toISOString(),
    }
    if (parameters && parameters.length > 0) updated.parameters = parameters
    else delete updated.parameters
    await writeJson(join(workflowsDir(cwd), `${input.workflowId}.json`), updated)
    return updated
  })
}

export async function deleteWorkflow(cwd: string, novelId: string, workflowId: string): Promise<boolean> {
  return withUpdateLock(workflowId, async () => {
    const existing = await getWorkflow(cwd, novelId, workflowId)
    if (!existing) return false
    try {
      await rm(join(workflowsDir(cwd), `${workflowId}.json`), { force: true })
      return true
    } catch (error) {
      console.warn('[workflow-definition-store] 工作流删除失败:', error)
      return false
    }
  })
}

/** 代理成员资格、领域与作用域裁决（工作流内只允许当前作品领域的代理，不跨领域） */
export async function assertWorkflowAgentsRegistered(inkmindDir: string, graph: WorkflowGraph, projectKind: WorkKind): Promise<void> {
  const labels = agentLabels()
  const [customAgents, scopes] = await Promise.all([listCustomAgents(inkmindDir), effectiveScopes(inkmindDir)])
  const customById = new Map(customAgents.map(agent => [agent.id, agent]))
  for (const node of graph.nodes) {
    if (node.kind === 'loop') continue
    const agentId = node.kind === 'prompt'
      ? node.agentId
      : (node.agentId ?? workflowDefaultAgentId(projectKind))
    if (Object.hasOwn(labels, agentId)) {
      const domain = agentDomainOf(agentId)
      const scope = scopes[agentId] ?? defaultScopeFor(agentId)
      if (domain !== projectKind || (scope !== 'novel' && scope !== 'both')) {
        writeLog('warn', 'workflow', `node_agent_rejected reason=domain agent=${agentId} domain=${domain ?? ''} scope=${scope} node=${node.id}`)
        throw new Error(`节点「${node.title}」的代理不适用于当前${projectKind === 'screenplay' ? '剧本' : '小说'}项目：${agentId}`)
      }
      continue
    }
    const custom = customById.get(agentId)
    if (!custom) {
      writeLog('warn', 'workflow', `node_agent_rejected reason=unregistered agent=${agentId} node=${node.id}`)
      throw new Error(`节点「${node.title}」的代理无效：${agentId}`)
    }
    if (custom.domain !== projectKind) {
      writeLog('warn', 'workflow', `node_agent_rejected reason=domain agent=${agentId} domain=${custom.domain} node=${node.id}`)
      throw new Error(`节点「${node.title}」的代理不适用于当前${projectKind === 'screenplay' ? '剧本' : '小说'}项目：${agentId}`)
    }
  }
}
