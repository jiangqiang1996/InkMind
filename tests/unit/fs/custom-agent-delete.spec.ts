// 自定义代理删除引用扫描：无引用、损坏图形态/节点均按预期归类（防误删与漏扫）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findWorkflowReferences } from '../../../src/main/fs/custom-agent-delete'
import { rmWithRetry } from '../../helpers/cleanup'

vi.mock('electron', () => ({
  app: {
    getPath: () => { throw new Error('electron app unavailable') },
    getAppPath: () => { throw new Error('electron app unavailable') },
  },
}))

let root = ''

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-custom-agent-delete-'))
})

afterEach(async () => {
  await rmWithRetry(root)
})

describe('findWorkflowReferences 图形态容错', () => {
  it('无引用工作流不误报；缺失图/节点数组/节点项/未知节点类型均计入扫描不完整', async () => {
    const workflows = join(root, 'nv-a', '.inkmind', 'workflows')
    await mkdir(workflows, { recursive: true })
    await writeFile(join(workflows, 'no-ref.json'), JSON.stringify({
      name: '无关工作流',
      graph: { nodes: [{ kind: 'prompt', agentId: 'other' }, { kind: 'loop', items: ['a'] }] },
    }), 'utf-8')
    await writeFile(join(workflows, 'missing-graph.json'), JSON.stringify({ name: '缺图' }), 'utf-8')
    await writeFile(join(workflows, 'bad-nodes.json'), JSON.stringify({ name: '坏节点表', graph: { nodes: 'x' } }), 'utf-8')
    await writeFile(join(workflows, 'bad-node-item.json'), JSON.stringify({ name: '坏节点项', graph: { nodes: [null] } }), 'utf-8')
    await writeFile(join(workflows, 'bad-kind.json'), JSON.stringify({ name: '未知类型', graph: { nodes: [{ kind: 'mystery' }] } }), 'utf-8')
    const scan = await findWorkflowReferences(root, 'target-agent')
    expect(scan.references).toEqual([])
    expect(scan.incomplete).toHaveLength(4)
  })
})
