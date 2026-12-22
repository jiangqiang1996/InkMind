// 工作流引擎：prompt / decision / loop 自由图状态机、不限循环、重试退避、中止、检查点续跑
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, readFile, mkdir, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../../helpers/cleanup.js'
import { C, setAppConstants } from '../../../src/shared/app-config.js'
import type {
  WorkflowDecisionNode,
  WorkflowDecisionVerdict,
  WorkflowGraph,
  WorkflowHandoff,
  WorkflowLoopNode,
  WorkflowPromptNode,
  WorkflowRun,
} from '../../../src/shared/types/workflow.js'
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
let throwOnSend = false

const windowManager = {
  getWebContents: () => ({
    send: (channel: string, payload: Record<string, unknown>) => {
      if (throwOnSend) throw new Error('window destroyed')
      sent.push({ channel, payload })
    },
  }),
} as unknown as WindowManager

function prompt(id: string, extra: Partial<WorkflowPromptNode> = {}): WorkflowPromptNode {
  return {
    id, kind: 'prompt', title: `执行 ${id}`, position: { x: 0, y: 0 },
    instruction: `指令 ${id} {{input}}`, agentId: 'novel-writer', outputMode: 'readonly', writes: [],
    ...extra,
  }
}

function decision(id: string, extra: Partial<WorkflowDecisionNode> = {}): WorkflowDecisionNode {
  return {
    id, kind: 'decision', title: `判断 ${id}`, position: { x: 300, y: 0 },
    instruction: '检查 {{input}}', ...extra,
  }
}

function loop(id: string, items: string[], extra: Partial<WorkflowLoopNode> = {}): WorkflowLoopNode {
  return { id, kind: 'loop', title: `循环 ${id}`, position: { x: 150, y: 0 }, items, ...extra }
}

const verdictPass: WorkflowDecisionVerdict = { pass: true, summary: '通过', defects: [], requiredFixes: [] }
const verdictFail: WorkflowDecisionVerdict = {
  pass: false, summary: '未通过', defects: [{ subject: '缺陷', detail: '详情', suggestion: '建议' }], requiredFixes: ['修复'],
}

function manualHandoff(nodeId: string, kind: 'prompt' | 'decision', title: string, visit = 1, attempt = 1, loopItem?: string): WorkflowHandoff {
  return {
    nodeId, nodeKind: kind, title, visit, attempt, settledAt: new Date().toISOString(),
    status: 'completed', outputSummary: `${title} 摘要`, artifacts: [],
    ...(loopItem !== undefined ? { loopItem } : {}),
  }
}

function promptOutcome(node: WorkflowPromptNode, visit: number, attempt: number, loopItem?: string): NodeAttemptOutcome {
  const now = new Date().toISOString()
  const handoff = manualHandoff(node.id, 'prompt', node.title, visit, attempt, loopItem)
  return {
    status: 'completed', output: `${node.title} 输出`, conversation: [],
    fileChanges: [], handoff, prompt: `prompt-${node.id}`, sessionKey: `wf:key:${node.id}:${visit}:${attempt}`,
    startedAt: now, finishedAt: now,
  }
}

