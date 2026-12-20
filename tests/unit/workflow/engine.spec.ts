// 工作流引擎：单令牌状态机、审查回退、重试退避、中止、访问上限与崩溃检查点续跑
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, readFile, mkdir, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../../helpers/cleanup.js'
import { C, setAppConstants } from '../../../src/shared/app-config.js'
import type { WorkflowGraph, WorkflowHandoff, WorkflowPromptNode, WorkflowReviewNode, WorkflowReviewVerdict, WorkflowRun } from '../../../src/shared/types/workflow.js'
import type { WindowManager } from '../../../src/main/window-manager.js'
import type { NodeAttemptOutcome } from '../../../src/main/workflow/node-runner.js'

const mocks = vi.hoisted(() => ({
  executeNodeAttempt: vi.fn(),
  writeLog: vi.fn(),
}))

vi.mock('../../../src/main/workflow/node-runner.js', () => ({
  executeNodeAttempt: mocks.executeNodeAttempt,
}))
vi.mock('../../../src/main/logger.js', () => ({ writeLog: mocks.writeLog }))

import { WorkflowEngine, createFreshRun } from '../../../src/main/workflow/engine.js'
import { readAttemptDetail, readRun, runDir } from '../../../src/main/workflow/run-store.js'
import { activeWorkflowEntry, unregisterWorkflowRun } from '../../../src/main/workflow/run-registry.js'

const original = structuredClone(C())
let cwd = ''
let sent: Array<{ channel: string; payload: Record<string, unknown> }> = []

const windowManager = {
  getWebContents: () => ({
    send: (channel: string, payload: Record<string, unknown>) => sent.push({ channel, payload }),
  }),
} as unknown as WindowManager

function prompt(id: string, extra: Partial<WorkflowPromptNode> = {}): WorkflowPromptNode {
  return {
    id, kind: 'prompt', title: `执行 ${id}`, position: { x: 0, y: 0 },
    instruction: `指令 ${id}`, agentId: 'writer', outputMode: 'readonly', writes: [],
    ...extra,
  }
}

function review(id: string, extra: Partial<WorkflowReviewNode> = {}): WorkflowReviewNode {
  return {
    id, kind: 'review', title: `审查 ${id}`, position: { x: 300, y: 0 },
    criteria: '标准', agentId: 'general', ...extra,
  }
}

const verdictPass: WorkflowReviewVerdict = { pass: true, summary: '通过', defects: [], requiredFixes: [] }
const verdictFail: WorkflowReviewVerdict = {
  pass: false, summary: '未通过', defects: [{ subject: '缺陷', detail: '详情', suggestion: '建议' }], requiredFixes: ['修复'],
}

function singlePairGraph(): WorkflowGraph {
  return {
    entryNodeId: 'p-1',
    nodes: [prompt('p-1'), review('r-1')],
    edges: [{ id: 'e-1', from: 'p-1', to: 'r-1', when: 'always' }],
  }
}

function rollbackGraph(): WorkflowGraph {
  return {
    entryNodeId: 'p-1',
    nodes: [prompt('p-1'), review('r-1'), prompt('p-2'), review('r-2')],
    edges: [
      { id: 'e-1', from: 'p-1', to: 'r-1', when: 'always' },
      { id: 'e-2', from: 'r-1', to: 'p-2', when: 'pass' },
      { id: 'e-3', from: 'p-2', to: 'r-2', when: 'always' },
      { id: 'e-4', from: 'r-2', to: 'p-1', when: 'fail' },
    ],
  }
}

function manualHandoff(nodeId: string, kind: 'prompt' | 'review', title: string, visit = 1, attempt = 1): WorkflowHandoff {
  return {
    nodeId, nodeKind: kind, title, visit, attempt, settledAt: new Date().toISOString(),
    status: 'completed', outputSummary: `${title} 摘要`, artifacts: [],
  }
}

function promptOutcome(node: WorkflowPromptNode, visit: number, attempt: number): NodeAttemptOutcome {
  const now = new Date().toISOString()
  const handoff = manualHandoff(node.id, 'prompt', node.title, visit, attempt)
  return {
    status: 'completed', output: `${node.title} 输出`, conversation: [
      { id: 'u', role: 'user', content: 'prompt', timestamp: now },
      { id: 'a', role: 'assistant', content: `${node.title} 输出`, timestamp: now },
    ],
    fileChanges: [], handoff, prompt: `prompt-${node.id}`, sessionKey: `wf:key:${node.id}:${visit}:${attempt}`,
    startedAt: now, finishedAt: now,
  }
}

function reviewOutcome(node: WorkflowReviewNode, visit: number, attempt: number, verdict: WorkflowReviewVerdict): NodeAttemptOutcome {
  const now = new Date().toISOString()
  const handoff: WorkflowHandoff = {
    ...manualHandoff(node.id, 'review', node.title, visit, attempt),
    outputSummary: verdict.summary,
    review: verdict,
  }
  return {
    status: 'completed', output: JSON.stringify(verdict), conversation: [
      { id: 'u', role: 'user', content: 'prompt', timestamp: now },
      { id: 'a', role: 'assistant', content: JSON.stringify(verdict), timestamp: now },
    ],
    fileChanges: [], verdict, handoff, prompt: `prompt-${node.id}`, sessionKey: `wf:key:${node.id}:${visit}:${attempt}`,
    startedAt: now, finishedAt: now,
  }
}

function failedOutcome(error: string, infraKind?: NodeAttemptOutcome['infraKind']): NodeAttemptOutcome {
  const now = new Date().toISOString()
  return {
    status: 'failed', error, output: '', conversation: [], fileChanges: [], prompt: 'prompt',
    sessionKey: 'wf:key:failed', startedAt: now, finishedAt: now,
    ...(infraKind ? { infraKind } : {}),
  }
}

function abortedOutcome(): NodeAttemptOutcome {
  const now = new Date().toISOString()
  return {
    status: 'aborted', error: '任务已中止', output: '', conversation: [], fileChanges: [], prompt: 'prompt',
    sessionKey: 'wf:key:aborted', startedAt: now, finishedAt: now,
  }
}

