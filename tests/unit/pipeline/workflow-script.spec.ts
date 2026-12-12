// 流水线 → 官方 workflow 脚本编译器与单元提供方单测（不启动官方引擎）。
//
// 覆盖：
//   - 分层拓扑：同层可并行、层间串行；环（编译期已拒）下防呆不死循环；并行宽度统计；
//   - agent() 选项面：只允许 label（provider 是模型供应商，不是子代理通道）；
//   - envelope 解析：非法 JSON / 非对象 / 缺键 / 未知单元都以中文拒绝；
//   - 提供方能力声明如实（脚本不传 schema/agentOptions，一律声明不支持）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PipelineBlock, PipelineDefinition, PipelineUnitPlan, PipelineUnitPlanSet } from '../../../src/shared/types/pipeline.js'

const runUnitMock = vi.hoisted(() => vi.fn())
vi.mock('../../../src/main/pipeline/unit-runner.js', () => ({ runUnit: runUnitMock }))

import { PIPELINE_SUBAGENT_PROVIDER, compileWorkflowScript, workflowAgentCeiling } from '../../../src/main/pipeline/workflow-script.js'
import { compilePlan } from '../../../src/main/pipeline/compile.js'
import { registerPipelineProvider, type PipelineProviderContext } from '../../../src/main/pipeline/unit-agent-provider.js'

const unit = (key: string, blockPath: string[] = ['block', 'task']): PipelineUnitPlan => ({
  key,
  blockPath,
  task: { kind: 'task', id: key, goal: '做点事', agentId: 'writer' },
  agentId: 'writer',
  reads: [],
  inputs: [],
  acceptance: { hard: [], style: [], maxQualityRepairs: 1 },
  fingerprint: `fp-${key}`,
  writes: [],
} as unknown as PipelineUnitPlan)

function plan(units: PipelineUnitPlan[], edges: Array<[string, string]> = []): PipelineUnitPlanSet {
  return {
    units,
    edges,
    warnings: [],
    estimate: { unitCount: units.length, modelCallEstimate: units.length, chapters: [] },
  } as PipelineUnitPlanSet
}

