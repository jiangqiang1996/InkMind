// 流水线 → 官方 workflow 脚本编译器（编排语义的唯一转换点）。
//
// 设计口径（对应仓库根 AGENTS.md §3.5 的「执行引擎 = 官方 workflow 工具栈」）：
//   - 单元（task/loop item 展开后的最小执行体）→ 脚本里一次 `agent(envelope, opts)` 调用；
//   - 依赖边 → 分层拓扑：同层单元互不依赖，用 `parallel()` 并发；层间用 `await` 保序；
//   - 循环的工作集/邻项 → 编译期已展开进单元（item/siblings），脚本不再感知循环；
//   - 失败记账（单元失败不阻断后续） / 指纹复用 / 限流退避 → 宿主侧（unit-agent-provider 与 engine），
//     脚本只表达「谁先谁后、谁与谁并行」，不承载任何产品策略。
//
// envelope 约定（provider 解析）：`{"k":<unitKey>}`。provider 持有整份编译计划，
// 单元目标、代理身份、邻项、依赖读取全部在宿主持有的上下文里现算——脚本里不传递
// 任何提示词正文（提示词可能很长，且其装配依赖宿主文件现读，放脚本里既跑不动也跑不准）。
import type { PipelineUnitPlan, PipelineUnitPlanSet } from '../../shared/types/pipeline.js'
import { C } from '../../shared/app-config.js'
import { taskLabelOf } from '../../shared/pipeline/plan.js'

/** 官方 workflow 工具的 meta 块（工具侧强校验：name/description 必填；phases 是对象数组，
 *  与实际 `phase()` 调用只做展示层关联，不参与执行语义） */
interface WorkflowMeta {
  name: string
  description: string
  whenToUse?: string
  phases?: Array<{ title: string; detail?: string; provider?: string; model?: string }>
}

interface CompiledWorkflowScript {
  meta: WorkflowMeta
  /** 脚本正文（纯 JS；顶层 await；以 return JSON 值收尾） */
  script: string
  /** 层数（并行批次）：1 = 完全串行 */
  levels: number
  /** 参与并发的单元数（levels > 1 时同层单元的总数峰值） */
  maxParallelWidth: number
}

/** 依赖分层（Kahn 层序）：同层单元入边全部落在更浅层，层内可并行。
 *  环在编译期已被 compilePlan 拒绝，这里仍以保守截断防呆（残余单元按依赖顺序追加到末层）。 */
function levelsOf(plan: PipelineUnitPlanSet): PipelineUnitPlan[][] {
  const depth = new Map<string, number>()
  const byKey = new Map(plan.units.map(unit => [unit.key, unit]))
  const upstreams = new Map<string, string[]>(plan.units.map(unit => [unit.key, []]))
  for (const [from, to] of plan.edges) {
    if (!byKey.has(from) || !byKey.has(to)) continue
    upstreams.get(to)!.push(from)
  }
  const resolve = (key: string, seen: Set<string>): number => {
    const cached = depth.get(key)
    if (cached !== undefined) return cached
    if (seen.has(key)) return 0 // 防呆：理论不可达（编译期已拒环）
    seen.add(key)
    let value = 0
    for (const up of upstreams.get(key) ?? []) value = Math.max(value, resolve(up, seen) + 1)
    seen.delete(key)
    depth.set(key, value)
    return value
  }
  const levels: PipelineUnitPlan[][] = []
  for (const unit of plan.units) {
    const level = resolve(unit.key, new Set())
    while (levels.length <= level) levels.push([])
    levels[level].push(unit)
  }
  return levels.filter(level => level.length > 0)
}

/** JS 字符串字面量（单元键进 envelope JSON；键形态受 kebab/路径字符约束，仍走 JSON 双保险） */
function jsonString(value: string): string {
  return JSON.stringify(value)
}

/**
 * 把编译计划转成官方 workflow 脚本。
 *
 * 生成形态（以「两章并行 → 汇总」为例）：
 *   const r = {}
 *   r['写章::0001'] = await agent('{"k":"写章::0001"}', { label: '0001-开端' })
 *   await parallel([
 *     () => agent('{"k":"写章::0002"}', { label: '0002-发展' }),
 *     () => agent('{"k":"写章::0003"}', { label: '0003-高潮' }),
 *   ]).then(v => { r['写章::0002'] = v[0]; r['写章::0003'] = v[1] })
 *   return { units: Object.keys(r).length }
 *
 * 单元产出不回传脚本语义（依赖注入由 provider 按 envelope 现算），results 仅作运行计数与
 * 失败传播：任一 agent() 拒绝即整轮收口（中止/暂停经 stopReason=aborted 收口；普通单元失败由宿主
 * 记账为 failed 并继续，不取消整轮）。
 */