type Handler = (input: any, call: number) => Promise<NodeAttemptOutcome> | NodeAttemptOutcome

function setHandler(handler: Handler): void {
  mocks.executeNodeAttempt.mockImplementation(async (input: any) => handler(input, mocks.executeNodeAttempt.mock.calls.length))
}

function defaultHandler(input: any): NodeAttemptOutcome {
  if (input.node.kind === 'prompt') return promptOutcome(input.node, input.visit, input.attempt)
  return reviewOutcome(input.node, input.visit, input.attempt, verdictPass)
}

async function startEngine(graph: WorkflowGraph, options: { input?: string; fresh?: boolean; run?: WorkflowRun } = {}): Promise<{ run: WorkflowRun; runId: string }> {
  const runId = options.run?.runId ?? 'run-test-1'
  const run = options.run ?? createFreshRun({
    runId, workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试工作流', graph,
    ...(options.input !== undefined ? { input: options.input } : {}),
  })
  const entry = WorkflowEngine.start({
    windowManager, cwd, novelId: 'nv-1', agentDir: join(cwd, '.inkmind'),
    run, graph, fresh: options.fresh ?? true,
  })
  await entry.settled
  const stored = await readRun(cwd, 'nv-1', runId)
  expect(stored).not.toBeNull()
  return { run: stored!, runId }
}

beforeEach(async () => {
  vi.clearAllMocks()
  sent = []
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-wf-engine-'))
  await mkdir(join(cwd, '.inkmind'), { recursive: true })
  setAppConstants({
    ...original,
    workflow: { ...original.workflow, retryBackoffMs: [0, 0] },
  })
  setHandler(defaultHandler)
})

afterEach(async () => {
  setAppConstants(original)
  await rmWithRetry(cwd)
})

