// 节点单次尝试执行器：独立会话事件归集、审查严格 JSON、基础设施错误分类、看门狗与中止收口
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../../helpers/cleanup.js'
import { C, setAppConstants } from '../../../src/shared/app-config.js'
import type { WorkflowNode, WorkflowPromptNode, WorkflowDecisionNode } from '../../../src/shared/types/workflow.js'
import type { DshSessionEvent } from '../../../src/main/agent/dsh-stream.js'

const mocks = vi.hoisted(() => ({
  openWorkflowNodeSession: vi.fn(),
  disposeWorkflowNodeSession: vi.fn(async () => undefined),
  writeLog: vi.fn(),
}))

vi.mock('../../../src/main/workflow/session-launcher.js', () => ({
  workflowSessionKey: (runId: string, nodeId: string, visit: number, attempt: number) =>
    `wf:${runId}:${nodeId}:v${visit}:a${attempt}:test-fixed-uuid`,
  openWorkflowNodeSession: mocks.openWorkflowNodeSession,
  disposeWorkflowNodeSession: mocks.disposeWorkflowNodeSession,
}))
vi.mock('../../../src/main/logger.js', () => ({ writeLog: mocks.writeLog }))

import {
  classifyInfraError,
  executeNodeAttempt,
  WorkflowInfraError,
  WorkflowStallError,
  type ExecuteNodeAttemptInput,
} from '../../../src/main/workflow/node-runner.js'

const original = structuredClone(C())
let cwd = ''

interface PromptResult { text: string; interrupted?: boolean }
interface FakeSession {
  subscribe: (listener: (event: DshSessionEvent) => void) => () => void
  emit: (event: DshSessionEvent) => void
  prompt: ReturnType<typeof vi.fn>
  lastTurnEndReason: () => string
  lastRunError: () => { message: string } | undefined
  abort: ReturnType<typeof vi.fn>
  dispose: ReturnType<typeof vi.fn>
}

function makeSession(options: {
  run?: (text: string, emit: (event: DshSessionEvent) => void, session: FakeSession) => Promise<PromptResult> | PromptResult
  lastError?: { message: string }
  onAbort?: (session: FakeSession) => void
  endReason?: () => string
} = {}): FakeSession {
  const listeners = new Set<(event: DshSessionEvent) => void>()
  let lastError = options.lastError
  const session: FakeSession = {
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    emit(event) {
      for (const listener of listeners) listener(event)
    },
    prompt: vi.fn(async (text: string) => {
      const result = await options.run?.(text, session.emit, session)
      return result ?? { text: '完成', interrupted: false }
    }),
    lastTurnEndReason: () => options.endReason?.() ?? 'completed',
    lastRunError: () => lastError,
    abort: vi.fn(() => options.onAbort?.(session)),
    dispose: vi.fn(async () => undefined),
  }
  return session
}

function installSession(session: FakeSession, taskId = 'workflow-task-1'): void {
  mocks.openWorkflowNodeSession.mockImplementation(async (input: { sessionKey: string }) => ({
    session,
    sessionKey: input.sessionKey,
    taskId,
    fileChanges: [],
  }))
}

const promptWriteNode: WorkflowPromptNode = {
  id: 'p-1',
  kind: 'prompt',
  title: '写第一节',
  position: { x: 0, y: 0 },
  instruction: '完成 {{input}}',
  agentId: 'novel-writer',
  outputMode: 'write',
  writes: ['正文/001.txt'],
}

const decisionNode: WorkflowDecisionNode = {
  id: 'd-1',
  kind: 'decision',
  title: '判断第一节',
  position: { x: 0, y: 0 },
  instruction: '必须完整',
  agentId: 'novel-general',
}