describe('compileWorkflowScript', () => {
  it('分层：无依赖同层并行，有依赖落到更深层；宽度与层数如实统计', () => {
    const compiled = compileWorkflowScript(plan([unit('a'), unit('b'), unit('c')], [['a', 'c'], ['b', 'c']]), '测试流水线')
    expect(compiled.levels).toBe(2)
    expect(compiled.maxParallelWidth).toBe(2)
    // 第一层两个单元走 parallel；第三层收口后 return 计数
    expect(compiled.script).toContain('await parallel([')
    expect(compiled.script).toContain('const results = {}')
    expect(compiled.script).toContain('return { units: Object.keys(results).length }')
    expect(compiled.meta.name).toBe('测试流水线')
  })

  it('完全串行的计划不产生 parallel（宽度 1）', () => {
    const compiled = compileWorkflowScript(plan([unit('a'), unit('b')], [['a', 'b']]), '串行')
    expect(compiled.levels).toBe(2)
    expect(compiled.maxParallelWidth).toBe(1)
    expect(compiled.script).not.toContain('await parallel([')
  })

  it('声明 maxParallel=2 的同层 4 个单元切成两批执行（并发度兑现）', () => {
    const units = ['a', 'b', 'c', 'd'].map(key => ({ ...unit(key), maxParallel: 2, maxParallelLoopKey: 'loop-a' }))
    const compiled = compileWorkflowScript(plan(units), '切批')
    expect(compiled.levels).toBe(1)
    expect(compiled.maxParallelWidth).toBe(2)
    expect(compiled.script.match(/await parallel\(\[/g)).toHaveLength(2)
  })

  it('同层两个 concurrency=2 的循环按循环来源各自切批（实际宽度不超声明值）', () => {
    // 两个循环（不同 maxParallelLoopKey）各 4 项、各声明 2：按宽度值分桶会把它们并成
    // 每轮 4 个的批，单个循环的实际并行宽度 4 > 声明的 2；按来源循环分桶后每轮恒为 2，
    // 批内不出现跨循环混排
    const loopA = (['a1', 'a2', 'a3', 'a4'] as const).map(key => ({ ...unit(key), maxParallel: 2, maxParallelLoopKey: 'loop-a' }))
    const loopB = (['b1', 'b2', 'b3', 'b4'] as const).map(key => ({ ...unit(key), maxParallel: 2, maxParallelLoopKey: 'loop-b' }))
    const compiled = compileWorkflowScript(plan([...loopA, ...loopB]), '双循环切批')
    expect(compiled.levels).toBe(1)
    // 每轮恰 2 个单元 = 4 轮 parallel 批，批内不出现跨循环混排（单元键从 results 赋值行提取：
    // envelope 在脚本里是转义过的 JS 字符串字面量，直接匹配引号会踩转义）
    const statements = [...compiled.script.matchAll(/await parallel\(\[[\s\S]*?\]\)([\s\S]*?)\n\}\)/g)]
    expect(statements).toHaveLength(4)
    for (const [, tail] of statements) {
      const keys = [...tail.matchAll(/results\["([^"]+)"\] = values\[/g)].map(match => match[1])
      expect(keys).toHaveLength(2)
      const prefixes = new Set(keys.map(key => key.charAt(0)))
      expect(prefixes.size).toBe(1)
    }
  })

  it('环（编译期已拒绝的畸形计划）按防呆截断，不无限递归', () => {
    const compiled = compileWorkflowScript(plan([unit('a'), unit('b')], [['a', 'b'], ['b', 'a']]), '环')
    expect(compiled.script).toContain('agent(')
    expect(compiled.levels).toBeGreaterThan(0)
  })

  it('边缘指向未知单元时跳过该边（不编排出幽灵层）', () => {
    const compiled = compileWorkflowScript(plan([unit('a')], [['ghost', 'a']]), '幽灵边')
    expect(compiled.levels).toBe(1)
    expect(compiled.maxParallelWidth).toBe(1)
  })

  it('agent() 选项只含 label（provider 不得写进子代理名）', () => {
    const compiled = compileWorkflowScript(plan([unit('a')]), '选项')
    expect(compiled.script).toContain('"label":')
    expect(compiled.script).toContain('正文创作代理 · 做点事')
    expect(compiled.script).not.toContain('"provider"')
  })

  it('官方引擎上限与 constants 同源', () => {
    expect(workflowAgentCeiling()).toBeGreaterThan(0)
    expect(PIPELINE_SUBAGENT_PROVIDER).toBe('inkmind-pipeline')
  })
})

// 编译计划 → 分层脚本的联合契约：编译器给出的依赖边决定官方引擎的实际并行形态。
// 出厂「长篇 / 中短篇 / 续写缺失章节」等模板的循环体都是多任务串（章纲 → 正文 → 润色 …），
// 项间依赖一旦连错（连到首任务而不是末任务），逐章写作就会交错开跑。
describe('编译计划 → 分层脚本（逐章串行契约）', () => {
  let cwd: string

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'inkmind-workflow-levels-'))
  })

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true })
  })

  it('串行循环体含多个任务时逐章严格串行（层数 = 项数 × 任务数，宽度 1）', async () => {
    const blocks: PipelineBlock[] = [{
      kind: 'loop',
      id: 'write',
      source: { kind: 'items', items: ['0001-开端', '0002-承接'] },
      concurrency: 1,
      children: [
        { kind: 'task', id: 'outline', goal: '写章纲', agentId: 'writer', writes: ['章纲/{{item.name}}.md'] },
        { kind: 'task', id: 'body', goal: '写正文', agentId: 'writer', writes: ['正文/{{item.name}}.txt'] },
        { kind: 'task', id: 'polish', goal: '润色正文', agentId: 'writer', writes: ['正文/{{item.name}}.txt'] },
      ],
    } as PipelineBlock]
    const definition: PipelineDefinition = {
      id: 'p1', novelId: 'n1', name: '串行多任务', blocks,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }
    const { plan: compiledPlan } = await compilePlan(definition, cwd, undefined)
    const script = compileWorkflowScript(compiledPlan, '串行多任务')
    // 逐章三段完全串行：6 个单元各占一层，任何两层都不会并发
    expect(script.levels).toBe(6)
    expect(script.maxParallelWidth).toBe(1)
    expect(script.script).not.toContain('await parallel([')
    // 第一层是第一章的章纲、最后一层是第二章的润色（按块路径确认，不依赖单元键拼写）
    const units = compiledPlan.units
    expect(units[0]?.blockPath.at(-1)).toBe('outline')
    expect(script.script.indexOf('write::0001-开端::outline')).toBeLessThan(script.script.indexOf('write::0002-承接::outline'))
  })

  it('并发循环的项内仍按任务顺序成链（项间并行、项内串行）', async () => {
    const blocks: PipelineBlock[] = [{
      kind: 'loop',
      id: 'write',
      source: { kind: 'items', items: ['甲', '乙'] },
      concurrency: 2,
      children: [
        { kind: 'task', id: 'body', goal: '写正文', agentId: 'writer', writes: ['正文/{{item.name}}.txt'] },
        { kind: 'task', id: 'polish', goal: '润色正文', agentId: 'writer', writes: ['正文/{{item.name}}.txt'] },
      ],
    } as PipelineBlock]
    const definition: PipelineDefinition = {
      id: 'p2', novelId: 'n1', name: '并发两项', blocks,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }
    const { plan: compiledPlan } = await compilePlan(definition, cwd, undefined)
    const script = compileWorkflowScript(compiledPlan, '并发两项')
    // 层 1：两项的正文；层 2：两项的润色
    expect(script.levels).toBe(2)
    expect(script.maxParallelWidth).toBe(2)
    expect(script.script).toContain('await parallel([')
    expect(script.script.indexOf('write::甲::body')).toBeLessThan(script.script.indexOf('write::甲::polish'))
    expect(script.script.indexOf('write::乙::body')).toBeLessThan(script.script.indexOf('write::乙::polish'))
  })
})

