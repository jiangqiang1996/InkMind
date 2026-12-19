/**
 * 流水线子代理提供方：供应商闸位的「未执行不计数」归还契约 + 运行句柄收尾面。
 *
 * runPipelineUnit 拿到槽位后发现单元已被策略收口（deadline/中止/暂停竞态）或排队窗口里
 * 用户点了暂停：单元没有跑任何模型调用，闸位必须按 'notRun' 归还——按成功归还会虚增
 * successStreak，把并发档无谓推高一格（recoverAfterSuccesses 次后闸门被灌水）。
 * 正常路径的 release 结果由 engine.spec 的 holder 契约覆盖；本文件钉全部早退分支
 * （起跑前已收口、槽位后已收口、暂停/中止、执行期抛错后被收口）与句柄 dispose 收尾。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'

// runUnit 桩：本文件只钉早退与闸位归还，不进真实单元执行（unit-runner 自身另有单测）。
// throwUnit 置位时抛错，驱动「执行期异常 + 随后被策略收口」的 catch 分支
const runUnitMock = vi.hoisted(() => vi.fn())
const ctl = vi.hoisted(() => ({
  throwUnit: false,
  hangUnit: false,
  result: undefined as undefined | {
    status: 'completed' | 'failed' | 'interrupted'
    modelCalls: number
    repairRounds: number
    result: PipelineUnitResult
  },
  release: undefined as ((value: unknown) => void) | undefined,
}))
vi.mock('../../../src/main/pipeline/unit-runner.js', () => ({ runUnit: runUnitMock }))

import { registerPipelineProvider, type PipelineProviderContext } from '../../../src/main/pipeline/unit-agent-provider.js'
import type { PipelineUnitPlan, PipelineUnitResult } from '../../../src/shared/types/pipeline.js'
import { C, setAppConstants } from '../../../src/shared/app-config.js'
import { withPathLock } from '../../../src/main/pipeline/path-lock.js'

const unit = {
  key: 'u1',
  blockPath: ['task:u1'],
  agentId: 'writer',
  task: { kind: 'task', id: 'u1', agentId: 'writer', goal: '做点事' },
  reads: [],
  inputs: [],
  acceptance: { hard: [], style: [], maxQualityRepairs: 1 },
  fingerprint: 'fp',
  writes: [],
} as unknown as PipelineUnitPlan

function settledOutcome(status: 'failed' = 'failed') {
  const result: PipelineUnitResult = {
    key: 'u1',
    status,
    label: 'u1 · 做点事',
    agentId: 'writer',
    blockPath: ['task:u1'],
    error: '运行收口时已结算',
  }
  return { status, modelCalls: 0, repairRounds: 0, result }
}

function makeContext(overrides: Partial<PipelineProviderContext> = {}): PipelineProviderContext & {
  releaseProviderSlot: ReturnType<typeof vi.fn>
  onUnitSettled: ReturnType<typeof vi.fn>
  markUnitRunning: ReturnType<typeof vi.fn>
} {
  const context = {
    cwd: '/tmp/nowhere',
    novelId: 'nv-1',
    agentDir: '/tmp/nowhere/.inkmind',
    runId: 'run-1',
    pipelineId: 'pl-1',
    providerName: 'pipeline-test',
    params: {},
    units: new Map([['u1', unit]]),
    onProgress: vi.fn(),
    onUnitSettled: vi.fn(),
    beforeUnitStart: () => undefined,
    isPauseRequested: () => false,
    terminalOutcomeOf: () => undefined,
    markUnitRunning: vi.fn(),
    acquireProviderSlot: vi.fn(async () => 'prov-1'),
    releaseProviderSlot: vi.fn(),
    signal: new AbortController().signal,
    ...overrides,
  } as PipelineProviderContext & {
    releaseProviderSlot: ReturnType<typeof vi.fn>
    onUnitSettled: ReturnType<typeof vi.fn>
    markUnitRunning: ReturnType<typeof vi.fn>
  }
  return context
}

type CapturedStart = (request: { prompt: ContentBlock[]; signal: AbortSignal }) => { result: Promise<{ stopReason: string; output: string; diagnostic?: string }>; dispose: () => Promise<void> }

async function startUnit(context: PipelineProviderContext, signal = new AbortController().signal): Promise<{ result: Promise<{ stopReason: string; output: string; diagnostic?: string }>; dispose: () => Promise<void> }> {
  // start 的官方签名入参是 ResolvedSubagentStartRequest（本测试只喂 prompt+signal 子集）：
  // 捕获侧按测试需要的窄形收窄，注册侧经 unknown 双跳避免参数逆变误报。
  // 经 holder 属性中转：回调内赋值不参与外层控制流收窄（直接 let 会被 CFA 判成 never）
  const holder: { start?: CapturedStart } = {}
  registerPipelineProvider({
    registerProvider: provider => {
      holder.start = provider.start as unknown as CapturedStart
      return () => undefined
    },
  }, context)
  const start = holder.start
  if (!start) throw new Error('提供方未注册')
  // 官方 SubagentRun 契约：start（async）返回句柄，结果在 run.result（promise）。
  // result 的拒绝语义留给调用方裁决（结算上报抛错的用例要拿句柄再 await）
  return await start({ prompt: [{ type: 'text', text: JSON.stringify({ k: 'u1' }) }] as ContentBlock[], signal })
}

beforeEach(() => {
  ctl.throwUnit = false
  ctl.hangUnit = false
  ctl.result = undefined
  ctl.release = undefined
  runUnitMock.mockReset()
  runUnitMock.mockImplementation(async () => {
    if (ctl.hangUnit) await new Promise<unknown>(resolve => { ctl.release = resolve })
    if (ctl.throwUnit) throw new Error('单元执行故障')
    if (ctl.result) return ctl.result
    throw new Error('本测试不应进入真实单元执行')
  })
})

describe('runPipelineUnit 供应商闸位归还', () => {
  it('起跑前单元已被策略收口：直接按已结算结果返回，不占闸位', async () => {
    const settled = settledOutcome()
    const context = makeContext({ terminalOutcomeOf: () => settled })
    const run = await startUnit(context)
    const result = await run.result
    expect(result.stopReason).toBe('completed')
    expect(result.diagnostic).toBe('运行收口时已结算')
    // 未占闸位：acquire 之前就早退，无归还动作
    expect(context.acquireProviderSlot).not.toHaveBeenCalled()
    expect(context.releaseProviderSlot).not.toHaveBeenCalled()
    expect(context.onUnitSettled).not.toHaveBeenCalled()
    // 句柄 dispose：结果已结算，await 收尾不抛
    await expect(run.dispose()).resolves.toBeUndefined()
  })

  it('拿到槽位后发现单元已被策略收口：按 notRun 归还，不虚增成功计数', async () => {
    const settled = settledOutcome()
    let calls = 0
    const context = makeContext({
      // 第一次调用（起跑前复核）未结算；第二次（拿到槽位后复核）已被收口
      terminalOutcomeOf: () => (calls++ === 0 ? undefined : settled),
    })
    const run = await startUnit(context)
    const result = await run.result
    expect(result.stopReason).toBe('completed')
    expect(context.releaseProviderSlot).toHaveBeenCalledWith('prov-1', 'notRun')
    expect(context.onUnitSettled).not.toHaveBeenCalled()
    expect(context.markUnitRunning).not.toHaveBeenCalled()
  })

  it('排队窗口里用户点了暂停：让位并按 notRun 归还（不启动会话）', async () => {
    const context = makeContext({ isPauseRequested: () => true })
    const run = await startUnit(context)
    const result = await run.result
    expect(result.stopReason).toBe('completed')
    expect(context.releaseProviderSlot).toHaveBeenCalledWith('prov-1', 'notRun')
    expect(context.markUnitRunning).not.toHaveBeenCalled()
  })

  it('排队窗口里信号已中止：按 aborted 让位并按 notRun 归还', async () => {
    const controller = new AbortController()
    controller.abort()
    const context = makeContext()
    const run = await startUnit(context, controller.signal)
    const result = await run.result
    expect(result.stopReason).toBe('aborted')
    expect(context.releaseProviderSlot).toHaveBeenCalledWith('prov-1', 'notRun')
    expect(context.markUnitRunning).not.toHaveBeenCalled()
  })

  it('结算上报在句柄返回后抛错：result 以 rejection 结算，句柄 dispose 兜底不掀进程', async () => {
    // onUnitSettled（宿主记账回调）在 runPipelineUnit 尾部抛错：start 已把句柄交给官方引擎，
    // run.result 以 rejection 结算——句柄 dispose 的 result.catch 兜底保证 quiescence
    // （不产生 unhandledRejection），dispose 自身仍正常返回
    ctl.throwUnit = true
    try {
      const context = makeContext({
        onUnitSettled: () => {
          throw new Error('结算上报故障')
        },
      })
      const run = await startUnit(context)
      await expect(run.result).rejects.toThrow('结算上报故障')
      await expect(run.dispose()).resolves.toBeUndefined()
    } finally {
      ctl.throwUnit = false
    }
  })

  it('路径锁排队中取消：立即移除等待者、归还 provider 槽且不启动 runUnit', async () => {
    const controller = new AbortController()
    const lockedPath = '/tmp/nowhere/资料库/a.md'
    let releaseLock: (() => void) | undefined
    const holding = withPathLock([lockedPath], () => new Promise<void>(resolve => { releaseLock = resolve }))
    const lockedUnit = { ...unit, writes: ['资料库/a.md'] }
    const context = makeContext({ units: new Map([['u1', lockedUnit]]) })
    try {
      const run = await startUnit(context, controller.signal)
      await vi.waitFor(() => expect(context.acquireProviderSlot).toHaveBeenCalled())
      controller.abort()
      const result = await run.result
      expect(result.stopReason).toBe('aborted')
      expect(context.releaseProviderSlot).toHaveBeenCalledWith('prov-1', 'notRun')
      expect(runUnitMock).not.toHaveBeenCalled()
    } finally {
      controller.abort()
      releaseLock?.()
      await holding
    }
  }, 2_000)

  it.each([
    ['completed', 'success'],
    ['failed', 'notRun'],
    ['interrupted', 'notRun'],
  ] as const)('%s 结果按 %s 归还，不得把失败/中断当作成功回升', async (status, release) => {
    ctl.result = {
      status,
      modelCalls: 1,
      repairRounds: 0,
      result: { ...settledOutcome().result, status, error: status === 'completed' ? undefined : status === 'failed' ? '硬门禁失败' : '网络中断' },
    }
    const context = makeContext()
    const run = await startUnit(context)
    await run.result
    expect(context.releaseProviderSlot).toHaveBeenCalledWith('prov-1', release)
  })

  it('限流失败按 rateLimited 归还并降档退避', async () => {
    ctl.result = {
      status: 'failed', modelCalls: 1, repairRounds: 0,
      result: { ...settledOutcome().result, error: '429 rate limit' },
    }
    const context = makeContext()
    const run = await startUnit(context)
    await run.result
    expect(context.releaseProviderSlot).toHaveBeenCalledWith('prov-1', 'rateLimited')
  })

  it('provider 不响应取消时 dispose 有界返回，迟到结果仍上报宿主（引擎收口窗口据此回收在途成果）', async () => {
    const original = C()
    setAppConstants({ ...original, pipeline: { ...original.pipeline, runtime: { ...original.pipeline.runtime, abortDrainMs: 20 } } })
    ctl.hangUnit = true
    try {
      const context = makeContext()
      const run = await startUnit(context)
      await expect(run.dispose()).resolves.toBeUndefined()
      // mock 的挂起单元在 release 后返回 ctl.result（completed 迟到成果）
      ctl.result = {
        status: 'completed', modelCalls: 1, repairRounds: 0,
        result: { ...settledOutcome().result, status: 'completed', error: undefined },
      }
      ctl.release?.({})
      await new Promise<void>(resolve => setTimeout(resolve, 10))
      // 迟到结算不再被 provider 吞掉：引擎在 abort/deadline drain 窗口据此回收在途成果；
      // 收口完成后的迟到结算由引擎自身 finished 门忽略
      expect(context.onUnitSettled).toHaveBeenCalledWith(unit, expect.objectContaining({ status: 'completed', modelCalls: 1 }))
    } finally {
      ctl.release?.({ status: 'interrupted', modelCalls: 0, repairRounds: 0, result: settledOutcome().result })
      ctl.hangUnit = false
      setAppConstants(original)
    }
  })

  it('执行期抛错且随后被策略收口：按 notRun 归还并以收口结果返回（普通失败才落 onUnitSettled）', async () => {
    ctl.throwUnit = true
    try {
      const settled = settledOutcome()
      let calls = 0
      const context = makeContext({
        // 前两次复核（起跑前/槽位后）未结算；catch 里的第三次复核已被收口
        terminalOutcomeOf: () => (calls++ >= 2 ? settled : undefined),
      })
      const run = await startUnit(context)
      const result = await run.result
      expect(result.stopReason).toBe('completed')
      expect(result.diagnostic).toBe('运行收口时已结算')
      expect(context.releaseProviderSlot).toHaveBeenCalledWith('prov-1', 'notRun')
      expect(context.onUnitSettled).not.toHaveBeenCalled()
    } finally {
      ctl.throwUnit = false
    }
  })
})