function makeInput(node: WorkflowNode, overrides: Partial<ExecuteNodeAttemptInput> = {}): ExecuteNodeAttemptInput {
  return {
    cwd,
    novelId: 'nv-1',
    agentDir: join(cwd, '.inkmind'),
    runId: 'run-1',
    node,
    visit: 1,
    attempt: 1,
    signal: new AbortController().signal,
    runInput: '雨夜相遇',
    onProgress: vi.fn(),
    ...overrides,
  }
}

beforeEach(async () => {
  vi.clearAllMocks()
  mocks.disposeWorkflowNodeSession.mockResolvedValue(undefined)
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-wf-runner-'))
  await mkdir(join(cwd, '.inkmind'), { recursive: true })
  await mkdir(join(cwd, '正文'), { recursive: true })
})

afterEach(async () => {
  setAppConstants(original)
  await rmWithRetry(cwd)
})

describe('classifyInfraError', () => {
  it('鉴权/网络/供应商分类与配置缺失/看门狗区分', () => {
    expect(classifyInfraError(new WorkflowInfraError('provider', 'x'))).toBe('provider')
    expect(classifyInfraError(new WorkflowStallError('stall'))).toBeUndefined()
    expect(classifyInfraError(new Error('401 Unauthorized'))).toBe('auth')
    expect(classifyInfraError(new Error('invalid api key'))).toBe('auth')
    expect(classifyInfraError(new Error('API Key 未配置'))).toBe('auth')
    expect(classifyInfraError(new Error('fetch failed ECONNREFUSED'))).toBe('network')
    expect(classifyInfraError(new Error('请求超时'))).toBe('network')
    expect(classifyInfraError(new Error('429 rate limit'))).toBe('provider')
    expect(classifyInfraError(new Error('502 Bad Gateway'))).toBe('provider')
    expect(classifyInfraError(new Error('供应商配置缺失'))).toBe('config')
    expect(classifyInfraError(new Error('代理 writer 未绑定模型'))).toBe('config')
    expect(classifyInfraError(new Error('任意本地错误'))).toBeUndefined()
    expect(classifyInfraError('字符串错误')).toBeUndefined()
  })
})

