// 区块树编辑器的纯逻辑（增删改移 + 草稿校验 + 派生子块）
//
// 渲染层组件只取事件字段并落地，全部形态规则落在本文件：
//   - 区块 id 程序生成（界面不暴露）且必须全树唯一（单元键由它派生，重复会让单元键碰撞）
//   - 子块数量 / 树深度上限取自 constants
//   - 移动语义是「同级换位」：父容器不变，序列语义不变
//   - 禁用区块保留在树里（作者可再启用），删除是真删
//
// 校验入口 `validateBlockDraft` 同时服务流水线编辑器与模板编辑器（两者同一份区块树形态）。

import { C, compiledRegex } from '@shared/app-config'
import type {
  PipelineBlock,
  PipelineGroupBlock,
  PipelineLoopBlock,
  PipelineTaskBlock,
} from '@shared/types/pipeline'
import { blockTreeDepth, collectBlocks, collectTasks, taskLabelOf } from '@shared/pipeline/plan'

/** 区块字段级 patch（kind / id / children 不参与编辑；三种形态各自只给自身字段） */
export type BlockFieldPatch =
  | Partial<Omit<PipelineTaskBlock, 'kind' | 'id'>>
  | Partial<Omit<PipelineLoopBlock, 'kind' | 'id' | 'children'>>
  | Partial<Omit<PipelineGroupBlock, 'kind' | 'id' | 'children'>>

/** 区块 id 形态校验（与主进程 definition-store 同源正则与长度上限） */
export function isValidBlockId(value: string): boolean {
  return compiledRegex(C().validation.blockIdPattern).test(value) && value.length <= C().pipeline.blockIdMaxLength
}

/** 新区块 id：由前缀 + 递增序号派生（界面不暴露，重复时由校验拦截） */
export function draftBlockId(prefix: string, taken: ReadonlySet<string>): string {
  const pattern = compiledRegex(C().validation.blockIdPattern)
  const pool = C().pipeline.blockIdFallbackPool
  for (let index = 1; index <= pool; index += 1) {
    const candidate = `${prefix}-${index}`
    if (pattern.test(candidate) && !taken.has(candidate)) return candidate
  }
  // 序号池被占满（同一前缀下 pool 个区块全在树上）才走时间戳回落：构造上可达，
  // 故按真实可达路径写用例，不用 v8 覆盖提示遮蔽
  return `${prefix}-${Date.now()}`
}

/** 全树区块 id 集合（新建时的占用表） */
export function takenBlockIds(blocks: readonly PipelineBlock[]): Set<string> {
  return new Set(collectBlocks(blocks).map(block => block.id))
}

/** 定位一个区块及其父容器（不可达返回 null） */
export function locateBlock(
  blocks: readonly PipelineBlock[],
  id: string,
): { parent: PipelineBlock[]; index: number } | null {
  for (let index = 0; index < blocks.length; index += 1) {
    if (blocks[index].id === id) return { parent: blocks as PipelineBlock[], index }
    const child = blocks[index]
    if (child.kind === 'task') continue
    const found = locateBlock(child.children, id)
    if (found) return found
  }
  return null
}

/** 不可变删除（连同子树） */
export function removeBlock(blocks: readonly PipelineBlock[], id: string): PipelineBlock[] {
  const located = locateBlock(blocks, id)
  if (!located) return [...blocks]
  // 根级允许删成空树；容器子级必须非空，否则宿主保存/编译必然拒绝。
  if (located.parent !== blocks && located.parent.length === 1) return [...blocks]
  return blocks
    .filter(block => block.id !== id)
    .map(block => (block.kind === 'task' ? block : { ...block, children: removeBlock(block.children, id) }))
}

/** 同级换位（越界时原样返回，调用方据此禁用上移/下移钮） */
export function moveBlock(blocks: readonly PipelineBlock[], id: string, offset: -1 | 1): PipelineBlock[] {
  const located = locateBlock(blocks, id)
  if (!located) return [...blocks]
  const target = located.index + offset
  if (target < 0 || target >= located.parent.length) return [...blocks]
  const next = [...located.parent]
  const [moved] = next.splice(located.index, 1)
  next.splice(target, 0, moved)
  return replaceChildren(blocks, located.parent, next)
}

/** 替换某个容器数组的内容（沿父链回写，保持其余节点引用不变） */
function replaceChildren(
  blocks: readonly PipelineBlock[],
  target: readonly PipelineBlock[],
  next: PipelineBlock[],
): PipelineBlock[] {
  if (blocks === target) return next
  return blocks.map(block => (block.kind === 'task'
    ? block
    : { ...block, children: replaceChildren(block.children, target, next) }))
}

