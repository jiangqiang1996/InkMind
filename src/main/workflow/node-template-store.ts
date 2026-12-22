// 自定义节点模板存储（工作空间 .inkmind/ 下单文件真源）：
// 用户把画布节点另存为可复用模板；读宽容（坏条目跳过）、写严格（整份覆盖前逐条校验）、写入串行化。
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { C } from '../../shared/app-config.js'
import type { WorkflowNodeTemplate } from '../../shared/types/workflow.js'
import {
  WORKFLOW_NODE_TEMPLATES_SCHEMA_VERSION,
  buildNodeTemplateRecord,
  normalizeNodeTemplateDraft,
  normalizeStoredNodeTemplate,
} from '../../shared/workflow/node-templates.js'
import { readJson, writeJson } from '../fs/json-ops.js'
import { createSerialQueue } from '../fs/serial-queue.js'

interface NodeTemplatesFile {
  schemaVersion?: unknown
  templates?: unknown
}

const withWriteLock = createSerialQueue().run

export function nodeTemplatesPath(inkmindDir: string): string {
  return join(inkmindDir, C().paths.workflowNodeTemplatesFile)
}

/** 宽容读取：文件缺失/损坏按空；畸形或重复条目跳过；超出上限裁剪尾部 */
async function readTemplates(inkmindDir: string): Promise<WorkflowNodeTemplate[]> {
  const file = await readJson<NodeTemplatesFile | null>(nodeTemplatesPath(inkmindDir), null)
  const rows = file && typeof file === 'object' && !Array.isArray(file) && Array.isArray(file.templates)
    ? file.templates
    : []
  const out: WorkflowNodeTemplate[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    const template = normalizeStoredNodeTemplate(row)
    if (!template || seen.has(template.id)) continue
    seen.add(template.id)
    out.push(template)
  }
  return out.slice(0, C().workflow.nodeTemplateMaxCount)
}

export async function listNodeTemplates(inkmindDir: string): Promise<WorkflowNodeTemplate[]> {
  return readTemplates(inkmindDir)
}

export async function saveNodeTemplate(inkmindDir: string, rawInput: unknown): Promise<WorkflowNodeTemplate> {
  return withWriteLock(async () => {
    const { draft, errors } = normalizeNodeTemplateDraft(rawInput)
    if (!draft) throw new Error(errors[0] ?? '节点模板无效')
    const templates = await readTemplates(inkmindDir)
    if (templates.length >= C().workflow.nodeTemplateMaxCount) {
      throw new Error(`节点模板数量已达上限（${C().workflow.nodeTemplateMaxCount}），请先删除旧模板`)
    }
    const now = new Date().toISOString()
    const template = buildNodeTemplateRecord(draft, { id: `nt-${randomUUID()}`, createdAt: now, updatedAt: now })
    templates.push(template)
    await writeJson(nodeTemplatesPath(inkmindDir), {
      schemaVersion: WORKFLOW_NODE_TEMPLATES_SCHEMA_VERSION,
      templates,
    })
    return template
  })
}

export async function deleteNodeTemplate(inkmindDir: string, id: string): Promise<boolean> {
  return withWriteLock(async () => {
    const templates = await readTemplates(inkmindDir)
    const remaining = templates.filter(template => template.id !== id)
    if (remaining.length === templates.length) return false
    await writeJson(nodeTemplatesPath(inkmindDir), {
      schemaVersion: WORKFLOW_NODE_TEMPLATES_SCHEMA_VERSION,
      templates: remaining,
    })
    return true
  })
}