export function compileWorkflowScript(
  plan: PipelineUnitPlanSet,
  pipelineName: string,
): CompiledWorkflowScript {
  const levels = levelsOf(plan)
  let maxParallelWidth = 0
  const lines: string[] = [
    '// 本脚本由 InkMind 流水线编译器生成（pipeline/workflow-script.ts），请勿手改。',
    '// 语义：分层并行执行；agent() 的 provider 由宿主注册，负责把单元派发给对应代理会话。',
    'const results = {}',
  ]
  for (const [index, level] of levels.entries()) {
    lines.push(`phase(${jsonString(`第 ${index + 1} 层（${level.length} 个单元）`)})`)
    // 并行宽度：官方 parallel() 会把整层一次性起跑，并发度只由 provider 闸兜底；在脚本层切批
    // 才能兑现作者在循环上声明的 concurrency。按「宽度上限的来源循环」（maxParallelLoopKey，
    // 编译期标记）分桶：每个循环独占自己的轮次序列，不跨循环并轮——按宽度值分桶会把
    // 「同宽度不同循环」的批次并入同一轮（两个 concurrency=2 的循环同层编出宽度 4 的批），
    // 单个循环的实际宽度超过声明值。未声明上限的并行分支保持同时起跑，不被压窄。
    const uncapped = level.filter(unit => typeof unit.maxParallel !== 'number')
    const cappedLoops = new Map<string, typeof level>()
    for (const unit of level) {
      if (typeof unit.maxParallel !== 'number' || unit.maxParallelLoopKey === undefined) continue
      cappedLoops.set(unit.maxParallelLoopKey, [...(cappedLoops.get(unit.maxParallelLoopKey) ?? []), unit])
    }
    const rounds: Array<typeof level> = []
    if (uncapped.length > 0) rounds.push(uncapped)
    for (const units of cappedLoops.values()) {
      const width = Math.max(1, units[0]!.maxParallel as number)
      for (let start = 0; start < units.length; start += width) {
        rounds.push(units.slice(start, start + width))
      }
    }
    for (const batch of rounds) {
      if (batch.length === 0) continue
      maxParallelWidth = Math.max(maxParallelWidth, batch.length)
      if (batch.length === 1) {
        const unit = batch[0]
        lines.push(`results[${jsonString(unit.key)}] = await agent(${jsonString(JSON.stringify({ k: unit.key }))}, ${agentOptions(unit)})`)
        continue
      }
      lines.push('await parallel([')
      for (const unit of batch) {
        lines.push(`  () => agent(${jsonString(JSON.stringify({ k: unit.key }))}, ${agentOptions(unit)}),`)
      }
      lines.push(']).then(values => {')
      for (const [position, unit] of batch.entries()) {
        lines.push(`  results[${jsonString(unit.key)}] = values[${position}]`)
      }
      lines.push('})')
    }
  }
  lines.push('return { units: Object.keys(results).length }')
  return {
    meta: {
      name: pipelineName,
      description: `流水线「${pipelineName}」：${plan.units.length} 个单元、${levels.length} 个并行层`,
      whenToUse: '由宿主流水线运行器驱动，不面向模型自由调用',
    },
    script: lines.join('\n'),
    levels: levels.length,
    maxParallelWidth,
  }
}

/** agent() 选项：label 供运行面板定位。
 *  注意 `provider` 在官方 `agent()` 选项里是**模型供应商**（映射到子代理的 agentOptions.provider），
 *  不是子代理提供方；把 `inkmind-pipeline` 写进这里会让官方桥去找同名模型供应商并直接失败。
 *  子代理提供方只能经 WorkflowStartRequest.subagentProvider（整轮级）指定，见 engine.runViaWorkflow。 */
function agentOptions(unit: PipelineUnitPlan): string {
  const label = unit.item?.label ?? taskLabelOf(unit.task)
  return JSON.stringify({ label })
}

/** 宿主注册的子代理提供方名（workflow 引擎按名解析；与 unit-agent-provider 的注册名一致） */
export const PIPELINE_SUBAGENT_PROVIDER = 'inkmind-pipeline'

/**
 * 运行级子代理提供方名：官方注册表按名索引，重名注册直接抛 DUPLICATE_PROVIDER。
 * 多本小说的流水线可以并发（引擎只按小说互斥），故提供方名必须带 runId；
 * 同一轮运行的所有 agent() 都经这个唯一名字派发。
 */
export function pipelineProviderName(runId: string): string {
  return `${PIPELINE_SUBAGENT_PROVIDER}:${runId}`
}

/** 引擎侧上限（与 constants dsh.workflow 同源，编译期用于把超额计划在入口拒绝） */
export function workflowAgentCeiling(): number {
  return C().dsh.workflow.maxTotalAgents
}