/** 字段级 patch（不传字段即保持原样；按目标区块形态给对应字段） */
export function patchBlock(blocks: readonly PipelineBlock[], id: string, patch: BlockFieldPatch): PipelineBlock[] {
  return blocks.map(block => {
    if (block.id === id) return { ...block, ...patch } as PipelineBlock
    if (block.kind === 'task') return block
    return { ...block, children: patchBlock(block.children, id, patch) }
  })
}

/** 切换启用标记（task / loop / group 三种形态同一入口） */
export function toggleBlockEnabled(blocks: readonly PipelineBlock[], id: string, enabled: boolean): PipelineBlock[] {
  return blocks.map(block => {
    if (block.id === id) return { ...block, enabled } as PipelineBlock
    if (block.kind === 'task') return block
    return { ...block, children: toggleBlockEnabled(block.children, id, enabled) }
  })
}

/** 新任务区块（出厂骨架：目标与产出留空，代理取调用方给的缺省，作者补齐）。
 *  taken 必须是**整棵树**的 id 集合（不是当前容器子树）：嵌套容器各持一份子树集合时，
 *  深层新建会复用顶层已占用的 id，落盘校验随即以「区块 ID 不可重复」拒绝每一次自动保存。 */
export function newTaskBlock(taken: ReadonlySet<string>, agentId: string): PipelineTaskBlock {
  return {
    kind: 'task',
    id: draftBlockId('task', taken),
    goal: '',
    agentId,
  }
}

/** 新循环区块（默认 concurrency=1：相邻项成链，即逐章滚动续写） */
export function newLoopBlock(taken: ReadonlySet<string>, child: PipelineTaskBlock): PipelineLoopBlock {
  return {
    kind: 'loop',
    id: draftBlockId('loop', taken),
    source: { kind: 'chapters', from: 'outline' },
    concurrency: 1,
    children: [child],
  }
}

/** 新分组区块（默认顺序：并行是显式选择，默认顺序避免作者误把依赖改成并发） */
export function newGroupBlock(taken: ReadonlySet<string>, child: PipelineBlock): PipelineGroupBlock {
  return {
    kind: 'group',
    id: draftBlockId('group', taken),
    mode: 'sequence',
    children: [child],
  }
}

/** 替换某个容器节点的子级（递归编辑器的子级变更回写；parentId 不存在时原样返回） */
export function replaceChildrenOf(blocks: readonly PipelineBlock[], parentId: string, children: PipelineBlock[]): PipelineBlock[] {
  return blocks.map(node => {
    if (node.id === parentId && node.kind !== 'task') return { ...node, children }
    if (node.kind === 'task') return node
    return { ...node, children: replaceChildrenOf(node.children, parentId, children) }
  })
}

/**
 * 草稿校验（流水线编辑器与模板编辑器共用）：返回中文原因，null = 通过。
 * 校验面只覆盖「宿主会硬拒绝」的项目，编排语义的深度判定交编译期（干跑预览会给具体原因）。
 * allowEmpty 与宿主 definition-store.validatePipelineBlocks 的选项同源：空区块树是合法的
 * 「还没编排」中间态——流水线与模板都允许（流水线从零编排、空白骨架模板都依赖这一形态）；
 * 空树跑不出单元，运行期由编译器以「流水线没有启用的区块」硬拒绝。
 */
export function validateBlockDraft(blocks: readonly PipelineBlock[], subject: string, options: { allowEmpty?: boolean } = {}): string | null {
  if (blocks.length === 0) return options.allowEmpty ? null : `${subject}至少需要一个区块`
  if (blocks.length > C().pipeline.blocksMaxLength) return `${subject}区块不能超过 ${C().pipeline.blocksMaxLength} 个`
  const all = collectBlocks(blocks)
  const ids = new Set<string>()
  for (const block of all) {
    if (block.kind !== 'task' && block.children.length === 0) return `${subject}容器「${block.id}」至少需要一个子区块`
    if (!isValidBlockId(block.id)) return `${subject}区块 ID 无效：${block.id}`
    if (ids.has(block.id)) return `${subject}区块 ID 不可重复：${block.id}`
    ids.add(block.id)
  }
  const depth = blockTreeDepth(blocks)
  if (depth > C().pipeline.blockMaxDepth) return `${subject}区块嵌套深度 ${depth} 超过上限 ${C().pipeline.blockMaxDepth}`
  for (const task of collectTasks(blocks)) {
    if (!task.goal.trim()) return `${subject}任务「${taskLabelOf(task)}」的目标不能为空`
    if (!task.agentId) return `${subject}任务「${taskLabelOf(task)}」未选代理`
  }
  return null
}
