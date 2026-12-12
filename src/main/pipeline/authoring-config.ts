import { C, compiledRegex } from '../../shared/app-config.js'
import type { PipelineAuthoringConfig, PipelineAuthoringPhase, PipelineBlock, PipelineLoopBlock, PipelineTaskBlock } from '../../shared/types/pipeline.js'
import { requireString } from '../ipc/validation.js'

const PHASES: Record<PipelineAuthoringPhase, true> = {
  worldview: true,
  characters: true,
  outline: true,
  body: true,
  review: true,
  publish: true,
}

function requireId(value: unknown, label: string): string {
  const id = requireString(value, label, C().pipeline.blockIdMaxLength)
  if (!compiledRegex(C().validation.blockIdPattern).test(id)) throw new Error(label)
  return id
}

function requireAgent(value: unknown, label: string): string {
  const id = requireString(value, label, C().pipeline.agentIdMaxLength)
  if (!compiledRegex(C().customAgent.idPattern).test(id)) throw new Error(label)
  return id
}

function requirePositiveInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > C().pipeline.unitCountMax) throw new Error(label)
  return value
}

function collectTasks(blocks: readonly PipelineBlock[], out = new Map<string, PipelineTaskBlock>()): Map<string, PipelineTaskBlock> {
  for (const block of blocks) {
    if (block.enabled === false) continue
    if (block.kind === 'task') out.set(block.id, block)
    else collectTasks(block.children, out)
  }
  return out
}

function collectBlockIds(blocks: readonly PipelineBlock[], out = new Set<string>()): Set<string> {
  for (const block of blocks) {
    if (block.enabled === false) continue
    out.add(block.id)
    if (block.kind !== 'task') collectBlockIds(block.children, out)
  }
  return out
}

function findBlock(blocks: readonly PipelineBlock[], id: string): PipelineBlock | undefined {
  for (const block of blocks) {
    if (block.id === id) return block
    if (block.kind !== 'task') {
      const found = findBlock(block.children, id)
      if (found) return found
    }
  }
  return undefined
}

function collectLoops(blocks: readonly PipelineBlock[], out: PipelineLoopBlock[] = []): PipelineLoopBlock[] {
  for (const block of blocks) {
    if (block.enabled === false || block.kind === 'task') continue
    if (block.kind === 'loop') out.push(block)
    collectLoops(block.children, out)
  }
  return out
}

export function validateAuthoringConfig(raw: unknown, blocks: readonly PipelineBlock[]): PipelineAuthoringConfig | undefined {
  if (raw === undefined) return undefined
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('自动创作配置无效')
  const record = raw as Record<string, unknown>
  if (record.version !== 1 || record.mode !== 'continuous') throw new Error('自动创作配置版本或模式无效')
  const assessmentBlockId = requireId(record.assessmentBlockId, '自动创作评估区块 ID 无效')
  const completionBlockId = requireId(record.completionBlockId, '自动创作完成核验区块 ID 无效')
  if (assessmentBlockId === completionBlockId) throw new Error('自动创作评估与完成核验必须是不同区块')
  const assessmentAgentId = requireAgent(record.assessmentAgentId, '自动创作评估代理无效')
  const completionAgentId = requireAgent(record.completionAgentId, '自动创作完成核验代理无效')
  if (!Array.isArray(record.stages) || record.stages.length !== Object.keys(PHASES).length) throw new Error('自动创作必须配置六个阶段')
  const tasks = collectTasks(blocks)
  const blockIds = collectBlockIds(blocks)
  const reserved = new Set<string>([assessmentBlockId, completionBlockId])
  const seenPhases = new Set<PipelineAuthoringPhase>()
  const seenBlocks = new Set<string>()
  const stages = record.stages.map((value): PipelineAuthoringConfig['stages'][number] => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('自动创作阶段配置无效')
    const stage = value as Record<string, unknown>
    if (typeof stage.phase !== 'string' || !Object.hasOwn(PHASES, stage.phase)) throw new Error('自动创作阶段无效')
    const phase = stage.phase as PipelineAuthoringPhase
    if (seenPhases.has(phase)) throw new Error(`自动创作阶段重复：${phase}`)
    seenPhases.add(phase)
    if (!Array.isArray(stage.blockIds) || stage.blockIds.length === 0 || stage.blockIds.length > C().pipeline.blocksMaxLength) throw new Error('自动创作阶段区块无效')
    const stageBlockIds = stage.blockIds.map((id): string => {
      const blockId = requireId(id, '自动创作阶段区块 ID 无效')
      if (!blockIds.has(blockId)) throw new Error(`自动创作阶段区块无效或重复：${blockId}`)
      const stageBlock = findBlock(blocks, blockId)!
      const subtree = collectBlockIds([stageBlock])
      if (seenBlocks.has(blockId) || [...subtree].some(id => reserved.has(id) || seenBlocks.has(id))) throw new Error(`自动创作阶段区块与回执或其它阶段重叠：${blockId}`)
      if (collectLoops([stageBlock]).some(loop => loop.select?.limit === 0)) throw new Error('自动创作阶段批量不能为 0')
      for (const id of subtree) seenBlocks.add(id)
      return blockId
    })
    return { phase, blockIds: stageBlockIds, batchSize: requirePositiveInt(stage.batchSize, '自动创作阶段批量无效') }
  })
  for (const [id, agentId] of [[assessmentBlockId, assessmentAgentId], [completionBlockId, completionAgentId]] as const) {
    const task = tasks.get(id)
    if (!task || task.mode !== 'readonly' || task.agentId !== agentId) throw new Error(`自动创作回执区块必须是匹配代理的只读任务：${id}`)
  }
  return {
    version: 1,
    mode: 'continuous',
    assessmentBlockId,
    assessmentAgentId,
    completionBlockId,
    completionAgentId,
    stages,
    maxGenerations: requirePositiveInt(record.maxGenerations, '自动创作代次上限无效'),
    noProgressLimit: requirePositiveInt(record.noProgressLimit, '自动创作无进展上限无效'),
  }
}
