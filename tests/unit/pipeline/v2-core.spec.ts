// Pipeline 2.0 核心契约：硬门禁、一次修复、风格 advisory、只读报告
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PipelineAcceptanceContract, PipelineProgressPayload, PipelineUnitPlan } from '../../../src/shared/types/pipeline.js'
import { C } from '../../../src/shared/app-config.js'
import { classifyInfraError, PipelineInfraError, PipelineStallError, withPromptWatchdog } from '../../../src/main/pipeline/unit-runner.js'

const createSessionMock = vi.hoisted(() => vi.fn())
const promptContinuationMock = vi.hoisted(() => vi.fn())
const pruneSessionMock = vi.hoisted(() => vi.fn(async () => undefined))
const buildAgentPersonaMock = vi.hoisted(() => vi.fn(async () => ({ prefix: 'p', suffix: 's', complete: false, includeRuntimeContext: true })))
const repoWriteMock = vi.hoisted(() => vi.fn())
const discardDraftsMock = vi.hoisted(() => vi.fn())
const writeJsonMock = vi.hoisted(() => vi.fn(async () => undefined))
const writeJsonSyncMock = vi.hoisted(() => vi.fn(() => undefined))
const logMock = vi.hoisted(() => ({ writeLog: vi.fn() }))

vi.mock('../../../src/main/agent/dsh-runtime.js', () => ({
  createDshSession: createSessionMock,
  promptWithContinuation: promptContinuationMock,
  prunePersistedSession: pruneSessionMock,
}))
vi.mock('../../../src/main/agent/agent-presets.js', () => ({ buildAgentPersona: buildAgentPersonaMock }))
vi.mock('../../../src/main/agent/version-repository.js', () => ({ getVersionRepository: () => ({ write: repoWriteMock }) }))
vi.mock('../../../src/main/agent/chapter-draft.js', () => ({ discardDraftsForTask: discardDraftsMock }))
vi.mock('../../../src/main/fs/json-ops.js', () => ({ writeJson: writeJsonMock, writeJsonSync: writeJsonSyncMock }))
vi.mock('../../../src/main/logger.js', () => ({ writeLog: logMock.writeLog }))

const { runUnit } = await import('../../../src/main/pipeline/unit-runner.js')

type SessionOptions = {
  onWrite?: (params: { relPath: string; content: string; agentId: string; taskId: string }) => Promise<unknown>
  getWriteBaseline?: (relPath: string) => Promise<string | null | undefined>
  onFileCommitted?: (params: unknown) => void
  scope: { sessionId: string }
}

function makeSession(turns: Array<string | Error>, onPrompt?: (turn: number, text: string, opts: SessionOptions) => Promise<void> | void, lastRunError?: string) {
  const listeners: Array<(event: Record<string, unknown>) => void> = []
  let index = 0
  return {
    session: {
      prompt: async (text: string) => {
        index += 1
        await onPrompt?.(index, text, createSessionMock.mock.calls.at(-1)?.[0] as SessionOptions)
        const turn = turns[index - 1]
        if (turn instanceof Error) throw turn
        return { text: turn ?? '', interrupted: false }
      },
      subscribe: (listener: (event: Record<string, unknown>) => void) => { listeners.push(listener); return () => undefined },
      abort: () => undefined,
      dispose: async () => undefined,
      lastRunError: () => lastRunError === undefined ? undefined : { message: lastRunError },
      flush: async () => undefined,
    },
    emit: (event: Record<string, unknown>) => { for (const listener of listeners) listener(event) },
  }
}

let cwd: string
const acceptance = (hard: PipelineAcceptanceContract['hard'], style: PipelineAcceptanceContract['style'] = []): PipelineAcceptanceContract => ({ hard, style, maxQualityRepairs: 1 })

function makeUnit(over: Partial<PipelineUnitPlan>): PipelineUnitPlan {
  return {
    key: 'k1',
    blockPath: ['t'],
    task: { kind: 'task', id: 't', goal: '写摘要', agentId: 'writer', writes: ['资料库/摘要.md'] },
    agentId: 'writer',
    reads: [],
    inputs: [],
    acceptance: acceptance([{ kind: 'file-exists', path: '资料库/摘要.md' }]),
    fingerprint: 'fp',
    writes: ['资料库/摘要.md'],
    ...over,
  }
}