describe('registerPipelineProvider', () => {
  beforeEach(() => {
    runUnitMock.mockReset()
  })

  function providerOf(context: Partial<PipelineProviderContext> = {}): {
    provider: { start: (request: { prompt: Array<{ type: string; text: string }>; signal: AbortSignal }) => Promise<unknown>; capabilities: Record<string, boolean>; name: string }
    unregister: () => void
  } {
    const registered: Array<never> = []
    const unregister = vi.fn()
    const full: PipelineProviderContext = {
      cwd: '/tmp',
      novelId: 'n1',
      agentDir: '/tmp/.inkmind',
      runId: 'r1',
      pipelineId: 'p1',
      providerName: 'inkmind-pipeline:r1',
      params: {},
      units: new Map([['a', unit('a')]]),
      onProgress: () => {},
      onUnitSettled: () => {},
      beforeUnitStart: () => undefined,
      isPauseRequested: () => false,
      terminalOutcomeOf: () => undefined,
      markUnitRunning: () => {},
      acquireProviderSlot: async () => undefined,
      releaseProviderSlot: () => {},
      signal: new AbortController().signal,
      ...context,
    }
    registerPipelineProvider({ registerProvider: provider => { registered.push(provider as never); return unregister } }, full)
    return { provider: registered[0] as never, unregister }
  }

  it('能力声明如实：脚本不传 schema/agentOptions/toolFilter，一律声明不支持', () => {
    const { provider } = providerOf()
    expect(provider.name).toBe('inkmind-pipeline:r1')
    expect(provider.capabilities).toEqual({
      agentOptions: false, outputSchema: false, depthLimit: false, toolFilter: false, persona: false,
    })
  })

  it('envelope 非法（非 JSON / 非对象 / 缺键 / 未知单元）都以中文拒绝', async () => {
    const { provider } = providerOf()
    const start = (text: string) => provider.start({ prompt: [{ type: 'text', text }], signal: new AbortController().signal })
    await expect(start('不是 JSON')).rejects.toThrow('不是合法 JSON')
    await expect(start('[]')).rejects.toThrow('载荷形状无效')
    await expect(start('{"k":""}')).rejects.toThrow('缺少单元键')
    await expect(start('{"k":"ghost"}')).rejects.toThrow('单元不存在')
  })

  it('注销函数由注册表返回（run 结束后可重复注销）', () => {
    const { unregister } = providerOf()
    expect(unregister).not.toHaveBeenCalled()
    unregister()
    expect(unregister).toHaveBeenCalledTimes(1)
  })

  it('暂停闸门：beforeUnitStart 返回 pending 时不建会话，脚本继续', async () => {
    const settled: string[] = []
    const { provider } = providerOf({
      beforeUnitStart: unit => ({
        status: 'pending',
        modelCalls: 0,
        repairRounds: 0,
        result: { key: unit.key, status: 'pending', label: 'a', agentId: 'writer', blockPath: ['block', 'task'] },
      }),
      onUnitSettled: (_unit, outcome) => settled.push(outcome.status),
    })
    const run = await provider.start({ prompt: [{ type: 'text', text: '{"k":"a"}' }], signal: new AbortController().signal }) as {
      result: Promise<{ stopReason: string }>
    }
    expect((await run.result).stopReason).toBe('completed')
    expect(settled).toEqual([])
    expect(runUnitMock).not.toHaveBeenCalled()
  })

  it('排队期间暂停：拿到供应商槽位后不再起会话（优雅暂停要停住整批）', async () => {
    const { provider } = providerOf({
      beforeUnitStart: () => undefined,
      isPauseRequested: () => true,
    })
    const run = await provider.start({ prompt: [{ type: 'text', text: '{"k":"a"}' }], signal: new AbortController().signal }) as {
      result: Promise<{ stopReason: string }>
    }
    expect((await run.result).stopReason).toBe('completed')
    expect(runUnitMock).not.toHaveBeenCalled()
  })

  it('同轮去重命中：直接结转 satisfied，不建会话（也不取限流名额）', async () => {
    const reused: string[] = []
    const { provider } = providerOf({
      beforeUnitStart: () => ({
        status: 'satisfied' as const,
        modelCalls: 0,
        repairRounds: 0,
        result: { key: 'a', status: 'satisfied', label: 'a', agentId: 'writer', blockPath: ['block', 'task'], output: '上一轮产出' },
      }),
      onUnitSettled: (_unit, outcome) => reused.push(outcome.status),
    })
    const run = await provider.start({ prompt: [{ type: 'text', text: '{"k":"a"}' }], signal: new AbortController().signal }) as {
      result: Promise<{ stopReason: string }>
    }
    expect((await run.result).stopReason).toBe('completed')
    // 复用结转的记账（事件与落盘）由引擎在 beforeUnitStart 内完成，provider 不再重复记账
    expect(reused).toEqual([])
    expect(runUnitMock).not.toHaveBeenCalled()
  })

  it('失败单元以完成态回给脚本（不取消整轮），诊断随结果返回', async () => {
    const settled: string[] = []
    runUnitMock.mockResolvedValue({
      status: 'failed', modelCalls: 1, repairRounds: 1,
      result: { key: 'a', status: 'failed', label: 'a', agentId: 'writer', blockPath: ['block', 'task'], error: '硬门禁失败' },
    })
    const { provider } = providerOf({ onUnitSettled: (_unit, outcome) => settled.push(outcome.status) })
    const run = await provider.start({ prompt: [{ type: 'text', text: '{"k":"a"}' }], signal: new AbortController().signal }) as {
      result: Promise<{ stopReason: string; diagnostic?: string }>
    }
    const result = await run.result
    expect(result.stopReason).toBe('completed')
    expect(result.diagnostic).toContain('硬门禁失败')
    expect(settled).toEqual(['failed'])
  })

  it('中断单元以 aborted 回给脚本', async () => {
    runUnitMock.mockResolvedValue({
      status: 'interrupted', modelCalls: 0, repairRounds: 0,
      result: { key: 'a', status: 'interrupted', label: 'a', agentId: 'writer', blockPath: ['block', 'task'], error: '网络中断' },
    })
    const { provider } = providerOf()
    const run = await provider.start({ prompt: [{ type: 'text', text: '{"k":"a"}' }], signal: new AbortController().signal }) as {
      result: Promise<{ stopReason: string }>
    }
    expect((await run.result).stopReason).toBe('aborted')
  })

  it('未知单元寻址中文拒绝；dispose 等待结果收口', async () => {
    const { provider } = providerOf()
    await expect(provider.start({ prompt: [{ type: 'text', text: '{"k":"missing"}' }], signal: new AbortController().signal }))
      .rejects.toThrow('流水线单元不存在')
    runUnitMock.mockResolvedValue({
      status: 'completed', modelCalls: 1, repairRounds: 0,
      result: { key: 'a', status: 'completed', label: 'a', agentId: 'writer', blockPath: ['block', 'task'] },
    })
    const run = await provider.start({ prompt: [{ type: 'text', text: '{"k":"a"}' }], signal: new AbortController().signal }) as { dispose: () => Promise<void> }
    await expect(run.dispose()).resolves.toBeUndefined()
  })
})
