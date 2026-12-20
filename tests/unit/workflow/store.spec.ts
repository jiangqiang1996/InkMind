// 工作流存储：运行记录检查点/事件流/尝试详情/交接包 + 定义 CRUD 与代理作用域裁决
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../../helpers/cleanup.js'
import { C, setAppConstants } from '../../../src/shared/app-config.js'
import type { WorkflowGraph, WorkflowPromptNode, WorkflowRun } from '../../../src/shared/types/workflow.js'

const mocks = vi.hoisted(() => ({
  writeLog: vi.fn(),
  failNextRm: null as Error | null,
}))
vi.mock('../../../src/main/logger.js', () => ({ writeLog: mocks.writeLog }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rm: async (...args: unknown[]) => {
      if (mocks.failNextRm) {
        const error = mocks.failNextRm
        mocks.failNextRm = null
        throw error
      }
      return (actual.rm as (...a: unknown[]) => Promise<void>)(...args)
    },
  }
})

import {
  appendWorkflowEvent,
  attemptDetailPath,
  listRunStatuses,
  listRuns,
  newWorkflowRunId,
  pruneOldRuns,
  readAttemptDetail,
  readGraphSnapshot,
  readRun,
  runDir,
  workflowRunsRoot,
  writeAttemptDetail,
  writeGraphSnapshot,
  writeHandoff,
  writeRun,
} from '../../../src/main/workflow/run-store.js'
import {
  assertWorkflowAgentsRegistered,
  createWorkflow,
  deleteWorkflow,
  getWorkflow,
  listWorkflows,
  updateWorkflow,
  workflowsDir,
} from '../../../src/main/workflow/definition-store.js'
import { starterWorkflowGraph } from '../../../src/shared/workflow/graph.js'

const original = structuredClone(C())
let root = ''
let cwd = ''
let agentDir = ''

function makeRun(runId: string, startedAt: string, extra: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    schemaVersion: 2,
    runId,
    workflowId: 'wf-1',
    novelId: 'nv-1',
    workflowName: '测试',
    status: 'pending',
    startedAt,
    entryNodeId: 'p-1',
    currentNodeId: 'p-1',
    nodeStates: {},
    transitions: [],
    loopStack: [],
    stats: { nodeRuns: 0, attempts: 0 },
    ...extra,
  }
}

beforeEach(async () => {
  vi.clearAllMocks()
  mocks.failNextRm = null
  root = await mkdtemp(join(tmpdir(), 'inkmind-wf-store-'))
  cwd = join(root, 'novel')
  agentDir = join(root, '.inkmind')
  await mkdir(join(cwd, '.inkmind'), { recursive: true })
  await mkdir(join(root, '.inkmind', 'agents'), { recursive: true })
})

afterEach(async () => {
  mocks.failNextRm = null
  setAppConstants(original)
  await rmWithRetry(root)
})