async function run(unit: PipelineUnitPlan, progress: PipelineProgressPayload[] = [], signal = new AbortController().signal) {
  return runUnit({
    cwd,
    novelId: 'n1',
    agentDir: join(cwd, '.inkmind'),
    runId: 'r1',
    pipelineId: 'p1',
    unit,
    signal,
    params: {},
    onProgress: payload => progress.push(payload),
    sessionId: 'pipeline:r1:k1',
  })
}

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-pipeline-v2-'))
  await mkdir(join(cwd, '.inkmind'), { recursive: true })
  createSessionMock.mockReset()
  promptContinuationMock.mockReset()
  repoWriteMock.mockReset()
  pruneSessionMock.mockClear()
  writeJsonMock.mockClear()
  logMock.writeLog.mockClear()
  repoWriteMock.mockImplementation(async ({ filePath, content }: { filePath: string; content: string }) => {
    const abs = join(cwd, filePath)
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, content, 'utf-8')
    return { filePath, versionId: `v-${filePath}`, operation: 'replace' }
  })
  promptContinuationMock.mockImplementation(async (session: { prompt: (t: string) => Promise<{ text: string }> }, text: string) => {
    const outcome = await session.prompt(text)
    return { text: outcome.text, interrupted: false, truncated: false, continuations: 0 }
  })
})

afterEach(async () => { await rm(cwd, { recursive: true, force: true }) })