describe('executeNodeAttempt · 执行节点', () => {
  it('完整事件流：流式文本/推理/工具配对、进度回调、产物事实、会话键与销毁', async () => {
    const progress = vi.fn()
    const session = makeSession({
      run: async (_text, emit) => {
        emit({ type: 'reasoning_delta', delta: '先想' })
        emit({ type: 'text_delta', delta: '正文' })
        emit({ type: 'tool_start', tool: 'read', callId: 'c1', paramsSummary: 'path' })
        emit({ type: 'tool_end', tool: 'read', callId: 'c1', resultSummary: 'ok', success: true })
        await writeFile(join(cwd, '正文', '001.txt'), '写好的正文内容', 'utf-8')
        return { text: '最终摘要' }
      },
    })
    installSession(session, 'workflow-task-x')
    const input = makeInput(promptWriteNode, {
      onProgress: progress,
      incoming: {
        when: 'fail',
        sourceId: 'd-0',
        sourceTitle: '上游判断',
        sourceKind: 'decision',
        verdict: { pass: false, summary: '需修改', defects: [{ subject: 's', detail: 'd', suggestion: 'g' }], requiredFixes: ['修复'] },
        sourceHandoff: {
          nodeId: 'd-0', nodeKind: 'decision', title: '上游判断', visit: 1, attempt: 1, settledAt: 't',
          status: 'completed', outputSummary: '需修改', artifacts: [],
          verdict: { pass: false, summary: '需修改', defects: [{ subject: 's', detail: 'd', suggestion: 'g' }], requiredFixes: ['修复'] },
        },
      },
    })
    const outcome = await executeNodeAttempt(input)
    expect(outcome.status).toBe('completed')
    expect(outcome.error).toBeUndefined()
    expect(outcome.output).toBe('最终摘要')
    expect(outcome.sessionKey).toBe('wf:run-1:p-1:v1:a1:test-fixed-uuid')
    expect(outcome.prompt).toContain('完成 雨夜相遇')
    expect(outcome.prompt).toContain('判断节点「上游判断」判定为假（进入假分支/回退修复）')
    expect(outcome.prompt).toContain('需修改')
    expect(outcome.prompt).toContain('需修改')
    expect(outcome.handoff).toMatchObject({
      nodeId: 'p-1', nodeKind: 'prompt', title: '写第一节', visit: 1, attempt: 1, status: 'completed', outputSummary: '最终摘要',
    })
    expect(outcome.handoff!.artifacts).toEqual([
      expect.objectContaining({ path: '正文/001.txt', exists: true, bytes: 21, excerpt: '写好的正文内容' }),
    ])
    expect(outcome.conversation).toHaveLength(1)
    expect(outcome.conversation[0]).toMatchObject({
      role: 'assistant', content: '最终摘要', reasoning: { content: '先想', loading: false },
    })
    expect(outcome.conversation[0]!.toolEvents).toEqual([expect.objectContaining({
      id: 'c1', tool: 'read', phase: 'end', loading: false, resultSummary: 'ok', success: true,
    })])
    expect(progress).toHaveBeenCalledWith({ reasoningDelta: '先想' })
    expect(progress).toHaveBeenCalledWith({ textDelta: '正文' })
    expect(progress).toHaveBeenCalledWith({ toolEvent: { tool: 'read', phase: 'start', callId: 'c1', paramsSummary: 'path' } })
    expect(progress).toHaveBeenCalledWith({ toolEvent: { tool: 'read', phase: 'end', callId: 'c1', resultSummary: 'ok', success: true } })
    expect(mocks.openWorkflowNodeSession).toHaveBeenCalledWith(expect.objectContaining({
      cwd, novelId: 'nv-1', agentDir: join(cwd, '.inkmind'), runId: 'run-1', nodeId: 'p-1',
      nodeTitle: '写第一节', visit: 1, attempt: 1, profile: 'prompt-write', agentId: 'novel-writer',
      declaredWrites: ['正文/001.txt'], sessionKey: 'wf:run-1:p-1:v1:a1:test-fixed-uuid',
    }))
    expect(mocks.disposeWorkflowNodeSession).toHaveBeenCalledWith(session, { cwd, taskId: 'workflow-task-x' })
  })

  it('会话打开阶段通过 onProgress 包装转发的进度会送达外部回调', async () => {
    const progress = vi.fn()
    const readonlyNode: WorkflowPromptNode = { ...promptWriteNode, outputMode: 'readonly', writes: [] }
    mocks.openWorkflowNodeSession.mockImplementationOnce(async (input: any) => {
      input.onProgress({ fileChange: { filePath: '正文/001.txt', operation: 'create', source: 'ai' } })
      return {
        session: makeSession({ run: () => ({ text: '完成' }) }),
        sessionKey: input.sessionKey,
        taskId: 'workflow-task-progress',
        fileChanges: [],
      }
    })
    const outcome = await executeNodeAttempt(makeInput(readonlyNode, { onProgress: progress }))
    expect(outcome.status).toBe('completed')
    expect(progress).toHaveBeenCalledWith({
      fileChange: { filePath: '正文/001.txt', operation: 'create', source: 'ai' },
    })
  })

  it('并行同名工具按 callId 精确配对结束事件；缺少 callId 时回退最近未结束项', async () => {
    const session = makeSession({
      run: async (_text, emit) => {
        emit({ type: 'tool_start', tool: 'read', callId: 'a' })
        emit({ type: 'tool_start', tool: 'read', callId: 'b' })
        emit({ type: 'tool_end', tool: 'read', callId: 'a', resultSummary: 'first', success: true })
        emit({ type: 'tool_end', tool: 'read', callId: 'b', resultSummary: 'second', success: false })
        emit({ type: 'tool_start', tool: 'read', callId: 'no-end-id' })
        emit({ type: 'tool_end', tool: 'read', resultSummary: 'fallback', success: true })
        return { text: '并行完成' }
      },
    })
    installSession(session)
    const outcome = await executeNodeAttempt(makeInput({ ...promptWriteNode, outputMode: 'readonly', writes: [] }))
    expect(outcome.status).toBe('completed')
    const tools = outcome.conversation[0]!.toolEvents!
    expect(tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'a', tool: 'read', phase: 'end', loading: false, resultSummary: 'first', success: true }),
      expect.objectContaining({ id: 'b', tool: 'read', phase: 'end', loading: false, resultSummary: 'second', success: false }),
      expect.objectContaining({ id: 'no-end-id', tool: 'read', phase: 'end', loading: false, resultSummary: 'fallback', success: true }),
    ]))
  })

  it('max-tokens 无产出时同会话续写；只读截断不完整交付判失败；中断回合判失败', async () => {
    let continuationTurns = 0
    const continuationSession = makeSession({
      run: async (text) => {
        continuationTurns += 1
        return text === '续写指令'
          ? { text: '续写完成' }
          : { text: '' }
      },
      endReason: () => continuationTurns === 1 ? 'max-tokens' : 'completed',
    })
    // 不真实读取配置常量，直接用默认续写提示词文本匹配
    setAppConstants({ ...original, limits: { ...original.limits, outputContinuationPrompt: '续写指令' } })
    installSession(continuationSession)
    const readonlyNode: WorkflowPromptNode = { ...promptWriteNode, outputMode: 'readonly', writes: [] }
    const completed = await executeNodeAttempt(makeInput(readonlyNode))
    expect(completed.status).toBe('completed')
    expect(completed.handoff!.outputSummary).toBe('续写完成')
    expect(continuationSession.prompt).toHaveBeenCalledTimes(2)
    expect(continuationSession.prompt).toHaveBeenNthCalledWith(2, '续写指令')

    installSession(makeSession({
      run: () => ({ text: '半截结论' }),
      endReason: () => 'max-tokens',
    }))
    const truncated = await executeNodeAttempt(makeInput(readonlyNode))
    expect(truncated.status).toBe('failed')
    expect(truncated.error).toContain('被截断')
    expect(truncated.conversation[0]).toMatchObject({ truncated: true, failureReason: expect.stringContaining('被截断') })

    installSession(makeSession({
      run: () => ({ text: '被打断的部分', interrupted: true }),
    }))
    const interrupted = await executeNodeAttempt(makeInput(readonlyNode))
    expect(interrupted.status).toBe('failed')
    expect(interrupted.error).toContain('被中断')
  })

  it('写入节点必须完整交付全部声明产物：旧文件未更新或只写部分产物均判失败', async () => {
    await writeFile(join(cwd, '正文', '001.txt'), '旧文件内容', 'utf-8')
    installSession(makeSession({ run: () => ({ text: '本轮只回复了文字' }) }))
    const stale = await executeNodeAttempt(makeInput(promptWriteNode))
    expect(stale.status).toBe('failed')
    expect(stale.error).toContain('未完整产出声明产物')
    expect(stale.error).toContain('正文/001.txt')

    await mkdir(join(cwd, '正文'), { recursive: true })
    const twoWrites: WorkflowPromptNode = { ...promptWriteNode, writes: ['正文/001.txt', '正文/002.txt'] }
    installSession(makeSession({
      run: async () => {
        await writeFile(join(cwd, '正文', '002.txt'), '新文件', 'utf-8')
        return { text: '完成' }
      },
    }))
    const partial = await executeNodeAttempt(makeInput(twoWrites))
    expect(partial.status).toBe('failed')
    expect(partial.error).toContain('正文/001.txt')
    expect(partial.error).not.toContain('正文/002.txt')

    // 旧文件被同名契约记录为已提交（内容未变）也视为已交付
    await writeFile(join(cwd, '正文', '002.txt'), '已存在', 'utf-8')
    mocks.openWorkflowNodeSession.mockImplementationOnce(async (input: { sessionKey: string }) => ({
      session: makeSession({ run: () => ({ text: '覆盖同内容' }) }),
      sessionKey: input.sessionKey,
      taskId: 'workflow-task-same',
      fileChanges: [{ filePath: '正文/002.txt', operation: 'replace', source: 'ai' }],
    }))
    const same = await executeNodeAttempt(makeInput({ ...promptWriteNode, writes: ['正文/002.txt'] }))
    expect(same.status).toBe('completed')
  })

  it('目录级声明（集纲/）：节点在目录下产出运行期命名的文件即视为已交付', async () => {
    const dirNode: WorkflowPromptNode = { ...promptWriteNode, writes: ['集纲/'] }
    installSession(makeSession({
      run: async () => {
        await mkdir(join(cwd, '集纲'), { recursive: true })
        await writeFile(join(cwd, '集纲', '0001-开端.md'), '第一集', 'utf-8')
        return { text: '完成' }
      },
    }))
    const outcome = await executeNodeAttempt(makeInput(dirNode))
    expect(outcome.status).toBe('completed')
    expect(outcome.handoff!.artifacts).toEqual([expect.objectContaining({ path: '集纲/', exists: true })])
  })

  it('写入节点输出为空但声明产物已交付：存在产物时不判定空产出', async () => {
    await writeFile(join(cwd, '正文', '001.txt'), '已有正文', 'utf-8')
    mocks.openWorkflowNodeSession.mockImplementationOnce(async (input: any) => ({
      session: makeSession({ run: () => ({ text: '   ' }) }),
      sessionKey: input.sessionKey,
      taskId: 'workflow-task-empty-output',
      fileChanges: [{ filePath: '正文/001.txt', operation: 'replace', source: 'ai' }],
    }))
    const outcome = await executeNodeAttempt(makeInput(promptWriteNode))
    expect(outcome.status).toBe('completed')
    expect(outcome.output).toBe('')
    expect(outcome.handoff!.artifacts).toEqual([
      expect.objectContaining({ path: '正文/001.txt', exists: true }),
    ])
  })

  it('只读节点凭文本产出交接；空文本且无产物记为失败', async () => {
    const readonlyNode: WorkflowPromptNode = { ...promptWriteNode, outputMode: 'readonly', writes: [] }
    installSession(makeSession({ run: () => ({ text: '分析完成' }) }))
    const ok = await executeNodeAttempt(makeInput(readonlyNode))
    expect(ok.status).toBe('completed')
    expect(ok.handoff!.outputSummary).toBe('分析完成')
    expect(ok.handoff!.artifacts).toEqual([])
    expect(mocks.openWorkflowNodeSession).toHaveBeenLastCalledWith(expect.objectContaining({ profile: 'prompt-readonly', declaredWrites: [] }))

    installSession(makeSession({ run: () => ({ text: '   ' }) }))
    const failed = await executeNodeAttempt(makeInput(readonlyNode))
    expect(failed.status).toBe('failed')
    expect(failed.error).toContain('节点没有产出任何内容')
    expect(failed.infraKind).toBeUndefined()
    expect(failed.conversation[0]).toMatchObject({ role: 'assistant', failureReason: '节点没有产出任何内容' })
    expect(mocks.disposeWorkflowNodeSession).toHaveBeenCalledTimes(2)
  })

  it('模型错误（含已有部分文本）失败并按消息分类；未绑定模型按配置错误分类', async () => {
    installSession(makeSession({
      run: async (_t, emit) => { emit({ type: 'text_delta', delta: '部分' }); return { text: '部分' } },
      lastError: { message: '401 invalid api key' },
    }))
    const auth = await executeNodeAttempt(makeInput(promptWriteNode))
    expect(auth.status).toBe('failed')
    expect(auth.infraKind).toBe('auth')
    expect(auth.error).toContain('401 invalid api key')

    installSession(makeSession({
      run: () => ({ text: '' }),
      lastError: { message: '请求超时 ETIMEDOUT' },
    }))
    const network = await executeNodeAttempt(makeInput(promptWriteNode))
    expect(network).toMatchObject({ status: 'failed', infraKind: 'network' })

    installSession(makeSession({
      run: () => ({ text: '' }),
      lastError: { message: '代理 writer 未绑定模型' },
    }))
    const config = await executeNodeAttempt(makeInput(promptWriteNode))
    expect(config.status).toBe('failed')
    expect(config.infraKind).toBe('config')
    expect(config.error).toContain('未绑定模型')
  })

  it('prompt 抛错：网络错误分类失败且总会销毁会话', async () => {
    const session = makeSession({ run: () => { throw new Error('fetch failed ECONNRESET') } })
    installSession(session)
    const outcome = await executeNodeAttempt(makeInput(promptWriteNode))
    expect(outcome.status).toBe('failed')
    expect(outcome.infraKind).toBe('network')
    expect(outcome.error).toContain('ECONNRESET')
    expect(mocks.disposeWorkflowNodeSession).toHaveBeenCalledWith(session, expect.objectContaining({ cwd }))
    expect(mocks.writeLog).toHaveBeenCalledWith('warn', 'workflow', expect.stringContaining('node_attempt_failed'))
  })

  it('中止信号触发 session.abort，返回 aborted 且不再上报后续进度', async () => {
    const controller = new AbortController()
    const progress = vi.fn()
    let rejectPrompt!: (error: Error) => void
    const session = makeSession({
      run: () => new Promise<PromptResult>((_resolve, reject) => { rejectPrompt = reject }),
      onAbort: () => rejectPrompt(new Error('会话已中止')),
    })
    installSession(session)
    const pending = executeNodeAttempt(makeInput(promptWriteNode, { signal: controller.signal, onProgress: progress }))
    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalled())
    controller.abort()
    const outcome = await pending
    expect(outcome.status).toBe('aborted')
    expect(outcome.error).toContain('任务已中止')
    expect(session.abort).toHaveBeenCalledTimes(1)
    expect(progress).not.toHaveBeenCalled()
    expect(mocks.disposeWorkflowNodeSession).toHaveBeenCalledTimes(1)
  })

  it('看门狗：长时间无进展中止会话并记为无分类失败', async () => {
    setAppConstants({
      ...original,
      workflow: {
        ...original.workflow,
        promptStall: { idleMs: 20, checkIntervalMs: 5, reason: '节点停滞超过 {minutes} 分钟' },
      },
    })
    let rejectPrompt!: (error: Error) => void
    const session = makeSession({
      run: () => new Promise<PromptResult>((_resolve, reject) => { rejectPrompt = reject }),
      onAbort: () => rejectPrompt(new Error('aborted')),
    })
    installSession(session)
    const outcome = await executeNodeAttempt(makeInput(promptWriteNode))
    expect(outcome.status).toBe('failed')
    expect(outcome.error).toBe('节点停滞超过 1 分钟')
    expect(outcome.infraKind).toBeUndefined()
    expect(session.abort).toHaveBeenCalled()
    expect(mocks.writeLog).toHaveBeenCalledWith('warn', 'workflow', expect.stringContaining('workflow_node_stalled'))
  })

  it('看门狗：会话 abort 后模型仍挂起，1000ms 超时回调拒绝任务', async () => {
    setAppConstants({
      ...original,
      workflow: {
        ...original.workflow,
        promptStall: { idleMs: 20, checkIntervalMs: 5, reason: '节点停滞超过 {minutes} 分钟' },
      },
    })
    const session = makeSession({
      run: () => new Promise<PromptResult>(() => undefined),
    })
    installSession(session)
    const outcome = await executeNodeAttempt(makeInput(promptWriteNode))
    expect(outcome.status).toBe('failed')
    expect(outcome.error).toBe('节点停滞超过 1 分钟')
    expect(outcome.infraKind).toBeUndefined()
    expect(session.abort).toHaveBeenCalled()
    expect(mocks.writeLog).toHaveBeenCalledWith('warn', 'workflow', expect.stringContaining('workflow_node_stalled'))
  })
})