describe('WorkflowEngine · 正常流程与持久化', () => {
  it('两对节点通过路径：顺序执行、传递交接上下文、落盘检查点/事件/尝试详情/交接', async () => {
    const graph: WorkflowGraph = {
      entryNodeId: 'p-1',
      nodes: [prompt('p-1'), review('r-1'), prompt('p-2'), review('r-2')],
      edges: [
        { id: 'e-1', from: 'p-1', to: 'r-1', when: 'always' },
        { id: 'e-2', from: 'r-1', to: 'p-2', when: 'pass' },
        { id: 'e-3', from: 'p-2', to: 'r-2', when: 'always' },
      ],
    }
    const before = Date.now()
    const { run, runId } = await startEngine(graph, { input: '本卷大纲' })
    expect(run.status).toBe('completed')
    expect(run.terminalReason).toBeUndefined()
    expect(run.currentNodeId).toBeUndefined()
    expect(run.finishedAt).toBeTruthy()
    expect(Date.parse(run.finishedAt!)).toBeGreaterThanOrEqual(before - 1000)
    expect(run.input).toBe('本卷大纲')
    expect(run.stats).toEqual({ nodeRuns: 4, attempts: 4 })
    for (const node of graph.nodes) {
      expect(run.nodeStates[node.id]).toMatchObject({ status: 'completed', title: node.title })
      expect(run.nodeStates[node.id]!.visits).toHaveLength(1)
      expect(run.nodeStates[node.id]!.visits[0]).toMatchObject({ visit: 1, status: 'completed', transitioned: true })
    }
    expect(run.transitions.map(t => [t.from, t.to, t.when, t.edgeId])).toEqual([
      ['p-1', 'r-1', 'always', 'e-1'],
      ['r-1', 'p-2', 'pass', 'e-2'],
      ['p-2', 'r-2', 'always', 'e-3'],
      ['r-2', undefined, 'pass', undefined],
    ])

    const calls = mocks.executeNodeAttempt.mock.calls.map(call => call[0])
    expect(calls.map((c: any) => `${c.node.id}:${c.visit}:${c.attempt}`)).toEqual(['p-1:1:1', 'r-1:1:1', 'p-2:1:1', 'r-2:1:1'])
    expect(calls[0]).toMatchObject({ runInput: '本卷大纲' })
    expect(calls[0].promptIncoming).toBeUndefined()
    expect(calls[1].reviewInput.reviewedPrompt.id).toBe('p-1')
    expect(calls[1].reviewInput.reviewedHandoff.nodeId).toBe('p-1')
    // p2 收到来自 r1 的通过结论与 p1 交接摘要
    expect(calls[2].promptIncoming).toMatchObject({
      when: 'pass', reviewTitle: '审查 r-1', reviewedNodeTitle: '执行 p-1',
      verdict: verdictPass,
    })
    expect(calls[2].promptIncoming.reviewedHandoff.nodeId).toBe('p-1')
    expect(calls[3].reviewInput.reviewedPrompt.id).toBe('p-2')
    // 审查 r2 携带自己的历史结论（首次为空）
    expect(calls[3].reviewInput.previousVerdicts).toBeUndefined()

    // 尝试详情与交接文件
    const detail = await readAttemptDetail(cwd, runId, 'p-1', 1, 1)
    expect(detail).toMatchObject({
      runId, nodeId: 'p-1', kind: 'prompt', title: '执行 p-1', visit: 1, attempt: 1,
      status: 'completed', prompt: 'prompt-p-1', sessionKey: 'wf:key:p-1:1:1',
    })
    expect(detail!.handoff!.nodeId).toBe('p-1')
    const handoffRaw = JSON.parse(await readFile(join(cwd, '.inkmind', C().paths.workflowRunsDir, runId, 'handoffs', 'p-2', 'v1-a1.json'), 'utf-8'))
    expect(handoffRaw).toMatchObject({ nodeId: 'p-2', status: 'completed' })
    const events = (await readFile(join(cwd, '.inkmind', C().paths.workflowRunsDir, runId, 'events.jsonl'), 'utf-8'))
      .trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    expect(events[0]).toMatchObject({ type: 'run-started' })
    expect(events.filter(e => e.type === 'node-enter').map(e => [e.nodeId, e.visit])).toEqual([['p-1', 1], ['r-1', 1], ['p-2', 1], ['r-2', 1]])
    expect(events.filter(e => e.type === 'attempt-started')).toHaveLength(4)
    expect(events.filter(e => e.type === 'attempt-settled')).toHaveLength(4)
    expect(events.filter(e => e.type === 'edge-taken')).toHaveLength(4)
    expect(events.at(-1)).toMatchObject({ type: 'run-finished', status: 'completed' })

    // 推送事件
    const channels = sent.map(item => item.channel)
    expect(channels.filter(c => c === C().ipcChannels.WORKFLOW_NODE_START)).toHaveLength(4)
    expect(channels.filter(c => c === C().ipcChannels.WORKFLOW_NODE_SETTLED)).toHaveLength(4)
    expect(channels.filter(c => c === C().ipcChannels.WORKFLOW_TRANSITION)).toHaveLength(4)
    const complete = sent.filter(item => item.channel === C().ipcChannels.WORKFLOW_COMPLETE)
    expect(complete).toHaveLength(1)
    expect(complete[0]!.payload).toMatchObject({ runId, workflowId: 'wf-1', status: 'completed' })
    expect(mocks.writeLog).toHaveBeenCalledWith('info', 'workflow', expect.stringContaining(`run_finished run=${runId} status=completed`))
  })

  it('审查未通过经 fail 边回退上游执行节点：重新生成访问与新会话键，直到通过', async () => {
    const graph = rollbackGraph()
    setHandler((input) => {
      if (input.node.kind === 'prompt') return promptOutcome(input.node, input.visit, input.attempt)
      if (input.node.id === 'r-2' && input.visit === 1) return reviewOutcome(input.node, input.visit, input.attempt, verdictFail)
      return reviewOutcome(input.node, input.visit, input.attempt, verdictPass)
    })
    const { run } = await startEngine(graph)
    expect(run.status).toBe('completed')
    const sequence = mocks.executeNodeAttempt.mock.calls.map(call => {
      const input = call[0] as any
      return `${input.node.id}:v${input.visit}:a${input.attempt}`
    })
    expect(sequence).toEqual([
      'p-1:v1:a1', 'r-1:v1:a1', 'p-2:v1:a1', 'r-2:v1:a1',
      'p-1:v2:a1', 'r-1:v2:a1', 'p-2:v2:a1', 'r-2:v2:a1',
    ])
    expect(run.stats).toEqual({ nodeRuns: 8, attempts: 8 })
    expect(run.nodeStates['p-1']!.visits).toHaveLength(2)
    expect(run.nodeStates['r-2']!.visits.map(v => v.verdict?.pass)).toEqual([false, true])
    expect(run.transitions.map(t => `${t.from}>${t.to ?? 'END'}:${t.when}`)).toEqual([
      'p-1>r-1:always', 'r-1>p-2:pass', 'p-2>r-2:always', 'r-2>p-1:fail',
      'p-1>r-1:always', 'r-1>p-2:pass', 'p-2>r-2:always', 'r-2>END:pass',
    ])
    // 回退后的 p1 收到失败审查结论；p2 第二次收到上次交接
    const calls = mocks.executeNodeAttempt.mock.calls.map(call => call[0] as any)
    expect(calls[4].promptIncoming).toMatchObject({ when: 'fail', reviewTitle: '审查 r-2', verdict: verdictFail })
    expect(calls[4].promptIncoming.targetLastHandoff.nodeId).toBe('p-1')
    expect(calls[6].promptIncoming.targetLastHandoff.visit).toBe(1)
    expect(calls[7].reviewInput.previousVerdicts).toEqual([verdictFail])
    // 每次访问/尝试详情独立落盘
    expect(await readAttemptDetail(cwd, run.runId, 'p-1', 2, 1)).toMatchObject({ visit: 2 })
    expect(await readAttemptDetail(cwd, run.runId, 'r-2', 1, 1)).toMatchObject({ verdict: verdictFail })
  })

  it('审查未通过且无 fail 边：运行终止为 failed 并保留原因', async () => {
    setHandler(input => input.node.kind === 'prompt'
      ? promptOutcome(input.node, input.visit, input.attempt)
      : reviewOutcome(input.node, input.visit, input.attempt, verdictFail))
    const { run } = await startEngine(singlePairGraph())
    expect(run.status).toBe('failed')
    expect(run.terminalReason).toContain('未通过')
    expect(run.terminalReason).toContain('未通过')
    expect(run.currentNodeId).toBeUndefined()
    expect(run.nodeStates['r-1']!.visits[0]!.verdict).toEqual(verdictFail)
    expect(run.transitions.at(-1)).toMatchObject({ from: 'r-1', when: 'fail' })
    expect(run.transitions.at(-1)!.to).toBeUndefined()
    const complete = sent.find(item => item.channel === C().ipcChannels.WORKFLOW_COMPLETE)
    expect(complete!.payload).toMatchObject({ status: 'failed' })
  })

  it('达到最大访问次数后终止为 failed（即使图可可无限回退）', async () => {
    const graph: WorkflowGraph = {
      entryNodeId: 'p-1',
      nodes: [prompt('p-1', { maxVisits: 2 }), review('r-1')],
      edges: [
        { id: 'e-1', from: 'p-1', to: 'r-1', when: 'always' },
        { id: 'e-2', from: 'r-1', to: 'p-1', when: 'fail' },
      ],
    }
    setHandler(input => input.node.kind === 'prompt'
      ? promptOutcome(input.node, input.visit, input.attempt)
      : reviewOutcome(input.node, input.visit, input.attempt, verdictFail))
    const { run } = await startEngine(graph)
    expect(run.status).toBe('failed')
    expect(run.terminalReason).toContain('达到最大访问次数 2')
    expect(run.nodeStates['p-1']!.visits).toHaveLength(2)
    expect(run.nodeStates['p-1']!.status).toBe('failed')
    expect(mocks.executeNodeAttempt).toHaveBeenCalledTimes(4)
  })

  it('审查节点访问上限跟随配套执行节点的 maxVisits（可超过全局默认值）', async () => {
    const graph: WorkflowGraph = {
      entryNodeId: 'p-1',
      nodes: [prompt('p-1', { maxVisits: 6 }), review('r-1')],
      edges: [
        { id: 'e-1', from: 'p-1', to: 'r-1', when: 'always' },
        { id: 'e-2', from: 'r-1', to: 'p-1', when: 'fail' },
      ],
    }
    setHandler(input => input.node.kind === 'prompt'
      ? promptOutcome(input.node, input.visit, input.attempt)
      : reviewOutcome(input.node, input.visit, input.attempt, input.visit < 6 ? verdictFail : verdictPass))
    const { run } = await startEngine(graph)
    expect(run.status).toBe('completed')
    expect(run.nodeStates['p-1']!.visits).toHaveLength(6)
    expect(run.nodeStates['r-1']!.visits).toHaveLength(6)
  })

  it('活动运行条目回调：isFinished 随引擎终态变化，run 返回实时运行对象', async () => {
    const graph = singlePairGraph()
    const run = createFreshRun({ runId: 'run-entry-callbacks', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试工作流', graph })
    const entry = WorkflowEngine.start({
      windowManager, cwd, novelId: 'nv-1', agentDir: join(cwd, '.inkmind'), run, graph, fresh: true,
    })
    expect(entry.isFinished()).toBe(false)
    expect(entry.run()).toBe(run)
    await entry.settled
    expect(entry.isFinished()).toBe(true)
    expect(entry.run()).toBe(run)
    expect(entry.run().status).toBe('completed')
  })

  it('运行记录缺少节点状态时自动补齐并继续执行', async () => {
    const graph = singlePairGraph()
    const run = createFreshRun({ runId: 'run-missing-state', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试工作流', graph })
    run.status = 'running'
    run.currentNodeId = 'p-1'
    run.nodeStates = {}
    const { run: completed } = await startEngine(graph, { run, fresh: false })
    expect(completed.status).toBe('completed')
    expect(completed.nodeStates['p-1']).toMatchObject({
      nodeId: 'p-1', kind: 'prompt', title: '执行 p-1', status: 'completed',
    })
    expect(completed.nodeStates['r-1']).toMatchObject({
      nodeId: 'r-1', kind: 'review', title: '审查 r-1', status: 'completed',
    })
  })

  it('节点进度经 onProgress 转发；运行结束后迟到进度被忽略', async () => {
    let lateProgress: ((payload: { textDelta: string }) => void) | undefined
    setHandler(input => {
      if (input.node.id === 'p-1') {
        input.onProgress({ textDelta: '实时进度' })
        lateProgress = input.onProgress
      }
      return defaultHandler(input)
    })
    const { runId } = await startEngine(singlePairGraph())
    const progressEvents = sent.filter(item => item.channel === C().ipcChannels.WORKFLOW_NODE_PROGRESS)
    expect(progressEvents).toHaveLength(1)
    expect(progressEvents[0]!.payload).toMatchObject({
      runId, nodeId: 'p-1', visit: 1, attempt: 1, textDelta: '实时进度',
    })
    expect(lateProgress).toBeDefined()
    lateProgress!({ textDelta: '迟到进度' })
    expect(sent.filter(item => item.channel === C().ipcChannels.WORKFLOW_NODE_PROGRESS)).toHaveLength(1)
  })
})

describe('WorkflowEngine · 自动重试与退避', () => {
  it('非基础设施失败（如审查结论无效）按退避重试，成功后继续', async () => {
    setAppConstants({ ...original, workflow: { ...original.workflow, retryBackoffMs: [30, 40] } })
    setHandler(input => {
      if (input.node.kind === 'prompt') return promptOutcome(input.node, input.visit, input.attempt)
      if (input.attempt === 1) return failedOutcome('审查结论无效：不是合法 JSON')
      if (input.attempt === 2) return failedOutcome('审查结论无效：缺少 pass')
      return reviewOutcome(input.node, input.visit, input.attempt, verdictPass)
    })
    const started = Date.now()
    const { run } = await startEngine(singlePairGraph())
    const elapsed = Date.now() - started
    expect(run.status).toBe('completed')
    expect(elapsed).toBeGreaterThanOrEqual(50)
    expect(run.nodeStates['r-1']!.visits[0]!.attempts.map(a => a.status)).toEqual(['failed', 'failed', 'completed'])
    expect(run.stats.attempts).toBe(4)
    const settled = sent.filter(item => item.channel === C().ipcChannels.WORKFLOW_NODE_SETTLED && item.payload.nodeId === 'r-1')
    expect(settled.map(item => item.payload.status)).toEqual(['failed', 'failed', 'completed'])
  })

  it('达到尝试上限：节点失败并终止运行，尝试记录如实落盘', async () => {
    setHandler(input => input.node.kind === 'prompt'
      ? promptOutcome(input.node, input.visit, input.attempt)
      : failedOutcome('审查结论无效'))
    const { run, runId } = await startEngine(singlePairGraph())
    expect(run.status).toBe('failed')
    expect(run.terminalReason).toContain(`已尝试 ${C().workflow.attemptLimit} 次`)
    const attempts = run.nodeStates['r-1']!.visits[0]!.attempts
    expect(attempts).toHaveLength(C().workflow.attemptLimit)
    expect(attempts.every(a => a.status === 'failed' && a.error === '审查结论无效')).toBe(true)
    expect(run.stats.attempts).toBe(1 + C().workflow.attemptLimit)
    // 每次尝试详情独立文件
    for (let attempt = 1; attempt <= C().workflow.attemptLimit; attempt += 1) {
      const detail = await readAttemptDetail(cwd, runId, 'r-1', 1, attempt)
      expect(detail).toMatchObject({ attempt, status: 'failed', error: '审查结论无效' })
    }
  })

  it('鉴权失败立即终止不重试；其他基础设施失败按退避重试后成功', async () => {
    setHandler(() => failedOutcome('模型调用失败：401 invalid api key', 'auth'))
    const auth = await startEngine(singlePairGraph())
    expect(auth.run.status).toBe('failed')
    expect(auth.run.terminalReason).toContain('鉴权失败')
    expect(mocks.executeNodeAttempt).toHaveBeenCalledTimes(1)

    mocks.executeNodeAttempt.mockClear()
    setHandler(input => {
      if (input.node.id === 'p-1') {
        if (input.attempt === 1) return failedOutcome('模型调用失败：429 rate limit', 'provider')
        return promptOutcome(input.node, input.visit, input.attempt)
      }
      return reviewOutcome(input.node, input.visit, input.attempt, verdictPass)
    })
    const retried = await startEngine(singlePairGraph(), { run: createFreshRunForTest(singlePairGraph(), 'run-retry') })
    expect(retried.run.status).toBe('completed')
    expect(retried.run.nodeStates['p-1']!.visits[0]!.attempts.map(a => a.status)).toEqual(['failed', 'completed'])

    mocks.executeNodeAttempt.mockClear()
    setHandler(() => failedOutcome('代理 writer 未绑定模型', 'config'))
    const config = await startEngine(singlePairGraph(), { run: createFreshRunForTest(singlePairGraph(), 'run-config') })
    expect(config.run.status).toBe('failed')
    expect(config.run.terminalReason).toContain('配置错误')
    expect(config.run.terminalReason).toContain('未绑定模型')
    expect(mocks.executeNodeAttempt).toHaveBeenCalledTimes(1)
  })
})

function createFreshRunForTest(graph: WorkflowGraph, runId: string): WorkflowRun {
  return createFreshRun({ runId, workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试工作流', graph })
}

describe('WorkflowEngine · 中止与检查点续跑', () => {
  it('运行中用户中止：在途尝试结算为 aborted，运行终态 aborted', async () => {
    let resolveAttempt!: (outcome: NodeAttemptOutcome) => void
    setHandler(input => new Promise<NodeAttemptOutcome>((resolve) => {
      resolveAttempt = resolve
      input.signal.addEventListener('abort', () => resolve(abortedOutcome()), { once: true })
      if (input.signal.aborted) resolve(abortedOutcome())
    }))
    const run = createFreshRun({ runId: 'run-abort', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试工作流', graph: singlePairGraph() })
    const entry = WorkflowEngine.start({
      windowManager, cwd, novelId: 'nv-1', agentDir: join(cwd, '.inkmind'), run, graph: singlePairGraph(), fresh: true,
    })
    await vi.waitFor(() => expect(mocks.executeNodeAttempt).toHaveBeenCalled())
    entry.abort()
    await entry.settled
    const stored = (await readRun(cwd, 'nv-1', 'run-abort'))!
    expect(stored.status).toBe('aborted')
    expect(stored.terminalReason).toBe('工作流已中止')
    expect(stored.nodeStates['p-1']!.status).toBe('aborted')
    expect(stored.nodeStates['p-1']!.visits[0]).toMatchObject({ status: 'aborted' })
    expect(sent.find(item => item.channel === C().ipcChannels.WORKFLOW_COMPLETE)!.payload).toMatchObject({ status: 'aborted' })
    expect(resolveAttempt).toBeDefined()
  })

  it('重试退避等待期间中止：立即终止为 aborted，不发起下一次尝试', async () => {
    setAppConstants({ ...original, workflow: { ...original.workflow, retryBackoffMs: [5000, 5000] } })
    setHandler(() => failedOutcome('普通失败'))
    const run = createFreshRun({ runId: 'run-abort-backoff', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试工作流', graph: singlePairGraph() })
    const entry = WorkflowEngine.start({
      windowManager, cwd, novelId: 'nv-1', agentDir: join(cwd, '.inkmind'), run, graph: singlePairGraph(), fresh: true,
    })
    await vi.waitFor(() => expect(mocks.executeNodeAttempt).toHaveBeenCalledTimes(1))
    await new Promise(resolve => setTimeout(resolve, 30))
    const started = Date.now()
    entry.abort()
    await entry.settled
    expect(Date.now() - started).toBeLessThan(2000)
    const stored = (await readRun(cwd, 'nv-1', 'run-abort-backoff'))!
    expect(stored.status).toBe('aborted')
    expect(stored.nodeStates['p-1']!.visits[0]!.attempts).toHaveLength(1)
    expect(mocks.executeNodeAttempt).toHaveBeenCalledTimes(1)
  })

  it('活动运行期间持有跨进程删除守卫租约，终态后释放', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    setHandler(async (input) => {
      await gate
      return input.node.kind === 'prompt'
        ? promptOutcome(input.node, input.visit, input.attempt)
        : reviewOutcome(input.node, input.visit, input.attempt, verdictPass)
    })
    const run = createFreshRun({ runId: 'run-lease', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试工作流', graph: singlePairGraph() })
    const entry = WorkflowEngine.start({
      windowManager, cwd, novelId: 'nv-1', agentDir: join(cwd, '.inkmind'), run, graph: singlePairGraph(), fresh: true,
    })
    await vi.waitFor(() => expect(mocks.executeNodeAttempt).toHaveBeenCalled())
    const leaseDir = join(cwd, '.inkmind', C().paths.backgroundTasksDir)
    const during = await readdir(leaseDir).catch(() => [] as string[])
    expect(during).toHaveLength(1)
    expect(JSON.parse(await readFile(join(leaseDir, during[0]!), 'utf-8'))).toMatchObject({ pid: process.pid })
    release()
    await entry.settled
    expect(await readdir(leaseDir)).toEqual([])
  })

  it('崩溃续跑：运行中的在途尝试作废，以新尝试（全新会话）继续同一访问', async () => {
    const graph = singlePairGraph()
    const now = new Date().toISOString()
    const run = createFreshRun({ runId: 'run-crash-running', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试工作流', graph })
    run.status = 'running'
    run.currentNodeId = 'p-1'
    run.nodeStates['p-1'] = {
      nodeId: 'p-1', kind: 'prompt', title: '执行 p-1', status: 'running',
      visits: [{ visit: 1, status: 'running', startedAt: now, attempts: [{ attempt: 1, status: 'running', startedAt: now }] }],
    }
    run.stats = { nodeRuns: 1, attempts: 1 }
    const { run: resumed } = await startEngine(graph, { run, fresh: false })
    expect(resumed.status).toBe('completed')
    expect(resumed.nodeStates['p-1']!.visits).toHaveLength(1)
    expect(resumed.nodeStates['p-1']!.visits[0]!.attempts.map(a => a.status)).toEqual(['failed', 'completed'])
    expect(resumed.nodeStates['p-1']!.visits[0]!.attempts[0]!.error).toContain('进程中断')
    expect(mocks.executeNodeAttempt.mock.calls.map(call => {
      const input = call[0] as any
      return `${input.node.id}:v${input.visit}:a${input.attempt}`
    })).toEqual(['p-1:v1:a2', 'r-1:v1:a1'])
  })

  it('崩溃续跑：最后一次尝试中断不消耗尝试预算，仍以新尝试继续完成', async () => {
    const graph = singlePairGraph()
    const now = new Date().toISOString()
    const run = createFreshRun({ runId: 'run-crash-last-attempt', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试工作流', graph })
    run.status = 'running'
    run.currentNodeId = 'p-1'
    run.nodeStates['p-1'] = {
      nodeId: 'p-1', kind: 'prompt', title: '执行 p-1', status: 'running',
      visits: [{
        visit: 1, status: 'running', startedAt: now,
        attempts: [
          { attempt: 1, status: 'failed', startedAt: now, error: '普通失败' },
          { attempt: 2, status: 'failed', startedAt: now, error: '普通失败' },
          { attempt: 3, status: 'running', startedAt: now },
        ],
      }],
    }
    run.stats = { nodeRuns: 1, attempts: 3 }
    setHandler(defaultHandler)
    const { run: resumed } = await startEngine(graph, { run, fresh: false })
    expect(resumed.status).toBe('completed')
    expect(resumed.nodeStates['p-1']!.visits[0]!.attempts.map(a => a.status)).toEqual(['failed', 'failed', 'failed', 'completed'])
    expect(resumed.nodeStates['p-1']!.visits[0]!.attempts[2]!.error).toContain('进程中断')
    expect((mocks.executeNodeAttempt.mock.calls[0]![0] as { attempt: number }).attempt).toBe(4)
  })

  it('崩溃续跑：已有真实失败尝试已达上限时直接终态，不发起新尝试', async () => {
    const graph = singlePairGraph()
    const now = new Date().toISOString()
    const run = createFreshRun({ runId: 'run-crash-exhausted', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试工作流', graph })
    run.status = 'running'
    run.currentNodeId = 'p-1'
    run.nodeStates['p-1'] = {
      nodeId: 'p-1', kind: 'prompt', title: '执行 p-1', status: 'running',
      visits: [{
        visit: 1, status: 'running', startedAt: now,
        attempts: [1, 2, 3].map(attempt => ({ attempt, status: 'failed' as const, startedAt: now, error: `失败${attempt}` })),
      }],
    }
    run.stats = { nodeRuns: 1, attempts: 3 }
    const { run: failed } = await startEngine(graph, { run, fresh: false })
    expect(failed.status).toBe('failed')
    expect(failed.terminalReason).toContain('已尝试 3 次')
    expect(mocks.executeNodeAttempt).not.toHaveBeenCalled()
  })

  it('崩溃续跑：已完成但未处理出边的访问只补走转移，不重复执行节点', async () => {
    const graph = singlePairGraph()
    const run = createFreshRun({ runId: 'run-crash-completed', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试工作流', graph })
    run.status = 'running'
    run.currentNodeId = 'p-1'
    run.nodeStates['p-1'] = {
      nodeId: 'p-1', kind: 'prompt', title: '执行 p-1', status: 'completed',
      visits: [{
        visit: 1, status: 'completed', startedAt: 't', finishedAt: 't', attempts: [{ attempt: 1, status: 'completed', startedAt: 't' }],
        handoff: manualHandoff('p-1', 'prompt', '执行 p-1'),
      }],
    }
    run.stats = { nodeRuns: 1, attempts: 1 }
    const { run: resumed } = await startEngine(graph, { run, fresh: false })
    expect(resumed.status).toBe('completed')
    expect(mocks.executeNodeAttempt).toHaveBeenCalledTimes(1)
    expect((mocks.executeNodeAttempt.mock.calls[0]![0] as any).node.id).toBe('r-1')
    expect(resumed.transitions.map(t => `${t.from}>${t.to ?? 'END'}:${t.when}`)).toEqual(['p-1>r-1:always', 'r-1>END:pass'])
  })

  it('崩溃续跑：已完成且已处理出边的访问在回退再次进入时创建新访问并重新执行', async () => {
    const graph = rollbackGraph()
    const now = new Date().toISOString()
    const run = createFreshRun({ runId: 'run-crash-reenter', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试工作流', graph })
    run.status = 'running'
    run.currentNodeId = 'p-1'
    run.nodeStates['p-1'] = {
      nodeId: 'p-1', kind: 'prompt', title: '执行 p-1', status: 'completed',
      visits: [{
        visit: 1, status: 'completed', startedAt: now, finishedAt: now, transitioned: true,
        attempts: [{ attempt: 1, status: 'completed', startedAt: now }],
        handoff: manualHandoff('p-1', 'prompt', '执行 p-1'),
      }],
    }
    run.nodeStates['r-1'] = {
      nodeId: 'r-1', kind: 'review', title: '审查 r-1', status: 'completed',
      visits: [{
        visit: 1, status: 'completed', startedAt: now, finishedAt: now, transitioned: true,
        attempts: [{ attempt: 1, status: 'completed', startedAt: now }], verdict: verdictPass,
      }],
    }
    run.nodeStates['p-2'] = {
      nodeId: 'p-2', kind: 'prompt', title: '执行 p-2', status: 'completed',
      visits: [{
        visit: 1, status: 'completed', startedAt: now, finishedAt: now, transitioned: true,
        attempts: [{ attempt: 1, status: 'completed', startedAt: now }],
        handoff: manualHandoff('p-2', 'prompt', '执行 p-2'),
      }],
    }
    run.nodeStates['r-2'] = {
      nodeId: 'r-2', kind: 'review', title: '审查 r-2', status: 'completed',
      visits: [{
        visit: 1, status: 'completed', startedAt: now, finishedAt: now, transitioned: true,
        attempts: [{ attempt: 1, status: 'completed', startedAt: now }], verdict: verdictFail,
      }],
    }
    run.transitions = [
      { at: now, from: 'p-1', to: 'r-1', edgeId: 'e-1', when: 'always' },
      { at: now, from: 'r-1', to: 'p-2', edgeId: 'e-2', when: 'pass' },
      { at: now, from: 'p-2', to: 'r-2', edgeId: 'e-3', when: 'always' },
      { at: now, from: 'r-2', to: 'p-1', edgeId: 'e-4', when: 'fail' },
    ]
    setHandler((input) => {
      if (input.node.kind === 'prompt') return promptOutcome(input.node, input.visit, input.attempt)
      return reviewOutcome(input.node, input.visit, input.attempt, verdictPass)
    })
    const { run: resumed } = await startEngine(graph, { run, fresh: false })
    expect(resumed.status).toBe('completed')
    expect(mocks.executeNodeAttempt.mock.calls.map(call => {
      const input = call[0] as any
      return `${input.node.id}:v${input.visit}:a${input.attempt}`
    })).toEqual(['p-1:v2:a1', 'r-1:v2:a1', 'p-2:v2:a1', 'r-2:v2:a1'])
    expect(resumed.nodeStates['p-1']!.visits.map(v => v.visit)).toEqual([1, 2])
  })

  it('崩溃续跑：当前节点已失败/中止的访问直接终态，不再执行', async () => {
    const graph = singlePairGraph()
    const run = createFreshRun({ runId: 'run-crash-failed', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试工作流', graph })
    run.status = 'running'
    run.currentNodeId = 'p-1'
    run.nodeStates['p-1'] = {
      nodeId: 'p-1', kind: 'prompt', title: '执行 p-1', status: 'failed',
      visits: [{ visit: 1, status: 'failed', startedAt: 't', finishedAt: 't', attempts: [], error: '上次已失败' }],
    }
    const { run: resumed } = await startEngine(graph, { run, fresh: false })
    expect(resumed.status).toBe('failed')
    expect(resumed.terminalReason).toBe('上次已失败')
    expect(mocks.executeNodeAttempt).not.toHaveBeenCalled()
  })

  it('当前节点不存在于图快照：直接失败收口', async () => {
    const graph = singlePairGraph()
    const run = createFreshRun({ runId: 'run-missing-node', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试工作流', graph })
    run.status = 'running'
    run.currentNodeId = 'ghost'
    const { run: resumed } = await startEngine(graph, { run, fresh: false })
    expect(resumed.status).toBe('failed')
    expect(resumed.terminalReason).toBe('当前节点不存在')
    expect(mocks.executeNodeAttempt).not.toHaveBeenCalled()
  })

  it('崩溃续跑：上游审查访问已完成但无结论时，进入上下文不带 verdict', async () => {
    const graph = singlePairGraph()
    const now = new Date().toISOString()
    const run = createFreshRun({ runId: 'run-no-verdict', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试工作流', graph })
    run.status = 'running'
    run.currentNodeId = 'p-1'
    run.nodeStates['r-1'] = {
      nodeId: 'r-1', kind: 'review', title: '审查 r-1', status: 'completed',
      visits: [{
        visit: 1, status: 'completed', startedAt: now, finishedAt: now, transitioned: true,
        attempts: [{ attempt: 1, status: 'completed', startedAt: now }],
      }],
    }
    run.transitions = [{ at: now, from: 'r-1', to: 'p-1', when: 'pass', edgeId: 'e-1' }]
    let incoming: Record<string, unknown> | undefined
    setHandler(input => {
      if (input.node.id === 'p-1' && incoming === undefined) incoming = input.promptIncoming
      return defaultHandler(input)
    })
    const { run: completed } = await startEngine(graph, { run, fresh: false })
    expect(completed.status).toBe('completed')
    expect(incoming).toMatchObject({ when: 'pass', reviewTitle: '审查 r-1', reviewedNodeTitle: '执行 p-1' })
    expect(incoming).not.toHaveProperty('verdict')
  })

  it('访问执行循环开始前已中止：访问/节点/运行均标记 aborted 且不发起尝试', async () => {
    const graph = singlePairGraph()
    const run = createFreshRun({ runId: 'run-visit-aborted', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试工作流', graph })
    const engine = new WorkflowEngine({
      windowManager, cwd, novelId: 'nv-1', agentDir: join(cwd, '.inkmind'), run, graph, fresh: true,
    })
    engine.abort()
    const node = graph.nodes[0]!
    const state = run.nodeStates['p-1']!
    const visit = { visit: 1, status: 'running' as const, startedAt: new Date().toISOString(), attempts: [] }
    state.visits.push(visit)
    state.status = 'running'
    try {
      const completed = await (engine as unknown as {
        runVisit: (node: unknown, state: unknown, visit: unknown) => Promise<boolean>
      }).runVisit(node, state, visit)
      expect(completed).toBe(false)
      expect(mocks.executeNodeAttempt).not.toHaveBeenCalled()
      const stored = await readRun(cwd, 'nv-1', 'run-visit-aborted')
      expect(stored).not.toBeNull()
      expect(stored!.status).toBe('aborted')
      expect(stored!.terminalReason).toBe('工作流已中止')
      expect(stored!.nodeStates['p-1']!.status).toBe('aborted')
      expect(stored!.nodeStates['p-1']!.visits[0]).toMatchObject({ status: 'aborted', startedAt: visit.startedAt })
      expect(stored!.nodeStates['p-1']!.visits[0]!.finishedAt).toBeTruthy()
    } finally {
      const active = activeWorkflowEntry('nv-1', 'run-visit-aborted')
      if (active) unregisterWorkflowRun(active)
    }
  })

  it('退避等待直接中止：delayAbortable 通过 abort 监听立即返回 false', async () => {
    const graph = singlePairGraph()
    const run = createFreshRun({ runId: 'run-delay-abort-listener', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试工作流', graph })
    const engine = new WorkflowEngine({
      windowManager, cwd, novelId: 'nv-1', agentDir: join(cwd, '.inkmind'), run, graph, fresh: true,
    })
    try {
      const pending = (engine as unknown as { delayAbortable: (ms: number) => Promise<boolean> }).delayAbortable(5000)
      engine.abort()
      await expect(pending).resolves.toBe(false)
    } finally {
      const active = activeWorkflowEntry('nv-1', 'run-delay-abort-listener')
      if (active) unregisterWorkflowRun(active)
    }
  })
})

describe('WorkflowEngine · 执行器异常兜底', () => {
  it('executeNodeAttempt 抛出（如上下文构建失败）按尝试失败处理并在上限后终态', async () => {
    mocks.executeNodeAttempt.mockRejectedValue(new Error('上下文异常'))
    const { run, runId } = await startEngine(singlePairGraph())
    expect(run.status).toBe('failed')
    expect(run.terminalReason).toContain('已尝试 3 次')
    const attempts = run.nodeStates['p-1']!.visits[0]!.attempts
    expect(attempts).toHaveLength(3)
    expect(attempts.every(a => a.error === '上下文异常')).toBe(true)
    const detail = await readAttemptDetail(cwd, runId, 'p-1', 1, 1)
    expect(detail).toMatchObject({ error: '上下文异常', sessionKey: '', prompt: '' })
  })

  it('发起前已中止：直接 aborted 收口，不执行任何节点', async () => {
    const run = createFreshRun({ runId: 'run-pre-abort', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试工作流', graph: singlePairGraph() })
    const entry = WorkflowEngine.start({
      windowManager, cwd, novelId: 'nv-1', agentDir: join(cwd, '.inkmind'), run, graph: singlePairGraph(), fresh: true,
    })
    entry.abort()
    await entry.settled
    const stored = (await readRun(cwd, 'nv-1', 'run-pre-abort'))!
    expect(stored.status).toBe('aborted')
    expect(mocks.executeNodeAttempt).not.toHaveBeenCalled()
  })

  it('运行循环意外异常（终态日志抛出）触发 execute 兜底 failed 终态', async () => {
    mocks.writeLog.mockImplementationOnce(() => { throw new Error('日志写入失败') })
    const { run } = await startEngine(singlePairGraph())
    expect(run.status).toBe('failed')
    expect(run.terminalReason).toBe('日志写入失败')
    const complete = sent.filter(item => item.channel === C().ipcChannels.WORKFLOW_COMPLETE).at(-1)
    expect(complete!.payload).toMatchObject({ status: 'failed', terminalReason: '日志写入失败' })
    expect(mocks.writeLog).toHaveBeenCalledWith(
      'warn', 'workflow', expect.stringContaining('run_finished run=run-test-1 status=failed reason=日志写入失败'),
    )
  })

  it('执行节点缺少配套审查节点：processTransition 失败收口', async () => {
    const graph: WorkflowGraph = { entryNodeId: 'p-1', nodes: [prompt('p-1')], edges: [] }
    const { run } = await startEngine(graph)
    expect(run.status).toBe('failed')
    expect(run.terminalReason).toBe('执行节点「执行 p-1」缺少配套审查节点')
    const complete = sent.filter(item => item.channel === C().ipcChannels.WORKFLOW_COMPLETE).at(-1)
    expect(complete!.payload).toMatchObject({
      status: 'failed', terminalReason: '执行节点「执行 p-1」缺少配套审查节点',
    })
  })

  it('审查节点完成但缺少审查结论：processTransition 失败收口', async () => {
    setHandler(input => {
      if (input.node.kind === 'prompt') return promptOutcome(input.node, input.visit, input.attempt)
      const outcome = reviewOutcome(input.node, input.visit, input.attempt, verdictPass)
      delete outcome.verdict
      delete outcome.handoff
      return outcome
    })
    const { run } = await startEngine(singlePairGraph())
    expect(run.status).toBe('failed')
    expect(run.terminalReason).toBe('审查节点「审查 r-1」缺少审查结论')
    expect(run.nodeStates['r-1']!.visits[0]!.status).toBe('completed')
    expect(run.nodeStates['r-1']!.visits[0]!.verdict).toBeUndefined()
  })
})

describe('WorkflowEngine · 持久化失败容错', () => {
  it('writeRun 持久化失败记录错误日志并继续完成；尝试详情写失败留痕', async () => {
    const graph = singlePairGraph()
    const runId = 'run-persist-fail'
    await mkdir(join(cwd, '.inkmind', C().paths.workflowRunsDir), { recursive: true })
    await writeFile(runDir(cwd, runId), 'blocked', 'utf-8')
    const run = createFreshRun({ runId, workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试工作流', graph })
    const entry = WorkflowEngine.start({
      windowManager, cwd, novelId: 'nv-1', agentDir: join(cwd, '.inkmind'), run, graph, fresh: true,
    })
    await entry.settled
    expect(entry.isFinished()).toBe(true)
    expect(mocks.writeLog).toHaveBeenCalledWith(
      'error', 'workflow', expect.stringContaining(`run_persist_failed run=${runId}`),
    )
    expect(mocks.writeLog).toHaveBeenCalledWith(
      'warn', 'workflow', expect.stringContaining('attempt_detail_persist_failed'),
    )
    expect(sent.filter(item => item.channel === C().ipcChannels.WORKFLOW_COMPLETE).at(-1)!.payload).toMatchObject({
      runId, status: 'completed',
    })
    expect(await readRun(cwd, 'nv-1', runId)).toBeNull()
  })

  it('writeAttemptDetail 成功但 writeHandoff 失败：记录警告并继续完成运行', async () => {
    const graph = singlePairGraph()
    const runId = 'run-handoff-fail'
    const dir = runDir(cwd, runId)
    await mkdir(join(dir, 'handoffs'), { recursive: true })
    await writeFile(join(dir, 'handoffs', 'p-1'), 'blocked', 'utf-8')
    const run = createFreshRun({ runId, workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试工作流', graph })
    const entry = WorkflowEngine.start({
      windowManager, cwd, novelId: 'nv-1', agentDir: join(cwd, '.inkmind'), run, graph, fresh: true,
    })
    await entry.settled
    const stored = (await readRun(cwd, 'nv-1', runId))!
    expect(stored.status).toBe('completed')
    expect(await readAttemptDetail(cwd, runId, 'p-1', 1, 1)).not.toBeNull()
    expect(mocks.writeLog).toHaveBeenCalledWith(
      'warn', 'workflow', expect.stringContaining(`attempt_detail_persist_failed run=${runId} node=p-1`),
    )
  })
})