describe('UnitExecutor 2.0', () => {
  it('硬门禁失败只修复一次，仍失败则 failed', async () => {
    createSessionMock.mockImplementation(async () => makeSession(['不会落盘', '还是不会落盘']).session)
    const outcome = await run(makeUnit({}))
    expect(outcome.status).toBe('failed')
    expect(outcome.repairRounds).toBe(1)
    expect(outcome.modelCalls).toBe(2)
    expect(outcome.result.attempts?.map(item => item.kind)).toEqual(['initial', 'repair'])
  })

  it('修复一次后落盘即 completed', async () => {
    createSessionMock.mockImplementation(async () => makeSession(['不会落盘', '已修复'], async (turn, _text, opts) => {
      if (turn === 2) await opts.onWrite?.({ relPath: '资料库/摘要.md', content: '摘要', agentId: 'writer', taskId: 't' })
    }).session)
    const outcome = await run(makeUnit({}))
    expect(outcome.status).toBe('completed')
    expect(outcome.repairRounds).toBe(1)
  })

  it('ASCII 引号只进风格 advisory，不阻断正文', async () => {
    createSessionMock.mockImplementation(async () => makeSession(['正文'], async (_turn, _text, opts) => {
      await opts.onWrite?.({
        relPath: '正文/0001-开端.txt',
        content: '第1章 开端\n\n　　他说"你好"。\n',
        agentId: 'writer',
        taskId: 't',
      })
    }).session)
    const unit = makeUnit({
      writes: ['正文/0001-开端.txt'],
      task: { kind: 'task', id: 't', goal: '写正文', agentId: 'writer', writes: ['正文/0001-开端.txt'] },
      acceptance: acceptance([{ kind: 'body-format' }], [{ kind: 'body-readability' }]),
    })
    const outcome = await run(unit)
    expect(outcome.status).toBe('completed')
    expect((outcome.result.warnings?.length ?? 0)).toBeGreaterThan(0)
  })

  it('章纲标题重复被硬门禁识别，唯一一次修复轮改名后通过（生成的章纲之间标题名禁止重复）', async () => {
    // 初轮：写出两份章纲，文件名合法但标题同为「雨夜」（跨卷、章号不同也算重复）
    // 修复轮：模型按缺陷清单改名（0001-雨夜.md 保持，跨卷那份改成「第九章 夜行雨」）
    createSessionMock.mockImplementation(async () => makeSession(['已写章纲', '已改名'], async (turn, _text, opts) => {
      if (turn === 1) {
        await opts.onWrite?.({ relPath: '章纲/0001-雨夜.md', content: '# 开端\n\n事件 A。\n', agentId: 'writer', taskId: 't' })
        await opts.onWrite?.({ relPath: '章纲/第一卷/0002-第九章 雨夜.md', content: '# 转折\n\n事件 B。\n', agentId: 'writer', taskId: 't' })
      } else {
        const { rm } = await import('node:fs/promises')
        await rm(join(cwd, '章纲/第一卷/0002-第九章 雨夜.md'), { force: true })
        await opts.onWrite?.({ relPath: '章纲/第一卷/0002-第九章 夜行雨.md', content: '# 转折\n\n事件 B。\n', agentId: 'writer', taskId: 't' })
      }
    }).session)
    const unit = makeUnit({
      writes: ['章纲/'],
      task: { kind: 'task', id: 't', goal: '写章纲', agentId: 'outline', writes: ['章纲/'] },
      acceptance: acceptance([
        { kind: 'dir-nonempty', path: '章纲/', minEntries: 1 },
        { kind: 'chapter-title-unique', path: '章纲/' },
      ]),
    })
    const outcome = await run(unit)
    expect(outcome.status).toBe('completed')
    expect(outcome.repairRounds).toBe(1)
    // 初轮缺陷里必须点名重复的两份与冲突标题
    const initialVerdicts = outcome.result.verdicts ?? []
    expect(initialVerdicts.some(verdict => verdict.kind === 'chapter-title-unique')).toBe(true)
  })

  it('章纲标题重复且修复轮仍不改名时按 failed 结算（不得以重复标题交付）', async () => {
    createSessionMock.mockImplementation(async () => makeSession(['已写章纲', '我改不了'], async (_turn, _text, opts) => {
      await opts.onWrite?.({ relPath: '章纲/0001-雨夜.md', content: '# 开端\n\n事件 A。\n', agentId: 'writer', taskId: 't' })
      await opts.onWrite?.({ relPath: '章纲/第一卷/0002-第九章 雨夜.md', content: '# 转折\n\n事件 B。\n', agentId: 'writer', taskId: 't' })
    }).session)
    const unit = makeUnit({
      writes: ['章纲/'],
      task: { kind: 'task', id: 't', goal: '写章纲', agentId: 'outline', writes: ['章纲/'] },
      acceptance: acceptance([
        { kind: 'dir-nonempty', path: '章纲/', minEntries: 1 },
        { kind: 'chapter-title-unique', path: '章纲/' },
      ]),
    })
    const outcome = await run(unit)
    expect(outcome.status).toBe('failed')
    expect(outcome.result.error).toContain('章节标题')
  })

  it('只读审阅任务产出运行报告', async () => {
    createSessionMock.mockImplementation(async () => makeSession(['审阅结论：未发现不一致']).session)
    const unit = makeUnit({
      writes: [],
      readonly: true,
      task: { kind: 'task', id: 't', goal: '审阅', agentId: 'writer', mode: 'readonly' },
      acceptance: acceptance([]),
    })
    const outcome = await run(unit)
    expect(outcome.status).toBe('completed')
    expect(outcome.result.reportPath).toBeTruthy()
    const report = await readFile(join(cwd, outcome.result.reportPath!), 'utf-8')
    expect(report).toContain('审阅结论')
  })

  it('只读审阅没有产出判 failed（不是可恢复中断）', async () => {
    createSessionMock.mockImplementation(async () => makeSession(['']).session)
    const unit = makeUnit({
      writes: [],
      readonly: true,
      task: { kind: 'task', id: 't', goal: '审阅', agentId: 'writer', mode: 'readonly' },
      acceptance: acceptance([]),
    })
    const outcome = await run(unit)
    expect(outcome.status).toBe('failed')
    expect(outcome.infraKind).toBeUndefined()
  })

  it('超限产物带 artifact_truncated advisory 警告进台账（不阻断）', async () => {
    // 非正文产物超过 artifactReadMaxBytes 只读前缀：占位筛查漏检的必须在单元 warnings 可感知
    const cap = C().pipeline.artifactReadMaxBytes
    createSessionMock.mockImplementation(async () => makeSession(['大文件'], async (_turn, _text, opts) => {
      await opts.onWrite?.({ relPath: '资料库/big.md', content: 'x'.repeat(cap + 10), agentId: 'writer', taskId: 't' })
    }).session)
    const outcome = await run(makeUnit({
      writes: ['资料库/big.md'],
      acceptance: acceptance([{ kind: 'file-exists', path: '资料库/big.md' }]),
    }))
    expect(outcome.status).toBe('completed')
    const truncated = outcome.result.warnings?.filter(w => w.subject === 'artifact_truncated') ?? []
    expect(truncated).toHaveLength(1)
    expect(truncated[0].path).toBe('资料库/big.md')
    expect(truncated[0].advisory).toBe(true)
  })

  it('网络瞬时错误按 infraRetries 重试后成功', async () => {
    createSessionMock.mockImplementation(async () => makeSession([new Error('fetch failed'), new Error('fetch failed'), '已完成']).session)
    const unit = makeUnit({ acceptance: acceptance([]) })
    const outcome = await run(unit)
    expect(outcome.status).toBe('completed')
    expect(outcome.modelCalls).toBe(3)
    expect(outcome.result.attempts?.map(item => item.kind)).toEqual(['initial', 'infra', 'infra'])
  })

  it('凭据错误耗尽重试后归 interrupted(auth)', async () => {
    createSessionMock.mockImplementation(async () => makeSession([
      new Error('401 unauthorized'), new Error('401 unauthorized'), new Error('401 unauthorized'),
    ]).session)
    const unit = makeUnit({ acceptance: acceptance([]) })
    const outcome = await run(unit)
    expect(outcome.status).toBe('interrupted')
    expect(outcome.infraKind).toBe('auth')
  })

  it('流式/推理/工具/文件提交事件进入进度与结果', async () => {
    let emit: ((event: Record<string, unknown>) => void) | undefined
    createSessionMock.mockImplementation(async () => {
      const made = makeSession(['正文'], async (_turn, _text, opts) => {
        emit?.({ type: 'text_delta', delta: '你' })
        emit?.({ type: 'reasoning_delta', delta: '想' })
        emit?.({ type: 'tool_start', tool: 'read', callId: 'c1', paramsSummary: 'a.md' })
        emit?.({ type: 'tool_end', tool: 'read', callId: 'c1', resultSummary: 'ok', success: true })
        opts.onFileCommitted?.({
          relPath: '资料库/x.md', filePath: '资料库/x.md', cwd, content: 'x', operation: 'create',
          fileChange: { filePath: '资料库/x.md', operation: 'create', versionId: 'v1', at: '2026-01-01T00:00:00.000Z' },
        })
      })
      emit = made.emit
      return made.session
    })
    const progress: PipelineProgressPayload[] = []
    const outcome = await run(makeUnit({ acceptance: acceptance([]) }), progress)
    expect(outcome.status).toBe('completed')
    expect(progress.some(item => item.textDelta === '你')).toBe(true)
    expect(progress.some(item => item.reasoningDelta === '想')).toBe(true)
    expect(progress.some(item => item.toolEvent?.tool === 'read')).toBe(true)
    expect(outcome.result.fileChanges?.[0]?.filePath).toBe('资料库/x.md')
    expect(outcome.result.versionIds).toContain('v1')
  })

  it('版本历史提交失败写恢复台账并归 failed', async () => {
    repoWriteMock.mockRejectedValueOnce(new Error(C().uiMessages.writeOkHistoryFailed))
    createSessionMock.mockImplementation(async () => makeSession(['正文'], async (_turn, _text, opts) => {
      await opts.onWrite?.({ relPath: '资料库/x.md', content: 'x', agentId: 'writer', taskId: 't' })
    }).session)
    const outcome = await run(makeUnit({ acceptance: acceptance([]), writes: ['资料库/x.md'] }))
    expect(outcome.status).toBe('failed')
    expect(outcome.result.writeRecoveries?.length).toBe(1)
  })

  it('看门狗在无进度时中止并抛停流原因', async () => {
    const abort = vi.fn()
    await expect(withPromptWatchdog(
      { abort },
      { lastProgressAt: () => 0, aborted: () => false, describe: 'unit_prompt_stalled', timing: { idleMs: -1, checkIntervalMs: 1, reason: 'stalled' } },
      async () => 'ok',
    )).rejects.toThrow('stalled')
    expect(abort).toHaveBeenCalled()
  })

  it('静默停流后 session.abort 不响应：有界抛出停流错误并清空定时器', async () => {
    vi.useFakeTimers()
    try {
      const pending = withPromptWatchdog(
        { abort: () => undefined },
        { lastProgressAt: () => 0, aborted: () => false, describe: 'unit_prompt_stalled', timing: { idleMs: -1, checkIntervalMs: 1, reason: 'stalled' } },
        () => new Promise<never>(() => undefined),
      )
      const rejected = expect(pending).rejects.toThrow('stalled')
      await vi.advanceTimersByTimeAsync(C().pipeline.runtime.abortDrainMs + 1)
      await rejected
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('持久会话修剪失败只留痕，不改变单元结论', async () => {
    pruneSessionMock.mockRejectedValueOnce(new Error('修剪失败（测试）'))
    createSessionMock.mockImplementation(async () => makeSession(['正文']).session)
    const outcome = await run(makeUnit({ acceptance: acceptance([]) }))
    expect(outcome.status).toBe('completed')
    expect(logMock.writeLog).toHaveBeenCalledWith('warn', 'pipeline', expect.stringContaining('unit_session_prune_failed'))
  })

  it('静默停流按单元失败结算：不误归因基础设施、不重试、不暂停', async () => {
    const message = '模型调用超过5分钟没有任何输出或工具记录，已中止'
    // 文案本身命中供应商关键字（「模型调用」），类型必须先于文案挡住，否则会白吃 infraRetries 并触发网络自动恢复
    expect(classifyInfraError(new Error(message))).toBe('provider')
    expect(classifyInfraError(new PipelineStallError(message))).toBeUndefined()

    createSessionMock.mockImplementation(async () => makeSession([new PipelineStallError(message)]).session)
    const outcome = await run(makeUnit({}))
    expect(outcome.status).toBe('failed')
    expect(outcome.infraKind).toBeUndefined()
    // 停流不消耗重试：没有 infra 尝试（错误路径不计数产出调用）
    expect(outcome.modelCalls).toBe(0)
    expect(outcome.result.attempts?.map(item => item.kind)).toEqual(['initial'])
  })

  it('PipelineInfraError 按构造 kind 分类：文案匹配只是兜底', () => {
    // 中文错误（如「余额不足」）不含任何分类关键字，纯文案匹配会把重试耗尽的供应商中断
    // 误判成单元失败——构造类型才是权威（此前 kind 字段被丢弃，正靠这一副作用兜着）
    expect(classifyInfraError(new PipelineInfraError('provider', '余额不足，请充值后重试'))).toBe('provider')
    expect(classifyInfraError(new PipelineInfraError('auth', '无法完成本次调用'))).toBe('auth')
    expect(classifyInfraError(new PipelineInfraError('network', '本次调用未成功'))).toBe('network')
  })

  it('重试耗尽的供应商中断按构造 kind 结算：中文文案不含关键字也归 provider', async () => {
    createSessionMock.mockImplementation(async () => makeSession(['', '', ''], undefined, '余额不足，请充值后重试').session)
    const outcome = await run(makeUnit({ acceptance: acceptance([]) }))
    expect(outcome.status).toBe('interrupted')
    expect(outcome.infraKind).toBe('provider')
    expect(outcome.result.attempts?.map(item => item.kind)).toEqual(['initial', 'infra', 'infra'])
  })

  it('配置缺失类模型错误按普通单元失败收口：不重试、不触发网络暂停', async () => {
    createSessionMock.mockImplementation(async () => makeSession([''], undefined, '供应商 deepseek 配置缺失').session)
    const outcome = await run(makeUnit({ acceptance: acceptance([]) }))
    expect(outcome.status).toBe('failed')
    expect(outcome.infraKind).toBeUndefined()
    expect(outcome.result.error).toContain('配置缺失')
    expect(outcome.modelCalls).toBe(0)
  })
})