describe('executeNodeAttempt · 判断节点', () => {
  const upstreamHandoff = {
    nodeId: 'p-1', nodeKind: 'prompt' as const, title: '写第一节', visit: 1, attempt: 1, settledAt: 't',
    status: 'completed' as const, outputSummary: '写完了',
    artifacts: [{ path: '正文/001.txt', exists: true, bytes: 10, chars: 5 }],
  }

  it('合法 JSON 结论：判断只读会话、产物事实取上游交接声明文件、交接携带 verdict', async () => {
    await writeFile(join(cwd, '正文', '001.txt'), '正文内容', 'utf-8')
    const session = makeSession({
      run: async () => ({
        text: '```json\n{"pass":false,"summary":"需修改","defects":[{"subject":"情节","detail":"缺冲突","suggestion":"加冲突"}],"requiredFixes":["补一段冲突"]}\n```',
      }),
    })
    installSession(session)
    const input = makeInput(decisionNode, {
      incoming: { when: 'always', sourceKind: 'prompt', sourceId: 'p-1', sourceTitle: '写第一节', sourceHandoff: upstreamHandoff },
      previousVerdicts: [{ pass: false, summary: '上次未过', defects: [{ subject: 'a', detail: 'b', suggestion: 'c' }], requiredFixes: ['x'] }],
    })
    const outcome = await executeNodeAttempt(input)
    expect(outcome.status).toBe('completed')
    expect(outcome.verdict).toMatchObject({ pass: false, summary: '需修改', requiredFixes: ['补一段冲突'] })
    expect(outcome.handoff).toMatchObject({ nodeId: 'd-1', nodeKind: 'decision', title: '判断第一节', visit: 1, attempt: 1 })
    expect(outcome.handoff!.verdict).toEqual(outcome.verdict)
    expect(outcome.handoff!.artifacts).toEqual([expect.objectContaining({ path: '正文/001.txt', exists: true })])
    expect(outcome.prompt).toContain('【判断提示词】\n必须完整')
    expect(outcome.prompt).toContain('第 1 次判断')
    expect(mocks.openWorkflowNodeSession).toHaveBeenCalledWith(expect.objectContaining({
      profile: 'decision', agentId: 'novel-general', declaredWrites: [],
    }))
  })

  it('判断结论非法 JSON 记为普通失败（供调度器按尝试重试）', async () => {
    installSession(makeSession({ run: () => ({ text: '我认为通过' }) }))
    const outcome = await executeNodeAttempt(makeInput(decisionNode))
    expect(outcome.status).toBe('failed')
    expect(outcome.infraKind).toBeUndefined()
    expect(outcome.error).toContain('判断结论无效')
    expect(outcome.verdict).toBeUndefined()
    expect(outcome.handoff).toBeUndefined()
  })

  it('未通过且没有任何缺陷/修复建议视为非法结论', async () => {
    installSession(makeSession({ run: () => ({ text: '{"pass":false,"summary":"不行"}' }) }))
    const outcome = await executeNodeAttempt(makeInput(decisionNode))
    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('判断结论无效')
  })

  it('判断节点被截断或缺少代理时失败', async () => {
    installSession(makeSession({ run: () => ({ text: '{"pass":true,"summary":"x"}' }), endReason: () => 'max-tokens' }))
    const truncated = await executeNodeAttempt(makeInput(decisionNode))
    expect(truncated.status).toBe('failed')
    expect(truncated.error).toContain('被截断')
    await expect(executeNodeAttempt(makeInput({ ...decisionNode, agentId: undefined }))).rejects.toThrow('缺少执行代理')
  })
})