describe('run-store：路径与运行记录', () => {
  it('目录与安全 runId 校验：非法 ID 直接拒绝，不能目录穿越', () => {
    expect(workflowRunsRoot(cwd)).toBe(join(cwd, '.inkmind', C().paths.workflowRunsDir))
    expect(newWorkflowRunId()).toMatch(/^run-[a-z0-9]+-[0-9a-f-]{8}$/)
    expect(runDir(cwd, 'run-1')).toBe(join(workflowRunsRoot(cwd), 'run-1'))
    for (const bad of ['', '.hidden', 'a/b', '..', 'a\\b', 'x y']) {
      expect(() => runDir(cwd, bad), bad).toThrow('工作流运行 ID 无效')
    }
  })

  it('writeRun/readRun：往返、novelId 回填、缺失/损坏/非本模式返回 null', async () => {
    const run = makeRun('run-a', '2026-01-01T00:00:00.000Z')
    await writeRun(cwd, run)
    const loaded = await readRun(cwd, 'nv-1', 'run-a')
    expect(loaded).toEqual(run)
    expect(await readRun(cwd, 'nv-1', 'run-missing')).toBeNull()
    // 损坏 JSON 留痕并返回 null
    await writeFile(join(runDir(cwd, 'run-a'), 'run.json'), '{bad', 'utf-8')
    expect(await readRun(cwd, 'nv-1', 'run-a')).toBeNull()
    expect(mocks.writeLog).toHaveBeenCalledWith('warn', 'workflow', expect.stringContaining('run_read_failed'))
    // 结构不合法（schemaVersion 不匹配）返回 null
    await writeFile(join(runDir(cwd, 'run-a'), 'run.json'), JSON.stringify({ ...run, schemaVersion: 1 }), 'utf-8')
    expect(await readRun(cwd, 'nv-1', 'run-a')).toBeNull()
    await expect(readRun(cwd, 'nv-1', '../bad')).rejects.toThrow('工作流运行 ID 无效')
  })

  it('listRuns 按 startedAt 降序且忽略非法目录；listRunStatuses 汇总状态', async () => {
    await writeRun(cwd, makeRun('run-old', '2026-01-01T00:00:00.000Z', { status: 'completed' }))
    await writeRun(cwd, makeRun('run-new', '2026-01-02T00:00:00.000Z', { status: 'running' }))
    await mkdir(join(workflowRunsRoot(cwd), '.bad-dir'), { recursive: true })
    await mkdir(join(workflowRunsRoot(cwd), 'run-broken'), { recursive: true })
    await writeFile(join(workflowRunsRoot(cwd), 'run-broken', 'run.json'), 'not json', 'utf-8')
    const runs = await listRuns(cwd, 'nv-1')
    expect(runs.map(r => r.runId)).toEqual(['run-new', 'run-old'])
    expect(runs[0]!.novelId).toBe('nv-1')
    const statuses = await listRunStatuses(cwd)
    expect(statuses).toEqual(expect.arrayContaining([
      { runId: 'run-new', status: 'running' },
      { runId: 'run-old', status: 'completed' },
    ]))
    expect(statuses.find(item => item.runId === 'run-broken')).toBeUndefined()
  })

  it('listRuns 尊重 runRetentionLimit；pruneOldRuns 保留最新并清理旧目录，不删除未终态运行', async () => {
    for (const [id, at] of [
      ['run-1', '2026-01-01T00:00:00.000Z'],
      ['run-2', '2026-01-02T00:00:00.000Z'],
      ['run-3', '2026-01-03T00:00:00.000Z'],
    ]) {
      await writeRun(cwd, makeRun(id, at, { status: 'completed' }))
    }
    setAppConstants({
      ...original,
      workflow: { ...original.workflow, runRetentionLimit: 2 },
    })
    expect((await listRuns(cwd, 'nv-1')).map(r => r.runId)).toEqual(['run-3', 'run-2'])
    expect((await listRuns(cwd, 'nv-1', Number.POSITIVE_INFINITY)).map(r => r.runId)).toEqual(['run-3', 'run-2', 'run-1'])
    await pruneOldRuns(cwd, 1)
    const dirs = (await readdir(workflowRunsRoot(cwd), { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name)
    expect(dirs).toEqual(['run-3'])
    // 未终态运行即使最旧也不被裁剪删除
    await writeRun(cwd, makeRun('run-active-old', '2025-01-01T00:00:00.000Z', { status: 'running' }))
    await writeRun(cwd, makeRun('run-newer', '2026-01-04T00:00:00.000Z', { status: 'completed' }))
    await pruneOldRuns(cwd, 1)
    const kept = (await readdir(workflowRunsRoot(cwd), { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name).sort()
    expect(kept).toEqual(['run-active-old', 'run-newer'])
    // 不足数量时无动作
    await pruneOldRuns(cwd, 5)
    expect((await readdir(workflowRunsRoot(cwd), { withFileTypes: true })).filter(e => e.isDirectory())).toHaveLength(2)
  })

  it('图快照/尝试详情/交接包读写与缺失兜底', async () => {
    const graph: WorkflowGraph = starterWorkflowGraph()
    await writeGraphSnapshot(cwd, 'run-1', graph)
    expect(await readGraphSnapshot(cwd, 'run-1')).toMatchObject({ entryNodeId: graph.entryNodeId })
    expect(await readGraphSnapshot(cwd, 'run-missing')).toBeNull()
    await writeFile(join(runDir(cwd, 'run-1'), 'graph.json'), '[]', 'utf-8')
    expect(await readGraphSnapshot(cwd, 'run-1')).toBeNull()

    const detail = {
      runId: 'run-1', nodeId: 'p-1', kind: 'prompt' as const, title: '执行', visit: 1, attempt: 2,
      status: 'completed' as const, startedAt: 't', prompt: 'p', conversation: [], sessionKey: 'wf:key',
    }
    await writeAttemptDetail(cwd, detail)
    expect(attemptDetailPath(cwd, 'run-1', 'p-1', 1, 2)).toBe(join(runDir(cwd, 'run-1'), 'nodes', 'p-1', 'v1-a2.json'))
    expect(await readAttemptDetail(cwd, 'run-1', 'p-1', 1, 2)).toEqual(detail)
    expect(await readAttemptDetail(cwd, 'run-1', 'p-1', 1, 3)).toBeNull()
    await writeFile(attemptDetailPath(cwd, 'run-1', 'p-1', 1, 3), '[]', 'utf-8')
    expect(await readAttemptDetail(cwd, 'run-1', 'p-1', 1, 3)).toBeNull()
    expect(() => attemptDetailPath(cwd, 'run-1', '..', 1, 1)).toThrow('节点 ID 无效')

    await writeHandoff(cwd, 'run-1', {
      nodeId: 'p-1', nodeKind: 'prompt', title: '执行', visit: 1, attempt: 2,
      settledAt: 't', status: 'completed', outputSummary: '摘要', artifacts: [],
    })
    const saved = JSON.parse(await readFile(join(runDir(cwd, 'run-1'), 'handoffs', 'p-1', 'v1-a2.json'), 'utf-8')) as Record<string, unknown>
    expect(saved).toMatchObject({ nodeId: 'p-1', outputSummary: '摘要' })
    await expect(writeHandoff(cwd, 'run-1', {
      nodeId: '../x', nodeKind: 'prompt', title: 'x', visit: 1, attempt: 1,
      settledAt: 't', status: 'completed', outputSummary: '', artifacts: [],
    })).rejects.toThrow('节点 ID 无效')
  })

  it('appendWorkflowEvent 串行追加 JSONL（每行一个事件、无空行）', async () => {
    await Promise.all([
      appendWorkflowEvent(cwd, 'run-1', { type: 'a' }),
      appendWorkflowEvent(cwd, 'run-1', { type: 'b', n: 2 }),
      appendWorkflowEvent(cwd, 'run-1', { type: 'c' }),
    ])
    const raw = await readFile(join(runDir(cwd, 'run-1'), 'events.jsonl'), 'utf-8')
    const lines = raw.split('\n')
    expect(lines.at(-1)).toBe('')
    const parsed = lines.slice(0, -1).map(line => JSON.parse(line) as Record<string, unknown>)
    expect(parsed.map(item => item.type)).toEqual(['a', 'b', 'c'])
    for (const item of parsed) {
      expect(item).toMatchObject({ runId: 'run-1' })
      expect(typeof item.at).toBe('string')
    }
    expect(lines.slice(0, -1).every(line => line.length > 0)).toBe(true)
  })

  it('readdir 非 ENOENT 失败：listRuns 记日志并返回空，listRunStatuses/pruneOldRuns 安全兜底', async () => {
    await writeFile(workflowRunsRoot(cwd), 'not a directory', 'utf-8')
    expect(await listRuns(cwd, 'nv-1')).toEqual([])
    expect(mocks.writeLog).toHaveBeenCalledWith('warn', 'workflow', expect.stringContaining('run_list_failed'))
    mocks.writeLog.mockClear()
    expect(await listRunStatuses(cwd)).toEqual([])
    await expect(pruneOldRuns(cwd, 1)).resolves.toBeUndefined()
    expect(mocks.writeLog).not.toHaveBeenCalled()
  })

  it('listRuns 在单条运行读取异常拒绝时跳过该条目', async () => {
    await writeRun(cwd, makeRun('run-corrupt', '2026-01-01T00:00:00.000Z'))
    await writeFile(join(runDir(cwd, 'run-corrupt'), 'run.json'), '{bad', 'utf-8')
    mocks.writeLog.mockImplementationOnce(() => { throw new Error('日志写入异常') })
    expect(await listRuns(cwd, 'nv-1')).toEqual([])
    expect(mocks.writeLog).toHaveBeenCalledTimes(1)
    expect(mocks.writeLog).toHaveBeenCalledWith('warn', 'workflow', expect.stringContaining('run_read_failed'))
  })

  it('pruneOldRuns 跳过损坏记录并在单条删除失败时继续清理其余旧目录', async () => {
    await writeRun(cwd, makeRun('run-new', '2026-01-03T00:00:00.000Z', { status: 'completed' }))
    await writeRun(cwd, makeRun('run-old', '2026-01-02T00:00:00.000Z', { status: 'completed' }))
    await mkdir(join(workflowRunsRoot(cwd), 'run-broken'), { recursive: true })
    await writeFile(join(workflowRunsRoot(cwd), 'run-broken', 'run.json'), '{bad', 'utf-8')
    mocks.failNextRm = new Error('rm denied')
    await expect(pruneOldRuns(cwd, 1)).resolves.toBeUndefined()
    expect(mocks.failNextRm).toBeNull()
    const dirs = (await readdir(workflowRunsRoot(cwd), { withFileTypes: true }))
      .filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
    expect(dirs).toEqual(['run-new', 'run-old'])
  })

  it('appendWorkflowEvent 追加失败记录警告且不使后续事件队列失败', async () => {
    await mkdir(workflowRunsRoot(cwd), { recursive: true })
    await writeFile(runDir(cwd, 'run-blocked'), 'blocked', 'utf-8')
    await expect(appendWorkflowEvent(cwd, 'run-blocked', { type: 'x' })).resolves.toBeUndefined()
    expect(mocks.writeLog).toHaveBeenCalledWith(
      'warn', 'workflow', expect.stringContaining('event_append_failed run=run-blocked'),
    )
    await appendWorkflowEvent(cwd, 'run-ok', { type: 'ok' })
    const raw = await readFile(join(runDir(cwd, 'run-ok'), 'events.jsonl'), 'utf-8')
    expect(raw).toContain('"type":"ok"')
  })
})

describe('definition-store：定义 CRUD / 落盘校验', () => {
  it('createWorkflow：校验名称/描述并写入初始图与视口', async () => {
    const created = await createWorkflow(cwd, { projectKind: 'novel', agentDir, novelId: 'nv-1', name: '  我的工作流  ', description: '说明' })
    expect(created).toMatchObject({
      schemaVersion: 2, novelId: 'nv-1', name: '我的工作流', description: '说明',
    })
    expect(workflowsDir(cwd)).toBe(join(cwd, '.inkmind', C().paths.workflowsDir))
    expect(await getWorkflow(cwd, 'nv-1', created.id)).toEqual(created)
    expect(JSON.parse(await readFile(join(workflowsDir(cwd), `${created.id}.json`), 'utf-8'))).toMatchObject({ id: created.id })
    for (const bad of ['', '   ', 'x'.repeat(C().workflow.nameMaxLength + 1), 'a\0b']) {
      await expect(createWorkflow(cwd, { projectKind: 'novel', agentDir, novelId: 'nv-1', name: bad })).rejects.toThrow('工作流名称无效')
    }
    await expect(createWorkflow(cwd, { projectKind: 'novel', agentDir,
      novelId: 'nv-1', name: 'ok', description: 'x'.repeat(C().workflow.descriptionMaxLength + 1),
    })).rejects.toThrow('工作流描述无效')
  })

  it('listWorkflows：按 updatedAt 降序，跳过损坏/模式不符/ID 不匹配/图非法/视口非法文件', async () => {
    const a = await createWorkflow(cwd, { projectKind: 'novel', agentDir, novelId: 'nv-1', name: 'A' })
    const b = await createWorkflow(cwd, { projectKind: 'novel', agentDir, novelId: 'nv-1', name: 'B' })
    await updateWorkflow(cwd, { novelId: 'nv-1', workflowId: a.id, name: 'A2' })
    const dir = workflowsDir(cwd)
    await writeFile(join(dir, 'corrupt.json'), '{bad', 'utf-8')
    await writeFile(join(dir, 'not-json.txt'), '{}', 'utf-8')
    await writeFile(join(dir, 'wrong-id.json'), JSON.stringify({ ...b, id: 'other' }), 'utf-8')
    await writeFile(join(dir, 'bad-graph.json'), JSON.stringify({ ...b, id: 'bad-graph', graph: { nodes: [], edges: [], entryNodeId: '' } }), 'utf-8')
    await writeFile(join(dir, 'bad-viewport.json'), JSON.stringify({ ...b, id: 'bad-viewport', viewport: { x: 0, y: 0, zoom: 0 } }), 'utf-8')
    await writeFile(join(dir, 'bad-schema.json'), JSON.stringify({ ...b, id: 'bad-schema', schemaVersion: 99 }), 'utf-8')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const list = await listWorkflows(cwd, 'nv-1')
      expect(list.map(item => item.id)).toEqual([a.id, b.id])
      expect(list[0]!.name).toBe('A2')
      const missing = await mkdtemp(join(tmpdir(), 'inkmind-wf-empty-'))
      try {
        expect(await listWorkflows(missing, 'nv-1')).toEqual([])
      } finally {
        await rmWithRetry(missing)
      }
    } finally {
      warn.mockRestore()
    }
  })

  it('getWorkflow：非法 ID 抛错，缺失/损坏返回 null', async () => {
    await expect(getWorkflow(cwd, 'nv-1', '../bad')).rejects.toThrow('工作流 ID 无效')
    expect(await getWorkflow(cwd, 'nv-1', 'missing')).toBeNull()
    await mkdir(workflowsDir(cwd), { recursive: true })
    await writeFile(join(workflowsDir(cwd), 'broken.json'), '{bad', 'utf-8')
    expect(await getWorkflow(cwd, 'nv-1', 'broken')).toBeNull()
  })

  it('listWorkflows：记录字段校验抛错（非法名称/描述）记录警告并忽略', async () => {
    const base = await createWorkflow(cwd, { projectKind: 'novel', agentDir, novelId: 'nv-1', name: '基准' })
    const dir = workflowsDir(cwd)
    await writeFile(join(dir, 'bad-name.json'), JSON.stringify({ ...base, id: 'bad-name', name: '   ' }), 'utf-8')
    await writeFile(join(dir, 'bad-desc.json'), JSON.stringify({ ...base, id: 'bad-desc', description: 123 }), 'utf-8')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const list = await listWorkflows(cwd, 'nv-1')
      expect(list.map(item => item.id)).toEqual([base.id])
      const messages = warn.mock.calls.map(call => String(call[0]))
      expect(messages.filter(message => message.includes('工作流记录校验失败'))).toHaveLength(2)
      expect(messages.some(message => message.includes('bad-name.json'))).toBe(true)
      expect(messages.some(message => message.includes('bad-desc.json'))).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })

  it('updateWorkflow：名称/描述/图/视口更新与非法输入拒绝；缺失定义拒绝', async () => {
    const created = await createWorkflow(cwd, { projectKind: 'novel', agentDir, novelId: 'nv-1', name: '原名' })
    const nextGraph: WorkflowGraph = { ...created.graph }
    nextGraph.nodes[0] = { ...(nextGraph.nodes[0] as WorkflowPromptNode), title: '改过的执行节点' }
    const updated = await updateWorkflow(cwd, {
      novelId: 'nv-1', workflowId: created.id, name: '  新名 ', description: '',
      graph: nextGraph, viewport: { x: 10, y: 20, zoom: 1.5 },
    })
    expect(updated).toMatchObject({ name: '新名', description: '', viewport: { x: 10, y: 20, zoom: 1.5 } })
    expect(updated.graph.nodes[0]!.title).toBe('改过的执行节点')
    expect(updated.updatedAt >= created.updatedAt).toBe(true)
    await expect(updateWorkflow(cwd, { novelId: 'nv-1', workflowId: created.id, graph: { nodes: [], edges: [] } }))
      .rejects.toThrow('工作流至少需要一个节点')
    await expect(updateWorkflow(cwd, { novelId: 'nv-1', workflowId: created.id, viewport: { x: 0, y: 0, zoom: 0 } }))
      .rejects.toThrow('画布视口无效')
    await expect(updateWorkflow(cwd, { novelId: 'nv-1', workflowId: created.id, name: '  ' }))
      .rejects.toThrow('工作流名称无效')
    await expect(updateWorkflow(cwd, { novelId: 'nv-1', workflowId: 'missing', name: 'x' }))
      .rejects.toThrow('工作流不存在')
  })

  it('并发更新按定义串行化，最终文件完整可解析', async () => {
    const created = await createWorkflow(cwd, { projectKind: 'novel', agentDir, novelId: 'nv-1', name: '初始' })
    await Promise.all([
      updateWorkflow(cwd, { novelId: 'nv-1', workflowId: created.id, name: '甲' }),
      updateWorkflow(cwd, { novelId: 'nv-1', workflowId: created.id, name: '乙' }),
    ])
    const loaded = await getWorkflow(cwd, 'nv-1', created.id)
    expect(['甲', '乙']).toContain(loaded!.name)
  })

  it('deleteWorkflow：存在删除 true，二次/缺失 false；非法 ID 抛错', async () => {
    const created = await createWorkflow(cwd, { projectKind: 'novel', agentDir, novelId: 'nv-1', name: '待删' })
    expect(await deleteWorkflow(cwd, 'nv-1', created.id)).toBe(true)
    expect(await deleteWorkflow(cwd, 'nv-1', created.id)).toBe(false)
    expect(await getWorkflow(cwd, 'nv-1', created.id)).toBeNull()
    await expect(deleteWorkflow(cwd, 'nv-1', '../bad')).rejects.toThrow('工作流 ID 无效')
  })

  it('deleteWorkflow：删除文件失败时记录警告并返回 false，文件保留', async () => {
    const created = await createWorkflow(cwd, { projectKind: 'novel', agentDir, novelId: 'nv-1', name: '删除失败' })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      mocks.failNextRm = new Error('删除被占用')
      expect(await deleteWorkflow(cwd, 'nv-1', created.id)).toBe(false)
      expect(warn).toHaveBeenCalledWith('[workflow-definition-store] 工作流删除失败:', expect.anything())
      expect(await getWorkflow(cwd, 'nv-1', created.id)).not.toBeNull()
      expect(await deleteWorkflow(cwd, 'nv-1', created.id)).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })
})

describe('assertWorkflowAgentsRegistered：代理成员资格、领域与作用域裁决', () => {
  const baseNode: WorkflowGraph = starterWorkflowGraph('novel')

  it('内置同领域代理通过；未知代理、跨领域代理与全局助手拒绝', async () => {
    const valid: WorkflowGraph = {
      ...baseNode,
      entryNodeId: 'p-1',
      nodes: [
        { ...(baseNode.nodes[0] as WorkflowPromptNode), id: 'p-1', agentId: 'novel-writer' },
        { id: 'd-1', kind: 'decision', title: '判断', position: { x: 0, y: 0 }, instruction: 'ok', agentId: 'novel-general' },
      ],
      edges: [{ id: 'e-1', from: 'p-1', to: 'd-1', when: 'always' }],
    }
    await expect(assertWorkflowAgentsRegistered(agentDir, valid, 'novel')).resolves.toBeUndefined()
    // 缺省判断代理按领域解析也合法
    const defaultDecision: WorkflowGraph = {
      ...valid,
      nodes: [valid.nodes[0]!, { id: 'd-1', kind: 'decision', title: '判断', position: { x: 0, y: 0 }, instruction: 'ok' }],
    }
    await expect(assertWorkflowAgentsRegistered(agentDir, defaultDecision, 'novel')).resolves.toBeUndefined()

    const unknown: WorkflowGraph = {
      ...valid,
      nodes: [{ ...(valid.nodes[0] as WorkflowPromptNode), agentId: 'ghost-agent' }, valid.nodes[1]!],
    }
    await expect(assertWorkflowAgentsRegistered(agentDir, unknown, 'novel')).rejects.toThrow('的代理无效：ghost-agent')

    const crossDomain: WorkflowGraph = {
      ...valid,
      nodes: [{ ...(valid.nodes[0] as WorkflowPromptNode), agentId: 'screenplay-writer' }, valid.nodes[1]!],
    }
    await expect(assertWorkflowAgentsRegistered(agentDir, crossDomain, 'novel')).rejects.toThrow('不适用于当前小说项目：screenplay-writer')

    const globalAgent: WorkflowGraph = {
      ...valid,
      nodes: [{ ...(valid.nodes[0] as WorkflowPromptNode), agentId: C().globalAssistant.agentId }, valid.nodes[1]!],
    }
    await expect(assertWorkflowAgentsRegistered(agentDir, globalAgent, 'novel')).rejects.toThrow('不适用于当前小说项目：global')

    // 作用域被改成 list 的同领域代理也拒绝
    await writeFile(join(agentDir, 'agents', 'scope-matrix.json'), JSON.stringify({ 'novel-writer': 'list' }), 'utf-8')
    await expect(assertWorkflowAgentsRegistered(agentDir, valid, 'novel')).rejects.toThrow('不适用于当前小说项目：novel-writer')
    await writeFile(join(agentDir, 'agents', 'scope-matrix.json'), '{}', 'utf-8')
  })

  it('自定义代理：领域与作品一致时通过；跨领域/全局领域拒绝', async () => {
    const customPath = join(agentDir, 'agents', 'custom-agents.json')
    await writeFile(customPath, JSON.stringify({
      agents: [
        { id: 'my-agent', name: '我的代理', instructions: '执行任务', scope: 'novel', domain: 'novel' },
        { id: 'other-domain', name: '剧本代理', instructions: '任务', scope: 'novel', domain: 'screenplay' },
        { id: 'list-agent', name: '列表代理', instructions: '列表任务', scope: 'list', domain: 'global' },
      ],
    }), 'utf-8')
    const makeGraph = (agentId: string): WorkflowGraph => ({
      entryNodeId: 'p-1',
      nodes: [
        { ...(baseNode.nodes[0] as WorkflowPromptNode), id: 'p-1', agentId },
        { id: 'd-1', kind: 'decision', title: '判断', position: { x: 0, y: 0 }, instruction: 'ok', agentId: 'novel-general' },
      ],
      edges: [{ id: 'e-1', from: 'p-1', to: 'd-1', when: 'always' }],
    })
    await expect(assertWorkflowAgentsRegistered(agentDir, makeGraph('my-agent'), 'novel')).resolves.toBeUndefined()
    await expect(assertWorkflowAgentsRegistered(agentDir, makeGraph('other-domain'), 'novel')).rejects.toThrow('不适用于当前小说项目：other-domain')
    await expect(assertWorkflowAgentsRegistered(agentDir, makeGraph('list-agent'), 'novel')).rejects.toThrow('不适用于当前小说项目：list-agent')
  })
})
