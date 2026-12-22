// 自定义节点模板：用户把画布节点存为可复用模板（工作空间级、按作品领域隔离）。
// 本模块是读/写两侧共用的归一化真源：写侧严格校验，读侧宽容跳过坏条目。
import { C, compiledRegex } from '../app-config.js'
import type { WorkKind } from '../work-kind.js'
import type { WorkflowNode, WorkflowNodeTemplate } from '../types/workflow.js'
import type { WorkflowNodePreset } from './presets.js'
import { parseWorkflowGraph } from './graph.js'

export const WORKFLOW_NODE_TEMPLATES_SCHEMA_VERSION = 1

export interface NodeTemplateDraft {
  projectKind: WorkKind
  label: string
  description: string
  node: WorkflowNode
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isWorkKind(value: unknown): value is WorkKind {
  return value === 'novel' || value === 'screenplay'
}

/**
 * 借图校验单个节点原型：节点自身的字段规则（指令/代理/产物路径/循环项）与
 * parseWorkflowGraph 完全同源；循环节点补一条循环体边和一个成功终点以满足结构校验。
 * ID 与坐标不参与模板复用，统一替换为固定值。
 */
function normalizePrototype(raw: unknown): { node: WorkflowNode | null; error?: string } {
  if (!isRecord(raw)) return { node: null, error: '节点结构无效' }
  const nodeId = 'n-template'
  const prototype: Record<string, unknown> = { ...raw, id: nodeId, position: { x: 0, y: 0 } }
  const graph = prototype.kind === 'loop'
    ? {
        entryNodeId: nodeId,
        nodes: [prototype, {
          id: 'p-sink', kind: 'prompt', title: '模板终点', position: { x: 300, y: 0 },
          instruction: '模板校验占位。', agentId: 'novel-general', outputMode: 'readonly', writes: [],
        }],
        edges: [{ id: 'e-template', from: nodeId, to: 'p-sink', when: 'always' }],
      }
    : { entryNodeId: nodeId, nodes: [prototype], edges: [] }
  const parsed = parseWorkflowGraph(graph)
  if (!parsed.graph) return { node: null, error: parsed.errors[0] ?? '节点无效' }
  const node = parsed.graph.nodes.find(item => item.id === nodeId)
  return node ? { node } : { node: null, error: '节点无效' }
}

/** 写侧草稿校验：projectKind + 模板名称/说明 + 节点原型 */
export function normalizeNodeTemplateDraft(raw: unknown): { draft: NodeTemplateDraft | null; errors: string[] } {
  const errors: string[] = []
  if (!isRecord(raw)) return { draft: null, errors: ['节点模板参数无效'] }
  if (!isWorkKind(raw.projectKind)) errors.push('作品领域无效')
  const label = typeof raw.label === 'string' ? raw.label.trim() : ''
  if (!label || label.length > C().workflow.titleMaxLength || label.includes('\0')) errors.push('节点模板名称无效')
  let description = ''
  if (raw.description !== undefined) {
    if (typeof raw.description !== 'string' || raw.description.length > C().workflow.descriptionMaxLength || raw.description.includes('\0')) {
      errors.push('节点模板说明无效')
    } else {
      description = raw.description
    }
  }
  const prototype = normalizePrototype(raw.node)
  if (!prototype.node) errors.push(prototype.error ?? '节点原型无效')
  if (errors.length > 0 || !prototype.node || !isWorkKind(raw.projectKind)) return { draft: null, errors }
  return {
    draft: { projectKind: raw.projectKind, label, description, node: prototype.node },
    errors,
  }
}

/** 由草稿生成落盘记录（ID/时间戳由主进程注入） */
export function buildNodeTemplateRecord(
  draft: NodeTemplateDraft,
  meta: { id: string; createdAt: string; updatedAt: string },
): WorkflowNodeTemplate {
  const node = draft.node
  return {
    id: meta.id,
    projectKind: draft.projectKind,
    label: draft.label,
    description: draft.description,
    kind: node.kind,
    title: node.title,
    ...(node.kind === 'loop' ? {} : { instruction: node.instruction }),
    ...(node.kind !== 'loop' && node.agentId ? { agentId: node.agentId } : {}),
    ...(node.kind === 'prompt' ? { outputMode: node.outputMode } : {}),
    writes: node.kind === 'prompt' ? [...node.writes] : [],
    items: node.kind === 'loop' ? [...node.items] : [],
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
  }
}

function safeTemplateId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64 && compiledRegex(C().validation.safeIdPattern).test(value)
}

/** 读侧归一：文件可被用户手工编辑，畸形单条跳过而不是整份失效 */
export function normalizeStoredNodeTemplate(raw: unknown): WorkflowNodeTemplate | null {
  if (!isRecord(raw)) return null
  if (!safeTemplateId(raw.id)) return null
  if (typeof raw.createdAt !== 'string' || typeof raw.updatedAt !== 'string') return null
  const draftResult = normalizeNodeTemplateDraft({
    projectKind: raw.projectKind,
    label: raw.label,
    description: raw.description,
    node: {
      id: 'n-template',
      position: { x: 0, y: 0 },
      kind: raw.kind,
      title: raw.title,
      instruction: raw.instruction,
      agentId: raw.agentId,
      outputMode: raw.outputMode,
      writes: raw.writes,
      items: raw.items,
    },
  })
  if (!draftResult.draft) return null
  return buildNodeTemplateRecord(draftResult.draft, {
    id: raw.id,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  })
}

/** 自定义模板 → 节点库预设（与内置预设同形，可直接走拖拽/实例化） */
export function nodeTemplateToPreset(template: WorkflowNodeTemplate): WorkflowNodePreset {
  return {
    id: template.id,
    kind: template.kind,
    label: template.label,
    description: template.description || template.title,
    projectKind: template.projectKind,
    title: template.title,
    ...(template.instruction !== undefined ? { instruction: template.instruction } : {}),
    ...(template.agentId !== undefined ? { agentId: template.agentId } : {}),
    ...(template.outputMode !== undefined ? { outputMode: template.outputMode } : {}),
    ...(template.writes.length > 0 ? { writes: [...template.writes] } : {}),
    ...(template.items.length > 0 ? { items: [...template.items] } : {}),
  }
}
