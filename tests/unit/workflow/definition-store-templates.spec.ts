/** 工作流定义模板创建与启动受理锁补充单测。 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../../helpers/cleanup.js'

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData'), getAppPath: vi.fn(() => process.cwd()) },
}))
vi.mock('../../../src/main/logger.js', () => ({ writeLog: vi.fn() }))

import { createWorkflow, updateWorkflow } from '../../../src/main/workflow/definition-store.js'
import { listWorkflows } from '../../../src/main/workflow/definition-store.js'
import {
  endWorkflowStart,
  hasActiveWorkflowRun,
  isWorkflowStartInProgress,
  tryBeginWorkflowStart,
} from '../../../src/main/workflow/run-registry.js'

let root = ''
let cwd = ''
let agentDir = ''

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-defstore-template-'))
  cwd = join(root, 'nv-1')
  agentDir = join(root, '.inkmind')
  await mkdir(cwd, { recursive: true })
  await mkdir(agentDir, { recursive: true })
})

afterEach(async () => {
  await rmWithRetry(root)
})

describe('createWorkflow 模板创建', () => {
  it('模板不存在 / 跨作品类型均拒绝', async () => {
    await expect(createWorkflow(cwd, {
      novelId: 'nv-1', name: '坏模板', templateId: 'ghost', projectKind: 'novel', agentDir,
    })).rejects.toThrow('工作流模板不存在')
    await expect(createWorkflow(cwd, {
      novelId: 'nv-1', name: '跨类型', templateId: 'screenplay-full', projectKind: 'novel', agentDir,
    })).rejects.toThrow('不适用于当前小说项目')
  })

  it('选中模板生成可编辑图并带默认描述；显式描述原样保留', async () => {
    const definition = await createWorkflow(cwd, {
      novelId: 'nv-1', name: '短篇模板', templateId: 'novel-short', projectKind: 'novel', agentDir,
    })
    expect(definition.graph.nodes).toHaveLength(8)
    expect(definition.graph.edges.length).toBeGreaterThan(0)
    expect(definition.description).toBeTruthy()
    const listed = await listWorkflows(cwd, 'nv-1')
    expect(listed.map(item => item.name)).toEqual(['短篇模板'])

    const custom = await createWorkflow(cwd, {
      novelId: 'nv-1', name: '自定义描述', templateId: 'novel-short', description: '保留我的描述', projectKind: 'novel', agentDir,
    })
    expect(custom.description).toBe('保留我的描述')
  })

  it('模板参数复制进定义；更新可整表覆盖与清空，非法参数拒绝', async () => {
    const definition = await createWorkflow(cwd, {
      novelId: 'nv-1', name: '带参数模板', templateId: 'novel-short', projectKind: 'novel', agentDir,
    })
    expect(definition.parameters?.map(parameter => parameter.key)).toEqual(['topic', 'audience', 'style'])
    const updated = await updateWorkflow(cwd, {
      novelId: 'nv-1', workflowId: definition.id,
      parameters: [{ key: 'topic', label: '选题', required: true }],
    })
    expect(updated.parameters).toEqual([{ key: 'topic', label: '选题', required: true }])
    const cleared = await updateWorkflow(cwd, { novelId: 'nv-1', workflowId: definition.id, parameters: [] })
    expect(cleared.parameters).toBeUndefined()
    await expect(updateWorkflow(cwd, {
      novelId: 'nv-1', workflowId: definition.id, parameters: [{ key: 'item', label: '保留名' }],
    })).rejects.toThrow('保留占位符')
    expect((await listWorkflows(cwd, 'nv-1')).find(item => item.id === definition.id)?.parameters).toBeUndefined()
  })
})

describe('run-registry 启动受理窗口', () => {
  it('受理窗口内查询为进行中，并计入 includeStarting 占用', () => {
    const novelId = 'nv-start-window'
    try {
      expect(isWorkflowStartInProgress(novelId)).toBe(false)
      expect(hasActiveWorkflowRun(novelId, true)).toBe(false)
      expect(tryBeginWorkflowStart(novelId)).toBe(true)
      expect(isWorkflowStartInProgress(novelId)).toBe(true)
      expect(hasActiveWorkflowRun(novelId, true)).toBe(true)
      expect(hasActiveWorkflowRun(novelId)).toBe(false)
    } finally {
      endWorkflowStart(novelId)
    }
    expect(isWorkflowStartInProgress(novelId)).toBe(false)
  })
})
