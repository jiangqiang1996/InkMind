/** 自定义节点模板：草稿归一、工作空间单文件存储读写、坏条目容忍与上限。 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../../helpers/cleanup.js'
import { C } from '../../../src/shared/app-config.js'
import type { WorkflowNode } from '../../../src/shared/types/workflow.js'
import {
  normalizeNodeTemplateDraft,
  normalizeStoredNodeTemplate,
  nodeTemplateToPreset,
} from '../../../src/shared/workflow/node-templates.js'
import {
  deleteNodeTemplate,
  listNodeTemplates,
  nodeTemplatesPath,
  saveNodeTemplate,
} from '../../../src/main/workflow/node-template-store.js'

const promptNode = (): WorkflowNode => ({
  id: 'p-1', kind: 'prompt', title: '写作节点', position: { x: 10, y: 20 },
  instruction: '写 {{topic}}', agentId: 'novel-general', outputMode: 'write', writes: ['正文/{{item}}.txt'],
})

let inkmindDir = ''

beforeEach(async () => {
  inkmindDir = await mkdtemp(join(tmpdir(), 'inkmind-node-template-'))
  await mkdir(inkmindDir, { recursive: true })
})

afterEach(async () => {
  await rmWithRetry(inkmindDir)
})

describe('node-templates 归一化', () => {
  it('合法执行节点草稿：ID/坐标被替换，配置保留', () => {
    const result = normalizeNodeTemplateDraft({ projectKind: 'novel', label: ' 我的模板 ', node: promptNode() })
    expect(result.errors).toEqual([])
    expect(result.draft?.projectKind).toBe('novel')
    expect(result.draft?.label).toBe('我的模板')
    expect(result.draft?.node).toMatchObject({
      id: 'n-template', position: { x: 0, y: 0 }, title: '写作节点', instruction: '写 {{topic}}',
      outputMode: 'write', writes: ['正文/{{item}}.txt'],
    })
  })

  it('循环节点借助合成图校验；非法领域/名称/节点被拒绝', () => {
    const loop = normalizeNodeTemplateDraft({
      projectKind: 'screenplay', label: '循环模板',
      node: { id: 'l-1', kind: 'loop', title: '循环', position: { x: 1, y: 2 }, items: ['第一集'] },
    })
    expect(loop.errors).toEqual([])
    expect(loop.draft?.node).toMatchObject({ kind: 'loop', items: ['第一集'], position: { x: 0, y: 0 } })

    expect(normalizeNodeTemplateDraft({ projectKind: 'global', label: 'x', node: promptNode() }).errors).toContain('作品领域无效')
    expect(normalizeNodeTemplateDraft({ projectKind: 'novel', label: '   ', node: promptNode() }).errors).toContain('节点模板名称无效')
    expect(normalizeNodeTemplateDraft({ projectKind: 'novel', label: 'x', description: 42, node: promptNode() }).errors).toContain('节点模板说明无效')
    expect(normalizeNodeTemplateDraft({ projectKind: 'novel', label: 'x', node: { kind: 'prompt' } }).errors.length).toBeGreaterThan(0)
    expect(normalizeNodeTemplateDraft({ projectKind: 'novel', label: 'x', node: { ...promptNode(), outputMode: 'write', writes: ['../escape.md'] } }).errors.length)
      .toBeGreaterThan(0)
  })

  it('落盘记录读回与预设转换', () => {
    const draft = normalizeNodeTemplateDraft({ projectKind: 'novel', label: '我的模板', description: '说明', node: promptNode() }).draft!
    const record = {
      id: 'nt-1',
      projectKind: draft.projectKind,
      label: draft.label,
      description: draft.description,
      kind: draft.node.kind,
      title: draft.node.title,
      instruction: draft.node.kind === 'loop' ? undefined : draft.node.instruction,
      agentId: draft.node.kind === 'loop' ? undefined : draft.node.agentId,
      outputMode: draft.node.kind === 'prompt' ? draft.node.outputMode : undefined,
      writes: draft.node.kind === 'prompt' ? draft.node.writes : [],
      items: draft.node.kind === 'loop' ? draft.node.items : [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    const normalized = normalizeStoredNodeTemplate(record)
    expect(normalized).toMatchObject({ id: 'nt-1', label: '我的模板', kind: 'prompt', writes: ['正文/{{item}}.txt'] })
    expect(normalizeStoredNodeTemplate({ ...record, id: 'bad id' })).toBeNull()
    expect(normalizeStoredNodeTemplate({ ...record, kind: 'other' })).toBeNull()
    const preset = nodeTemplateToPreset(normalized!)
    expect(preset).toMatchObject({
      id: 'nt-1', kind: 'prompt', label: '我的模板', projectKind: 'novel', title: '写作节点',
      outputMode: 'write', writes: ['正文/{{item}}.txt'],
    })
  })
})

describe('node-template-store 文件读写', () => {
  it('保存/列出/删除往返，文件为带 schemaVersion 的模板数组', async () => {
    const first = await saveNodeTemplate(inkmindDir, { projectKind: 'novel', label: '模板一', node: promptNode() })
    const second = await saveNodeTemplate(inkmindDir, { projectKind: 'screenplay', label: '模板二', node: promptNode() })
    expect(first.id).toMatch(/^nt-/)
    expect(second.id).not.toBe(first.id)
    const listed = await listNodeTemplates(inkmindDir)
    expect(listed.map(item => item.label)).toEqual(['模板一', '模板二'])
    const raw = JSON.parse(await readFile(nodeTemplatesPath(inkmindDir), 'utf-8'))
    expect(raw.schemaVersion).toBe(1)
    expect(raw.templates).toHaveLength(2)
    expect(await deleteNodeTemplate(inkmindDir, first.id)).toBe(true)
    expect(await deleteNodeTemplate(inkmindDir, first.id)).toBe(false)
    expect((await listNodeTemplates(inkmindDir)).map(item => item.label)).toEqual(['模板二'])
  })

  it('读取宽容：坏条目/重复 ID 跳过；写侧拒绝非法草稿', async () => {
    const valid = await saveNodeTemplate(inkmindDir, { projectKind: 'novel', label: '有效', node: promptNode() })
    const file = JSON.parse(await readFile(nodeTemplatesPath(inkmindDir), 'utf-8'))
    await writeFile(nodeTemplatesPath(inkmindDir), JSON.stringify({
      schemaVersion: 1,
      templates: [null, { id: 'bad' }, valid, file.templates[0]],
    }), 'utf-8')
    expect((await listNodeTemplates(inkmindDir)).map(item => item.id)).toEqual([valid.id])
    await expect(saveNodeTemplate(inkmindDir, { projectKind: 'novel', label: '', node: promptNode() })).rejects.toThrow('节点模板名称无效')
  })

  it('数量上限：达到 nodeTemplateMaxCount 后拒绝新增', async () => {
    const original = C().workflow.nodeTemplateMaxCount
    C().workflow.nodeTemplateMaxCount = 1
    try {
      await saveNodeTemplate(inkmindDir, { projectKind: 'novel', label: '唯一', node: promptNode() })
      await expect(saveNodeTemplate(inkmindDir, { projectKind: 'novel', label: '超出', node: promptNode() })).rejects.toThrow('节点模板数量已达上限')
    } finally {
      C().workflow.nodeTemplateMaxCount = original
    }
  })
})