function decisionOutcome(node: WorkflowDecisionNode, visit: number, attempt: number, verdict: WorkflowDecisionVerdict, loopItem?: string): NodeAttemptOutcome {
  const now = new Date().toISOString()
  const handoff: WorkflowHandoff = {
    ...manualHandoff(node.id, 'decision', node.title, visit, attempt, loopItem),
    outputSummary: verdict.summary,
    verdict,
  }
  return {
    status: 'completed', output: JSON.stringify(verdict), conversation: [],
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
  if (input.node.kind === 'decision') return decisionOutcome(input.node, input.visit, input.attempt, verdictPass, input.loopItem)
  return promptOutcome(input.node, input.visit, input.attempt, input.loopItem)
}

async function startEngine(graph: WorkflowGraph, options: { input?: string; fresh?: boolean; run?: WorkflowRun; projectKind?: 'novel' | 'screenplay' } = {}): Promise<{ run: WorkflowRun; runId: string }> {
  const runId = options.run?.runId ?? 'run-test-1'
  const run = options.run ?? createFreshRun({
    runId, workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试工作流', graph,
    ...(options.input !== undefined ? { input: options.input } : {}),
  })
  const entry = WorkflowEngine.start({
    windowManager, cwd, novelId: 'nv-1', agentDir: join(cwd, '.inkmind'),
    run, graph, fresh: options.fresh ?? true, projectKind: options.projectKind ?? 'novel',
  })
  await entry.settled
  const stored = await readRun(cwd, 'nv-1', runId)
  expect(stored).not.toBeNull()
  return { run: stored!, runId }
}

beforeEach(async () => {
  vi.clearAllMocks()
  sent = []
  throwOnSend = false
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

describe('WorkflowEngine · 顺序流程、判断分支与持久化', () => {
  it('执行→判断真→执行：顺序执行、传递上下文、落盘检查点/事件/尝试详情/交接', async () => {
    const graph: WorkflowGraph = {
      entryNodeId: 'p-1',
      nodes: [prompt('p-1'), decision('d-1', { agentId: 'novel-general' }), prompt('p-2', { title: '完成' })],
      edges: [
        { id: 'e-1', from: 'p-1', to: 'd-1', when: 'always' },
        { id: 'e-2', from: 'd-1', to: 'p-2', when: 'pass' },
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
    expect(run.stats).toEqual({ nodeRuns: 3, attempts: 3 })
    for (const node of graph.nodes) {
      expect(run.nodeStates[node.id]).toMatchObject({ status: 'completed', title: node.title })
      expect(run.nodeStates[node.id]!.visits).toHaveLength(1)
      expect(run.nodeStates[node.id]!.visits[0]).toMatchObject({ visit: 1, status: 'completed', transitioned: true })
    }
    expect(run.transitions.map(t => [t.from, t.to, t.when, t.edgeId])).toEqual([
      ['p-1', 'd-1', 'always', 'e-1'],
      ['d-1', 'p-2', 'pass', 'e-2'],
      ['p-2', undefined, 'always', undefined],
    ])

    const calls = mocks.executeNodeAttempt.mock.calls.map(call => call[0])
    expect(calls.map((c: any) => `${c.node.id}:${c.visit}:${c.attempt}`)).toEqual(['p-1:1:1', 'd-1:1:1', 'p-2:1:1'])
    expect(calls[0]).toMatchObject({ runInput: '本卷大纲' })
    expect(calls[0].incoming).toBeUndefined()
    expect(calls[1].incoming.sourceHandoff.nodeId).toBe('p-1')
    expect(calls[1].previousVerdicts).toEqual([])
    expect(calls[1].node.agentId).toBe('novel-general')
    expect(calls[2].incoming).toMatchObject({ when: 'pass', sourceId: 'd-1', sourceKind: 'decision', verdict: verdictPass })
    expect(calls[2].incoming.sourceHandoff.nodeId).toBe('d-1')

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
    expect(events.filter(e => e.type === 'node-enter').map(e => [e.nodeId, e.visit])).toEqual([['p-1', 1], ['d-1', 1], ['p-2', 1]])
    expect(events.filter(e => e.type === 'attempt-started')).toHaveLength(3)
    expect(events.filter(e => e.type === 'attempt-settled')).toHaveLength(3)
    expect(events.filter(e => e.type === 'edge-taken')).toHaveLength(3)
    expect(events.at(-1)).toMatchObject({ type: 'run-finished', status: 'completed' })

    const channels = sent.map(item => item.channel)
    expect(channels.filter(c => c === C().ipcChannels.WORKFLOW_NODE_START)).toHaveLength(3)
    expect(channels.filter(c => c === C().ipcChannels.WORKFLOW_NODE_SETTLED)).toHaveLength(3)
    expect(channels.filter(c => c === C().ipcChannels.WORKFLOW_TRANSITION)).toHaveLength(3)
    const complete = sent.filter(item => item.channel === C().ipcChannels.WORKFLOW_COMPLETE)
    expect(complete).toHaveLength(1)
    expect(complete[0]!.payload).toMatchObject({ runId, workflowId: 'wf-1', status: 'completed' })
    expect(mocks.writeLog).toHaveBeenCalledWith('info', 'workflow', expect.stringContaining(`run_finished run=${runId} status=completed`))
  })

  it('指令/写入路径中的 {{input}}/{{item}} 在循环内解析', async () => {
    const graph: WorkflowGraph = {
      entryNodeId: 'l-1',
      nodes: [
        loop('l-1', ['0001-开端', '0002-发展']),
        prompt('p-1', { instruction: '写 {{item}}（{{input}}）', outputMode: 'write', writes: ['正文/{{item}}.txt'] }),
      ],
      edges: [
        { id: 'e-1', from: 'l-1', to: 'p-1', when: 'always' },
        { id: 'e-2', from: 'p-1', to: 'l-1', when: 'always' },
      ],
    }
    const { run } = await startEngine(graph, { input: '要求' })
    expect(run.status).toBe('completed')
    const calls = mocks.executeNodeAttempt.mock.calls.map(call => call[0] as any)
    expect(calls.map(c => `${c.node.id}:${c.loopItem}:${c.node.instruction}:${c.node.writes.join(',')}`)).toEqual([
      'p-1:0001-开端:写 0001-开端（{{input}}）:正文/0001-开端.txt',
      'p-1:0002-发展:写 0002-发展（{{input}}）:正文/0002-发展.txt',
    ])
    expect(calls.map(c => c.runInput)).toEqual(['要求', '要求'])
  })

  it('运行参数在指令与写入路径中解析并传给节点会话；写入路径残留未知占位符确定性失败', async () => {
    const graph: WorkflowGraph = {
      entryNodeId: 'p-1',
      nodes: [prompt('p-1', {
        instruction: '选题 {{topic}}，风格 {{style}}（{{input}}）',
        outputMode: 'write',
        writes: ['正文/{{topic}}.txt'],
      })],
      edges: [],
    }
    const run = createFreshRun({
      runId: 'run-params', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '参数流', graph,
      params: { topic: '雨夜剑客', style: '克制' },
    })
    const { run: stored } = await startEngine(graph, { run })
    expect(stored.status).toBe('completed')
    expect(stored.params).toEqual({ topic: '雨夜剑客', style: '克制' })
    const call = mocks.executeNodeAttempt.mock.calls[0]![0] as any
    expect(call.node.instruction).toBe('选题 雨夜剑客，风格 克制（{{input}}）')
    expect(call.node.writes).toEqual(['正文/雨夜剑客.txt'])
    expect(call.params).toEqual({ topic: '雨夜剑客', style: '克制' })

    const badGraph: WorkflowGraph = {
      entryNodeId: 'p-1',
      nodes: [prompt('p-1', { instruction: '写 {{unknown}}', outputMode: 'write', writes: ['正文/{{unknown}}.txt'] })],
      edges: [],
    }
    const bad = await startEngine(badGraph, {
      run: createFreshRun({ runId: 'run-bad-param', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '坏参数流', graph: badGraph }),
    })
    expect(bad.run.status).toBe('failed')
    expect(bad.run.terminalReason).toContain('未解析占位符')

    const emptyParamGraph: WorkflowGraph = {
      entryNodeId: 'p-1',
      nodes: [prompt('p-1', { instruction: '写', outputMode: 'write', writes: ['正文/{{topic}}.txt'] })],
      edges: [],
    }
    const emptyParam = await startEngine(emptyParamGraph, {
      run: createFreshRun({
        runId: 'run-empty-param', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '空参数流',
        graph: emptyParamGraph, params: { topic: '' },
      }),
    })
    expect(emptyParam.run.status).toBe('failed')
    expect(emptyParam.run.terminalReason).toContain('写入路径参数「topic」为空')
  })

  it('窗口发送异常被吞掉，不影响运行完成', async () => {
    throwOnSend = true
    const graph: WorkflowGraph = { entryNodeId: 'p-1', nodes: [prompt('p-1')], edges: [] }
    const { run } = await startEngine(graph)
    expect(run.status).toBe('completed')
  })
})

describe('WorkflowEngine · 判断与无限循环', () => {
  it('判断未通过经 fail 边回退：重复访问次数不受旧上限限制，直到通过', async () => {
    const graph: WorkflowGraph = {
      entryNodeId: 'p-1',
      nodes: [prompt('p-1'), decision('d-1')],
      edges: [
        { id: 'e-1', from: 'p-1', to: 'd-1', when: 'always' },
        { id: 'e-2', from: 'd-1', to: 'p-1', when: 'fail' },
      ],
    }
    setHandler((input) => {
      if (input.node.kind === 'prompt') return promptOutcome(input.node, input.visit, input.attempt)
      return decisionOutcome(input.node, input.visit, input.attempt, input.visit < 10 ? verdictFail : verdictPass)
    })
    const { run } = await startEngine(graph)
    expect(run.status).toBe('completed')
    expect(run.nodeStates['p-1']!.visits).toHaveLength(10)
    expect(run.nodeStates['d-1']!.visits).toHaveLength(10)
    expect(run.stats).toEqual({ nodeRuns: 20, attempts: 20 })
    const calls = mocks.executeNodeAttempt.mock.calls.map(call => call[0] as any)
    expect(calls[2].incoming).toMatchObject({ when: 'fail', verdict: verdictFail })
    expect(calls[2].incoming.targetLastHandoff.visit).toBe(1)
    expect(calls[3].previousVerdicts).toEqual([verdictFail])
    const lastDecision = calls.at(-1)
    expect(lastDecision.previousVerdicts).toHaveLength(5)
    expect(lastDecision.previousVerdicts.every((v: WorkflowDecisionVerdict) => !v.pass)).toBe(true)
    expect(await readAttemptDetail(cwd, run.runId, 'p-1', 2, 1)).toMatchObject({ visit: 2 })
    expect(await readAttemptDetail(cwd, run.runId, 'd-1', 1, 1)).toMatchObject({ verdict: verdictFail })
  })

  it('判断未通过且无 fail 边：运行终止 failed；判断无结论也是 failed；非判断节点走 processTransition 也失败', async () => {
    const graph: WorkflowGraph = {
      entryNodeId: 'p-1',
      nodes: [prompt('p-1'), decision('d-1')],
      edges: [{ id: 'e-1', from: 'p-1', to: 'd-1', when: 'always' }],
    }
    setHandler((input) => input.node.kind === 'decision'
      ? decisionOutcome(input.node, input.visit, input.attempt, verdictFail)
      : promptOutcome(input.node, input.visit, input.attempt))
    const { run } = await startEngine(graph)
    expect(run.status).toBe('failed')
    expect(run.terminalReason).toContain('判断节点「判断 d-1」未通过')
    expect(run.transitions.at(-1)).toMatchObject({ from: 'd-1', when: 'fail' })
    expect(sent.find(item => item.channel === C().ipcChannels.WORKFLOW_COMPLETE)!.payload).toMatchObject({ status: 'failed' })

    mocks.executeNodeAttempt.mockClear()
    setHandler((input) => {
      if (input.node.kind === 'decision') {
        const outcome = decisionOutcome(input.node, input.visit, input.attempt, verdictPass)
        delete outcome.verdict
        delete outcome.handoff
        return outcome
      }
      return promptOutcome(input.node, input.visit, input.attempt)
    })
    const missing = await startEngine(graph, { run: createFreshRun({ runId: 'run-no-verdict-edge', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试', graph }) })
    expect(missing.run.status).toBe('failed')
    expect(missing.run.terminalReason).toContain('缺少判断结论')

    // processTransition 对非执行/判断节点直接失败
    const runDirect = createFreshRun({ runId: 'run-direct', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试', graph: { entryNodeId: 'l-1', nodes: [loop('l-1', ['a'])], edges: [] } })
    const engine = new WorkflowEngine({ windowManager, cwd, novelId: 'nv-1', agentDir: join(cwd, '.inkmind'), run: runDirect, graph: { entryNodeId: 'l-1', nodes: [loop('l-1', ['a'])], edges: [] }, fresh: true, projectKind: 'novel' })
    try {
      await (engine as unknown as { processTransition: (n: unknown, v: unknown) => Promise<void> }).processTransition(
        loop('l-1', ['a']),
        { visit: 1, status: 'completed', startedAt: 't', attempts: [] },
      )
      expect(runDirect.status).toBe('failed')
      expect(runDirect.terminalReason).toContain('不是可流转的执行/判断节点')
    } finally {
      const active = activeWorkflowEntry('nv-1', 'run-direct')
      if (active) unregisterWorkflowRun(active)
    }
  })

  it('判断缺省代理按作品领域取通用代理（screenplay 使用 screenplay-general）', async () => {
    const graph: WorkflowGraph = { entryNodeId: 'd-1', nodes: [decision('d-1')], edges: [] }
    const { run } = await startEngine(graph, { projectKind: 'screenplay' })
    expect(run.status).toBe('completed')
    const call = mocks.executeNodeAttempt.mock.calls[0]![0] as any
    expect(call.node.agentId).toBe(C().agents.screenplayGeneralId)
  })

  it('判断节点无 pass 边且无 fail 边时无结论/失败分支均已覆盖', async () => {
    // pass 且无 pass 边 → 成功终点（判断节点默认 instruction 不含 item）
    const graph: WorkflowGraph = { entryNodeId: 'd-1', nodes: [decision('d-1')], edges: [] }
    const { run } = await startEngine(graph)
    expect(run.status).toBe('completed')
    expect(run.transitions.at(-1)).toMatchObject({ from: 'd-1', when: 'pass' })
    expect(run.transitions.at(-1)!.to).toBeUndefined()
  })
})

describe('WorkflowEngine · 循环节点', () => {
  it('循环项逐项执行；循环体内判断失败重试当前项、通过回循环节点推进下一项，完成后沿 pass 出口结束', async () => {
    const graph: WorkflowGraph = {
      entryNodeId: 'l-1',
      nodes: [
        loop('l-1', ['0001-开端', '0002-发展']),
        prompt('p-1', { instruction: '写 {{item}}', outputMode: 'write', writes: ['正文/{{item}}.txt'] }),
        decision('d-1', { instruction: '判断 {{item}}' }),
        prompt('p-end', { title: '收尾' }),
      ],
      edges: [
        { id: 'e-body', from: 'l-1', to: 'p-1', when: 'always' },
        { id: 'e-d', from: 'p-1', to: 'd-1', when: 'always' },
        { id: 'e-fail', from: 'd-1', to: 'p-1', when: 'fail' },
        { id: 'e-next', from: 'd-1', to: 'l-1', when: 'pass' },
        { id: 'e-exit', from: 'l-1', to: 'p-end', when: 'pass' },
      ],
    }
    const decisionCalls = new Map<string, number>()
    setHandler((input) => {
      if (input.node.kind === 'decision') {
        const key = String(input.loopItem)
        const count = (decisionCalls.get(key) ?? 0) + 1
        decisionCalls.set(key, count)
        return decisionOutcome(input.node, input.visit, input.attempt, count === 1 ? verdictFail : verdictPass, input.loopItem)
      }
      return promptOutcome(input.node, input.visit, input.attempt, input.loopItem)
    })
    const { run } = await startEngine(graph)
    expect(run.status).toBe('completed')
    const calls = mocks.executeNodeAttempt.mock.calls.map(call => call[0] as any)
    expect(calls.map(c => `${c.node.id}:${c.loopItem ?? ''}:v${c.visit}`)).toEqual([
      'p-1:0001-开端:v1', 'd-1:0001-开端:v1',
      'p-1:0001-开端:v2', 'd-1:0001-开端:v2',
      'p-1:0002-发展:v3', 'd-1:0002-发展:v3',
      'p-1:0002-发展:v4', 'd-1:0002-发展:v4',
      'p-end::v1',
    ])
    expect(calls[2].incoming.targetLastHandoff.loopItem).toBe('0001-开端')
    expect(calls[4].incoming.targetLastHandoff).toBeUndefined()
    expect(calls[4].node.instruction).toBe('写 0002-发展')
    expect(calls[4].node.writes).toEqual(['正文/0002-发展.txt'])
    expect(calls[3].previousVerdicts).toEqual([verdictFail])
    expect(calls[5].previousVerdicts).toEqual([])
    const endCall = calls.at(-1)
    expect(endCall.loopItem).toBeUndefined()
    expect(endCall.incoming).toMatchObject({ when: 'pass', sourceKind: 'loop', sourceId: 'l-1' })
    expect(sent.filter(item => item.channel === C().ipcChannels.WORKFLOW_NODE_PROGRESS).map(item => item.payload.loop))
      .toEqual([{ current: 1, total: 2, item: '0001-开端' }, { current: 2, total: 2, item: '0002-发展' }])
    expect(run.nodeStates['l-1']!.status).toBe('completed')
    expect(run.transitions.map(t => `${t.from}>${t.to ?? 'END'}:${t.when}`)).toContain('l-1>p-end:pass')
  })

  it('循环节点无完成出口：迭代完成后直接 completed', async () => {
    const graph: WorkflowGraph = {
      entryNodeId: 'l-1',
      nodes: [loop('l-1', ['a']), prompt('p-1', { instruction: '处理 {{item}}' })],
      edges: [
        { id: 'e-1', from: 'l-1', to: 'p-1', when: 'always' },
        { id: 'e-2', from: 'p-1', to: 'l-1', when: 'always' },
      ],
    }
    const { run } = await startEngine(graph)
    expect(run.status).toBe('completed')
    expect(run.transitions.at(-1)).toMatchObject({ from: 'l-1', when: 'pass' })
    expect(mocks.executeNodeAttempt).toHaveBeenCalledTimes(1)
  })

  it('循环节点缺少循环体连线：节点/运行 failed', async () => {
    const graph: WorkflowGraph = { entryNodeId: 'l-1', nodes: [loop('l-1', ['a'])], edges: [] }
    const { run } = await startEngine(graph)
    expect(run.status).toBe('failed')
    expect(run.terminalReason).toContain('缺少循环体连线')
    expect(run.nodeStates['l-1']!.status).toBe('failed')
  })

  it('循环体进入另一个循环：确定性失败，不无限压栈重跑', async () => {
    const graph: WorkflowGraph = {
      entryNodeId: 'l-1',
      nodes: [loop('l-1', ['a']), loop('l-2', ['b']), prompt('p-1')],
      edges: [
        { id: 'e-1', from: 'l-1', to: 'p-1', when: 'always' },
        { id: 'e-2', from: 'p-1', to: 'l-2', when: 'always' },
        { id: 'e-3', from: 'l-2', to: 'p-1', when: 'always' },
      ],
    }
    const { run } = await startEngine(graph)
    expect(run.status).toBe('failed')
    expect(run.terminalReason).toContain('嵌套')
    expect(run.loopStack).toHaveLength(1)
    expect(mocks.executeNodeAttempt).toHaveBeenCalledTimes(1)
  })

  it('在循环外使用 {{item}} 或替换后路径非法：确定性失败且不执行模型', async () => {
    const outside = await startEngine({
      entryNodeId: 'p-1',
      nodes: [prompt('p-1', { instruction: '写 {{item}}' })],
      edges: [],
    })
    expect(outside.run.status).toBe('failed')
    expect(outside.run.terminalReason).toContain('不在循环中')
    expect(mocks.executeNodeAttempt).not.toHaveBeenCalled()

    const badWriteGraph: WorkflowGraph = {
      entryNodeId: 'l-1',
      nodes: [loop('l-1', ['../逃逸']), prompt('p-1', { outputMode: 'write', writes: ['正文/{{item}}.txt'] })],
      edges: [
        { id: 'e-1', from: 'l-1', to: 'p-1', when: 'always' },
        { id: 'e-2', from: 'p-1', to: 'l-1', when: 'always' },
      ],
    }
    const badWrite = await startEngine(badWriteGraph, {
      run: createFreshRun({ runId: 'run-bad-write', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试', graph: badWriteGraph }),
    })
    expect(badWrite.run.status).toBe('failed')
    expect(badWrite.run.terminalReason).toContain('写入路径无效')
    expect(mocks.executeNodeAttempt).not.toHaveBeenCalled()
  })

  it('循环节点开始前已中止：直接 aborted 收口', async () => {
    const graph: WorkflowGraph = { entryNodeId: 'l-1', nodes: [loop('l-1', ['a'])], edges: [] }
    const run = createFreshRun({ runId: 'run-loop-abort', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试', graph })
    const engine = new WorkflowEngine({ windowManager, cwd, novelId: 'nv-1', agentDir: join(cwd, '.inkmind'), run, graph, fresh: true, projectKind: 'novel' })
    try {
      engine.abort()
      await (engine as unknown as { executeLoopNode: (n: unknown, s: unknown) => Promise<void> }).executeLoopNode(loop('l-1', ['a']), run.nodeStates['l-1']!)
      expect(run.status).toBe('aborted')
    } finally {
      const active = activeWorkflowEntry('nv-1', 'run-loop-abort')
      if (active) unregisterWorkflowRun(active)
    }
  })
})

describe('WorkflowEngine · 自动重试与基础设施错误', () => {
  it('普通失败按退避重试，成功后继续', async () => {
    setAppConstants({ ...original, workflow: { ...original.workflow, retryBackoffMs: [30, 40] } })
    const graph: WorkflowGraph = {
      entryNodeId: 'p-1',
      nodes: [prompt('p-1'), decision('d-1')],
      edges: [{ id: 'e-1', from: 'p-1', to: 'd-1', when: 'always' }],
    }
    setHandler(input => {
      if (input.node.kind === 'prompt') return promptOutcome(input.node, input.visit, input.attempt)
      if (input.attempt === 1) return failedOutcome('判断结论无效：不是合法 JSON')
      if (input.attempt === 2) return failedOutcome('判断结论无效：缺少 pass')
      return decisionOutcome(input.node, input.visit, input.attempt, verdictPass)
    })
    const started = Date.now()
    const { run } = await startEngine(graph)
    expect(Date.now() - started).toBeGreaterThanOrEqual(50)
    expect(run.status).toBe('completed')
    expect(run.nodeStates['d-1']!.visits[0]!.attempts.map(a => a.status)).toEqual(['failed', 'failed', 'completed'])
    expect(run.stats.attempts).toBe(4)
    const settled = sent.filter(item => item.channel === C().ipcChannels.WORKFLOW_NODE_SETTLED && item.payload.nodeId === 'd-1')
    expect(settled.map(item => item.payload.status)).toEqual(['failed', 'failed', 'completed'])
  })

  it('达到尝试上限：节点失败并终止运行，尝试记录如实落盘', async () => {
    const graph: WorkflowGraph = {
      entryNodeId: 'p-1',
      nodes: [prompt('p-1'), decision('d-1')],
      edges: [{ id: 'e-1', from: 'p-1', to: 'd-1', when: 'always' }],
    }
    setHandler(input => input.node.kind === 'decision'
      ? failedOutcome('判断结论无效')
      : promptOutcome(input.node, input.visit, input.attempt))
    const { run, runId } = await startEngine(graph)
    expect(run.status).toBe('failed')
    expect(run.terminalReason).toContain(`已尝试 ${C().workflow.attemptLimit} 次`)
    const attempts = run.nodeStates['d-1']!.visits[0]!.attempts
    expect(attempts).toHaveLength(C().workflow.attemptLimit)
    expect(attempts.every(a => a.status === 'failed' && a.error === '判断结论无效')).toBe(true)
    for (let attempt = 1; attempt <= C().workflow.attemptLimit; attempt += 1) {
      expect(await readAttemptDetail(cwd, runId, 'd-1', 1, attempt)).toMatchObject({ attempt, status: 'failed' })
    }
  })

  it('鉴权/配置错误立即终止不重试；provider 错误重试后成功', async () => {
    const graph: WorkflowGraph = { entryNodeId: 'p-1', nodes: [prompt('p-1')], edges: [] }
    setHandler(() => failedOutcome('模型调用失败：401 invalid api key', 'auth'))
    const auth = await startEngine(graph)
    expect(auth.run.status).toBe('failed')
    expect(auth.run.terminalReason).toContain('鉴权失败')
    expect(mocks.executeNodeAttempt).toHaveBeenCalledTimes(1)

    mocks.executeNodeAttempt.mockClear()
    setHandler(input => input.attempt === 1
      ? failedOutcome('模型调用失败：429 rate limit', 'provider')
      : promptOutcome(input.node, input.visit, input.attempt))
    const retried = await startEngine(graph, { run: createFreshRun({ runId: 'run-retry', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试', graph }) })
    expect(retried.run.status).toBe('completed')
    expect(retried.run.nodeStates['p-1']!.visits[0]!.attempts.map(a => a.status)).toEqual(['failed', 'completed'])

    mocks.executeNodeAttempt.mockClear()
    setHandler(() => failedOutcome('代理未绑定模型', 'config'))
    const config = await startEngine(graph, { run: createFreshRun({ runId: 'run-config', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试', graph }) })
    expect(config.run.status).toBe('failed')
    expect(config.run.terminalReason).toContain('配置错误')
    expect(mocks.executeNodeAttempt).toHaveBeenCalledTimes(1)
  })

  it('executeNodeAttempt 抛出异常：按尝试失败处理并保留空会话详情', async () => {
    mocks.executeNodeAttempt.mockRejectedValue(new Error('上下文异常'))
    const graph: WorkflowGraph = { entryNodeId: 'p-1', nodes: [prompt('p-1')], edges: [] }
    const { run, runId } = await startEngine(graph)
    expect(run.status).toBe('failed')
    expect(run.nodeStates['p-1']!.visits[0]!.attempts.every(a => a.error === '上下文异常')).toBe(true)
    expect(await readAttemptDetail(cwd, runId, 'p-1', 1, 1)).toMatchObject({ error: '上下文异常', sessionKey: '', prompt: '' })
  })

  it('节点进度经 onProgress 转发；运行结束后迟到进度被忽略', async () => {
    let lateProgress: ((payload: { textDelta: string }) => void) | undefined
    setHandler(input => {
      input.onProgress({ textDelta: '实时进度' })
      lateProgress = input.onProgress
      return promptOutcome(input.node, input.visit, input.attempt)
    })
    const graph: WorkflowGraph = { entryNodeId: 'p-1', nodes: [prompt('p-1')], edges: [] }
    const { runId } = await startEngine(graph)
    const progress = sent.filter(item => item.channel === C().ipcChannels.WORKFLOW_NODE_PROGRESS)
    expect(progress).toHaveLength(1)
    expect(progress[0]!.payload).toMatchObject({ runId, nodeId: 'p-1', visit: 1, attempt: 1, textDelta: '实时进度' })
    lateProgress!({ textDelta: '迟到进度' })
    expect(sent.filter(item => item.channel === C().ipcChannels.WORKFLOW_NODE_PROGRESS)).toHaveLength(1)
  })

  it('运行中 outcome 为 aborted 且 signal 未中止：进入 aborted 终态', async () => {
    setHandler(() => {
      // 模拟执行器返回 aborted（内部原因）但控制器未中止
      return abortedOutcome()
    })
    const graph: WorkflowGraph = { entryNodeId: 'p-1', nodes: [prompt('p-1')], edges: [] }
    const { run } = await startEngine(graph)
    expect(run.status).toBe('aborted')
    expect(run.nodeStates['p-1']!.status).toBe('aborted')
  })

  it('尝试完成但持久化失败（blocked 文件/目录）不影响主流程并留痕', async () => {
    const graph: WorkflowGraph = { entryNodeId: 'p-1', nodes: [prompt('p-1')], edges: [] }
    // 正常运行目录下，尝试详情路径被同名文件阻塞
    const run = createFreshRun({ runId: 'run-detail-fail', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试', graph })
    const runPath = runDir(cwd, run.runId)
    await mkdir(join(runPath, 'nodes'), { recursive: true })
    await writeFile(join(runPath, 'nodes', 'p-1'), 'blocked', 'utf-8')
    const entry = WorkflowEngine.start({
      windowManager, cwd, novelId: 'nv-1', agentDir: join(cwd, '.inkmind'), run, graph, fresh: true, projectKind: 'novel',
    })
    await entry.settled
    expect(mocks.writeLog).toHaveBeenCalledWith('warn', 'workflow', expect.stringContaining('attempt_detail_persist_failed'))
    const stored = await readRun(cwd, 'nv-1', run.runId)
    expect(stored!.status).toBe('completed')
  })
})

describe('WorkflowEngine · 中止、租约与检查点续跑', () => {
  it('活动运行回调与跨进程租约；中止在途尝试后终态 aborted', async () => {
    let resolveAttempt!: (outcome: NodeAttemptOutcome) => void
    setHandler(input => new Promise<NodeAttemptOutcome>((resolve) => {
      resolveAttempt = resolve
      input.signal.addEventListener('abort', () => resolve(abortedOutcome()), { once: true })
    }))
    const graph: WorkflowGraph = { entryNodeId: 'p-1', nodes: [prompt('p-1')], edges: [] }
    const run = createFreshRun({ runId: 'run-abort', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试', graph })
    const entry = WorkflowEngine.start({
      windowManager, cwd, novelId: 'nv-1', agentDir: join(cwd, '.inkmind'), run, graph, fresh: true, projectKind: 'novel',
    })
    expect(entry.isFinished()).toBe(false)
    expect(entry.run()).toBe(run)
    await vi.waitFor(() => expect(mocks.executeNodeAttempt).toHaveBeenCalled())
    const leaseDir = join(cwd, '.inkmind', C().paths.backgroundTasksDir)
    const during = await readdir(leaseDir).catch(() => [] as string[])
    expect(during).toHaveLength(1)
    expect(JSON.parse(await readFile(join(leaseDir, during[0]!), 'utf-8'))).toMatchObject({ pid: process.pid })
    entry.abort()
    await entry.settled
    expect(entry.isFinished()).toBe(true)
    expect(entry.run().status).toBe('aborted')
    expect(await readdir(leaseDir)).toEqual([])
    const stored = (await readRun(cwd, 'nv-1', 'run-abort'))!
    expect(stored.status).toBe('aborted')
    expect(stored.terminalReason).toBe('工作流已中止')
    expect(stored.nodeStates['p-1']!.status).toBe('aborted')
    expect(stored.nodeStates['p-1']!.visits[0]).toMatchObject({ status: 'aborted' })
    expect(stored.nodeStates['p-1']!.visits[0]!.attempts[0]!.status).toBe('aborted')
    expect(resolveAttempt).toBeDefined()
  })

  it('重试退避等待期间中止：立即终止为 aborted，不发起下一次尝试', async () => {
    setAppConstants({ ...original, workflow: { ...original.workflow, retryBackoffMs: [5000, 5000] } })
    setHandler(() => failedOutcome('普通失败'))
    const graph: WorkflowGraph = { entryNodeId: 'p-1', nodes: [prompt('p-1')], edges: [] }
    const run = createFreshRun({ runId: 'run-abort-backoff', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试', graph })
    // 以 delayAbortable 真实进入为同步点：固定 sleep 会随 worker 负载在「尝试收尾落盘 / 退避等待」之间漂移
    const delaySpy = vi.spyOn(
      WorkflowEngine.prototype as unknown as { delayAbortable: (ms: number) => Promise<boolean> },
      'delayAbortable',
    )
    try {
      const entry = WorkflowEngine.start({
        windowManager, cwd, novelId: 'nv-1', agentDir: join(cwd, '.inkmind'), run, graph, fresh: true, projectKind: 'novel',
      })
      await vi.waitFor(() => expect(delaySpy).toHaveBeenCalled(), { timeout: 10_000 })
      const started = Date.now()
      entry.abort()
      await entry.settled
      expect(Date.now() - started).toBeLessThan(2000)
      const stored = (await readRun(cwd, 'nv-1', 'run-abort-backoff'))!
      expect(stored.status).toBe('aborted')
      expect(stored.nodeStates['p-1']!.visits[0]!.attempts).toHaveLength(1)
    } finally {
      delaySpy.mockRestore()
    }
  })

  it('发起前已中止：不执行任何节点', async () => {
    const graph: WorkflowGraph = { entryNodeId: 'p-1', nodes: [prompt('p-1')], edges: [] }
    const run = createFreshRun({ runId: 'run-pre-abort', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试', graph })
    const entry = WorkflowEngine.start({
      windowManager, cwd, novelId: 'nv-1', agentDir: join(cwd, '.inkmind'), run, graph, fresh: true, projectKind: 'novel',
    })
    entry.abort()
    await entry.settled
    expect((await readRun(cwd, 'nv-1', 'run-pre-abort'))!.status).toBe('aborted')
    expect(mocks.executeNodeAttempt).not.toHaveBeenCalled()
  })

  it('崩溃续跑：在途尝试作废并以新尝试继续；不消耗尝试预算', async () => {
    const graph: WorkflowGraph = { entryNodeId: 'p-1', nodes: [prompt('p-1')], edges: [] }
    const now = new Date().toISOString()
    const run = createFreshRun({ runId: 'run-crash', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试', graph })
    run.status = 'running'; run.currentNodeId = 'p-1'
    run.nodeStates['p-1'] = {
      nodeId: 'p-1', kind: 'prompt', title: '执行 p-1', status: 'running',
      visits: [{ visit: 1, status: 'running', startedAt: now, attempts: [
        { attempt: 1, status: 'running', startedAt: now },
        { attempt: 2, status: 'failed', startedAt: now, error: '普通失败' },
        { attempt: 3, status: 'failed', startedAt: now, error: '普通失败' },
      ] }],
    }
    run.stats = { nodeRuns: 1, attempts: 3 }
    const { run: resumed } = await startEngine(graph, { run, fresh: false })
    expect(resumed.status).toBe('completed')
    expect(resumed.nodeStates['p-1']!.visits[0]!.attempts.map(a => a.status)).toEqual(['failed', 'failed', 'failed', 'completed'])
    expect(resumed.nodeStates['p-1']!.visits[0]!.attempts[0]!.error).toContain('进程中断')
    expect((mocks.executeNodeAttempt.mock.calls[0]![0] as { attempt: number }).attempt).toBe(4)
  })

  it('崩溃续跑：已有真实失败达上限直接失败；已完成未转移只补转移；不存在节点失败', async () => {
    const graph: WorkflowGraph = { entryNodeId: 'p-1', nodes: [prompt('p-1')], edges: [] }
    const now = new Date().toISOString()
    const exhausted = createFreshRun({ runId: 'run-exhausted', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试', graph })
    exhausted.status = 'running'; exhausted.currentNodeId = 'p-1'
    exhausted.nodeStates['p-1'] = {
      nodeId: 'p-1', kind: 'prompt', title: '执行 p-1', status: 'running',
      visits: [{ visit: 1, status: 'running', startedAt: now, attempts: [1, 2, 3].map(attempt => ({ attempt, status: 'failed' as const, startedAt: now, error: `失败${attempt}` })) }],
    }
    const failed = await startEngine(graph, { run: exhausted, fresh: false })
    expect(failed.run.status).toBe('failed')
    expect(failed.run.terminalReason).toContain('已尝试 3 次')
    expect(mocks.executeNodeAttempt).not.toHaveBeenCalled()

    const completedRun = createFreshRun({ runId: 'run-transition', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试', graph })
    completedRun.status = 'running'; completedRun.currentNodeId = 'p-1'
    completedRun.nodeStates['p-1'] = {
      nodeId: 'p-1', kind: 'prompt', title: '执行 p-1', status: 'completed',
      visits: [{ visit: 1, status: 'completed', startedAt: now, finishedAt: now, attempts: [{ attempt: 1, status: 'completed', startedAt: now }], handoff: manualHandoff('p-1', 'prompt', '执行 p-1') }],
    }
    const transitioned = await startEngine(graph, { run: completedRun, fresh: false })
    expect(transitioned.run.status).toBe('completed')
    expect(mocks.executeNodeAttempt).not.toHaveBeenCalled()
    expect(transitioned.run.transitions.at(-1)).toMatchObject({ from: 'p-1', when: 'always' })

    const ghost = createFreshRun({ runId: 'run-ghost', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试', graph })
    ghost.status = 'running'; ghost.currentNodeId = 'ghost'
    const missing = await startEngine(graph, { run: ghost, fresh: false })
    expect(missing.run.status).toBe('failed')
    expect(missing.run.terminalReason).toBe('当前节点不存在')

    const failedVisit = createFreshRun({ runId: 'run-failed-visit', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试', graph })
    failedVisit.status = 'running'; failedVisit.currentNodeId = 'p-1'
    failedVisit.nodeStates['p-1'] = {
      nodeId: 'p-1', kind: 'prompt', title: '执行 p-1', status: 'failed',
      visits: [{ visit: 1, status: 'failed', startedAt: now, finishedAt: now, attempts: [], error: '上次已失败' }],
    }
    const failedResume = await startEngine(graph, { run: failedVisit, fresh: false })
    expect(failedResume.run.status).toBe('failed')
    expect(failedResume.run.terminalReason).toBe('上次已失败')

    const abortedVisit = createFreshRun({ runId: 'run-aborted-visit', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试', graph })
    abortedVisit.status = 'running'; abortedVisit.currentNodeId = 'p-1'
    abortedVisit.nodeStates['p-1'] = {
      nodeId: 'p-1', kind: 'prompt', title: '执行 p-1', status: 'aborted',
      visits: [{ visit: 1, status: 'aborted', startedAt: now, finishedAt: now, attempts: [], error: '上次已中止' }],
    }
    const abortedResume = await startEngine(graph, { run: abortedVisit, fresh: false })
    expect(abortedResume.run.status).toBe('aborted')
  })

  it('崩溃续跑：循环栈保留，已完成的循环帧继续下一项', async () => {
    const graph: WorkflowGraph = {
      entryNodeId: 'l-1',
      nodes: [loop('l-1', ['a', 'b']), prompt('p-1', { instruction: '处理 {{item}}' })],
      edges: [
        { id: 'e-1', from: 'l-1', to: 'p-1', when: 'always' },
        { id: 'e-2', from: 'p-1', to: 'l-1', when: 'always' },
      ],
    }
    const now = new Date().toISOString()
    const run = createFreshRun({ runId: 'run-loop-resume', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试', graph })
    run.status = 'running'; run.currentNodeId = 'p-1'
    run.loopStack = [{ nodeId: 'l-1', index: 0, visit: 1 }]
    run.nodeStates['l-1'] = {
      nodeId: 'l-1', kind: 'loop', title: '循环 l-1', status: 'running',
      visits: [{ visit: 1, status: 'running', startedAt: now, attempts: [] }],
    }
    run.nodeStates['p-1'] = {
      nodeId: 'p-1', kind: 'prompt', title: '执行 p-1', status: 'completed',
      visits: [{ visit: 1, status: 'completed', startedAt: now, finishedAt: now, attempts: [{ attempt: 1, status: 'completed', startedAt: now }], handoff: manualHandoff('p-1', 'prompt', '执行 p-1', 1, 1, 'a') }],
    }
    run.transitions = [{ at: now, from: 'l-1', to: 'p-1', edgeId: 'e-1', when: 'always' }]
    const { run: resumed } = await startEngine(graph, { run, fresh: false })
    expect(resumed.status).toBe('completed')
    const calls = mocks.executeNodeAttempt.mock.calls.map(call => call[0] as any)
    expect(calls.map(c => c.loopItem)).toEqual(['b'])
    expect(resumed.loopStack).toEqual([])
  })

  it('终态日志写入异常触发 execute 兜底 failed 终态', async () => {
    mocks.writeLog.mockImplementationOnce(() => { throw new Error('日志写入失败') })
    const graph: WorkflowGraph = { entryNodeId: 'p-1', nodes: [prompt('p-1')], edges: [] }
    const { run } = await startEngine(graph)
    expect(run.status).toBe('failed')
    expect(run.terminalReason).toBe('日志写入失败')
  })

  it('退避等待直接中止：delayAbortable 通过 abort 监听立即返回 false', async () => {
    const graph: WorkflowGraph = { entryNodeId: 'p-1', nodes: [prompt('p-1')], edges: [] }
    const run = createFreshRun({ runId: 'run-delay', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试', graph })
    const engine = new WorkflowEngine({ windowManager, cwd, novelId: 'nv-1', agentDir: join(cwd, '.inkmind'), run, graph, fresh: true, projectKind: 'novel' })
    try {
      const pending = (engine as unknown as { delayAbortable: (ms: number) => Promise<boolean> }).delayAbortable(5000)
      engine.abort()
      await expect(pending).resolves.toBe(false)
      await expect((engine as unknown as { delayAbortable: (ms: number) => Promise<boolean> }).delayAbortable(5)).resolves.toBe(false)
    } finally {
      const active = activeWorkflowEntry('nv-1', 'run-delay')
      if (active) unregisterWorkflowRun(active)
    }
  })

  it('finalize 幂等：终态后再次调用不重复推送', async () => {
    const graph: WorkflowGraph = { entryNodeId: 'p-1', nodes: [prompt('p-1')], edges: [] }
    const run = createFreshRun({ runId: 'run-finished', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试', graph })
    const engine = new WorkflowEngine({ windowManager, cwd, novelId: 'nv-1', agentDir: join(cwd, '.inkmind'), run, graph, fresh: true, projectKind: 'novel' })
    try {
      const finalize = (engine as unknown as { finalize: (s: 'completed' | 'failed' | 'aborted', r?: string) => Promise<void> }).finalize.bind(engine)
      await finalize('completed')
      const count = sent.filter(item => item.channel === C().ipcChannels.WORKFLOW_COMPLETE).length
      await finalize('failed', '二次')
      expect(sent.filter(item => item.channel === C().ipcChannels.WORKFLOW_COMPLETE).length).toBe(count)
    } finally {
      const active = activeWorkflowEntry('nv-1', 'run-finished')
      if (active) unregisterWorkflowRun(active)
    }
  })

  it('runVisit 入口已中止：不发起尝试并收口 aborted', async () => {
    const graph: WorkflowGraph = { entryNodeId: 'p-1', nodes: [prompt('p-1')], edges: [] }
    const run = createFreshRun({ runId: 'run-visit-aborted', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试', graph })
    const engine = new WorkflowEngine({ windowManager, cwd, novelId: 'nv-1', agentDir: join(cwd, '.inkmind'), run, graph, fresh: true, projectKind: 'novel' })
    engine.abort()
    const node = graph.nodes[0]!
    const state = run.nodeStates['p-1']!
    const visit = { visit: 1, status: 'running' as const, startedAt: new Date().toISOString(), attempts: [] }
    state.visits.push(visit)
    state.status = 'running'
    try {
      const completed = await (engine as unknown as { runVisit: (n: unknown, s: unknown, v: unknown, l?: unknown) => Promise<boolean> }).runVisit(node, state, visit, undefined)
      expect(completed).toBe(false)
      expect(mocks.executeNodeAttempt).not.toHaveBeenCalled()
      const stored = await readRun(cwd, 'nv-1', 'run-visit-aborted')
      expect(stored!.status).toBe('aborted')
      expect(stored!.nodeStates['p-1']!.visits[0]).toMatchObject({ status: 'aborted', startedAt: visit.startedAt })
    } finally {
      const active = activeWorkflowEntry('nv-1', 'run-visit-aborted')
      if (active) unregisterWorkflowRun(active)
    }
  })
})

describe('WorkflowEngine · 续跑上下文与终态收口补充', () => {
  it('fresh 启动为缺失运行态的节点补齐初始状态', async () => {
    const graph: WorkflowGraph = { entryNodeId: 'p-1', nodes: [prompt('p-1')], edges: [] }
    const run = createFreshRun({ runId: 'run-fresh-missing-state', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试', graph })
    delete run.nodeStates['p-1']
    const { run: stored } = await startEngine(graph, { run, fresh: true })
    expect(stored.status).toBe('completed')
    expect(stored.nodeStates['p-1']).toMatchObject({ nodeId: 'p-1', kind: 'prompt', status: 'completed' })
  })

  it('写入路径使用 {{item}} 但不在循环中：确定性失败且不执行模型', async () => {
    const graph: WorkflowGraph = {
      entryNodeId: 'p-1',
      nodes: [prompt('p-1', { outputMode: 'write', writes: ['正文/{{item}}.txt'] })],
      edges: [],
    }
    const { run } = await startEngine(graph)
    expect(run.status).toBe('failed')
    expect(run.terminalReason).toContain('写入路径使用了 {{item}}，但当前不在循环中')
    expect(mocks.executeNodeAttempt).not.toHaveBeenCalled()
  })

  it('续跑时上游判断节点缺少结论：交接上下文省略 verdict 并继续完成', async () => {
    const graph: WorkflowGraph = {
      entryNodeId: 'd-1',
      nodes: [decision('d-1'), prompt('p-1')],
      edges: [{ id: 'e-1', from: 'd-1', to: 'p-1', when: 'pass' }],
    }
    const now = new Date().toISOString()
    const run = createFreshRun({ runId: 'run-missing-verdict', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试', graph })
    run.status = 'running'; run.currentNodeId = 'p-1'
    run.nodeStates['d-1'] = {
      nodeId: 'd-1', kind: 'decision', title: '判断 d-1', status: 'completed',
      visits: [{ visit: 1, status: 'completed', startedAt: now, finishedAt: now, attempts: [{ attempt: 1, status: 'completed', startedAt: now }] }],
    }
    run.nodeStates['p-1'].status = 'pending'
    run.transitions = [{ at: now, from: 'd-1', to: 'p-1', edgeId: 'e-1', when: 'pass' }]
    const { run: stored } = await startEngine(graph, { run, fresh: false })
    expect(stored.status).toBe('completed')
    const call = mocks.executeNodeAttempt.mock.calls[0]![0] as { incoming?: { verdict?: unknown } }
    expect(call.incoming?.verdict).toBeUndefined()
  })

  it('finalize 非完成终态把仍在运行的访问与尝试标记为该终态并保留既有错误', async () => {
    const graph: WorkflowGraph = { entryNodeId: 'p-1', nodes: [prompt('p-1')], edges: [] }
    const now = new Date().toISOString()
    const run = createFreshRun({ runId: 'run-finalize-running', workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试', graph })
    run.status = 'running'
    run.nodeStates['p-1'] = {
      nodeId: 'p-1', kind: 'prompt', title: '执行 p-1', status: 'running',
      visits: [{
        visit: 1, status: 'running', startedAt: now, attempts: [
          { attempt: 1, status: 'running', startedAt: now },
          { attempt: 2, status: 'running', startedAt: now, error: '已有错误' },
          { attempt: 3, status: 'failed', startedAt: now, finishedAt: now, error: '已失败' },
        ],
      }],
    }
    const engine = new WorkflowEngine({
      windowManager, cwd, novelId: 'nv-1', agentDir: join(cwd, '.inkmind'), run, graph, fresh: false, projectKind: 'novel',
    })
    try {
      const finalize = (engine as unknown as { finalize: (s: 'failed' | 'aborted', r?: string) => Promise<void> }).finalize.bind(engine)
      await finalize('aborted', '工作流已中止')
      const visit = run.nodeStates['p-1']!.visits[0]!
      expect(visit.status).toBe('aborted')
      expect(visit.error).toBe('工作流已中止')
      expect(visit.attempts[0]).toMatchObject({ status: 'aborted', error: '工作流已中止' })
      expect(visit.attempts[1]).toMatchObject({ status: 'aborted', error: '已有错误' })
      expect(visit.attempts[2]).toMatchObject({ status: 'failed', error: '已失败' })
    } finally {
      const active = activeWorkflowEntry('nv-1', 'run-finalize-running')
      if (active) unregisterWorkflowRun(active)
    }
  })
})

describe('WorkflowEngine · 持久化失败容错', () => {
  it('writeRun 持续失败：中途容错继续执行、尝试详情留痕；终态落盘失败以 failed 收口不虚报 completed', async () => {
    const graph: WorkflowGraph = { entryNodeId: 'p-1', nodes: [prompt('p-1')], edges: [] }
    const runId = 'run-persist-fail'
    await mkdir(join(cwd, '.inkmind', C().paths.workflowRunsDir), { recursive: true })
    await writeFile(runDir(cwd, runId), 'blocked', 'utf-8')
    const run = createFreshRun({ runId, workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试', graph })
    const entry = WorkflowEngine.start({
      windowManager, cwd, novelId: 'nv-1', agentDir: join(cwd, '.inkmind'), run, graph, fresh: true, projectKind: 'novel',
    })
    await entry.settled
    expect(entry.isFinished()).toBe(true)
    expect(mocks.writeLog).toHaveBeenCalledWith('error', 'workflow', expect.stringContaining('run_persist_failed'))
    expect(mocks.writeLog).toHaveBeenCalledWith('warn', 'workflow', expect.stringContaining('attempt_detail_persist_failed'))
    expect(sent.filter(item => item.channel === C().ipcChannels.WORKFLOW_COMPLETE).at(-1)!.payload).toMatchObject({
      runId,
      status: 'failed',
      terminalReason: '运行已完成但最终状态写入失败，重启后将从最近的持久化检查点恢复',
    })
    expect(entry.run().status).toBe('failed')
    expect(await readRun(cwd, 'nv-1', runId)).toBeNull()
    // 节点执行仍完成（未因中途检查点失败丢弃昂贵代理工作）
    expect(mocks.executeNodeAttempt).toHaveBeenCalledTimes(1)
  })

  it('writeAttemptDetail 成功但 writeHandoff 失败：记录警告并继续完成运行', async () => {
    const graph: WorkflowGraph = { entryNodeId: 'p-1', nodes: [prompt('p-1')], edges: [] }
    const runId = 'run-handoff-fail'
    const dir = runDir(cwd, runId)
    await mkdir(join(dir, 'handoffs'), { recursive: true })
    await writeFile(join(dir, 'handoffs', 'p-1'), 'blocked', 'utf-8')
    const run = createFreshRun({ runId, workflowId: 'wf-1', novelId: 'nv-1', workflowName: '测试', graph })
    const entry = WorkflowEngine.start({
      windowManager, cwd, novelId: 'nv-1', agentDir: join(cwd, '.inkmind'), run, graph, fresh: true, projectKind: 'novel',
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
