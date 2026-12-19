// 渲染层纯逻辑：状态元数据、时长格式化、运行输入预填、区块树编辑操作、草稿校验
import { describe, expect, it } from 'vitest'
import {
  formatRunClock,
  historyTime,
  isActiveRunStatus,
  isTerminalRunStatus,
  pipelineRunMeta,
  pipelineUnitMeta,
  prefillRunInput,
  timelineType,
} from '../../../../src/renderer/utils/pipeline-meta.js'
import {
  draftBlockId,
  isValidBlockId,
  locateBlock,
  moveBlock,
  newGroupBlock,
  newLoopBlock,
  newTaskBlock,
  patchBlock,
  removeBlock,
  replaceChildrenOf,
  takenBlockIds,
  toggleBlockEnabled,
  validateBlockDraft,
} from '../../../../src/renderer/utils/block-tree-editor.js'
import { C } from '../../../../src/shared/app-config.js'
import type { PipelineBlock, PipelineRunStatus, PipelineUnitStatus } from '../../../../src/shared/types/pipeline.js'

const ui = C().pipeline.ui

describe('状态元数据', () => {
  const statuses: PipelineUnitStatus[] = [
    'pending', 'running', 'satisfied', 'completed',
    'failed', 'skipped', 'interrupted',
  ]

  it('每个单元状态都有中文标签（不落裸英文枚举）', () => {
    for (const status of statuses) {
      const meta = pipelineUnitMeta(status)
      expect(meta.label.length).toBeGreaterThan(0)
      expect(Object.values(ui)).toContain(meta.label)
      expect(meta.label).not.toBe(status)
    }
  })

  it('达成与失败是两种色，复用达成，中断与跳过不是成功色', () => {
    expect(pipelineUnitMeta('completed').type).toBe('success')
    expect(pipelineUnitMeta('satisfied').type).toBe('success')
    expect(pipelineUnitMeta('failed').type).toBe('error')
    expect(pipelineUnitMeta('interrupted').type).not.toBe('success')
    expect(pipelineUnitMeta('skipped').type).not.toBe('success')
  })

  it('时间线节点色与单元状态同源', () => {
    for (const status of statuses) expect(timelineType(status)).toBe(pipelineUnitMeta(status).type)
  })

  it('运行状态各态都有中文标签', () => {
    for (const status of ['pending', 'running', 'paused', 'completed', 'completed_with_warnings', 'partial', 'failed', 'aborted', 'deadline'] as const) {
      const meta = pipelineRunMeta(status)
      expect(Object.values(ui)).toContain(meta.label)
    }
  })
})

describe('运行态判定', () => {
  it('终态含成功、部分完成、失败、中止与预算截止', () => {
    expect((['completed', 'completed_with_warnings', 'partial', 'failed', 'aborted', 'deadline'] as PipelineRunStatus[]).every(isTerminalRunStatus)).toBe(true)
    expect((['pending', 'running', 'paused'] as PipelineRunStatus[]).some(isTerminalRunStatus)).toBe(false)
  })

  it('活动两态（pending 属活动：受理后先落 pending 记录）', () => {
    expect((['pending', 'running'] as PipelineRunStatus[]).every(isActiveRunStatus)).toBe(true)
    expect((['paused', 'completed', 'completed_with_warnings', 'partial', 'failed', 'aborted', 'deadline'] as PipelineRunStatus[]).some(isActiveRunStatus)).toBe(false)
  })
})

describe('formatRunClock', () => {
  it('不足一分按秒', () => {
    expect(formatRunClock(3)).toBe('00分03秒')
    expect(formatRunClock(59)).toBe('00分59秒')
  })

  it('超过一分带分位', () => {
    expect(formatRunClock(63)).toBe('01分03秒')
    expect(formatRunClock(3599)).toBe('59分59秒')
  })

  it('超过一小时带小时位', () => {
    expect(formatRunClock(3723)).toBe('1小时02分03秒')
  })

  it('负数与小数向下取整到 0', () => {
    expect(formatRunClock(-5)).toBe('00分00秒')
    expect(formatRunClock(1.9)).toBe('00分01秒')
  })
})

describe('historyTime', () => {
  it('非法时间串原样返回（不显示 Invalid Date）', () => {
    expect(historyTime('不是时间')).toBe('不是时间')
  })

  it('当年的时间串短于往年（往年附年份）', () => {
    const now = new Date()
    const sameYear = historyTime(new Date(now.getFullYear(), 5, 15, 9, 30).toISOString())
    const otherYear = historyTime(new Date(now.getFullYear() - 1, 5, 15, 9, 30).toISOString())
    expect(sameYear.length).toBeLessThan(otherYear.length)
    expect(otherYear).toContain(String(now.getFullYear() - 1))
  })
})

describe('prefillRunInput', () => {
  it('取最近一次带输入的运行（历史倒序即首个命中）', () => {
    const runs = [
      { pipelineId: 'a', params: { input: '最近' } },
      { pipelineId: 'a', params: { input: '更早' } },
      { pipelineId: 'b', params: { input: '别的书' } },
    ]
    expect(prefillRunInput(runs, 'a')).toBe('最近')
  })

  it('无输入或无历史时返回空串', () => {
    expect(prefillRunInput([{ pipelineId: 'a' }], 'a')).toBe('')
    expect(prefillRunInput([], 'a')).toBe('')
    expect(prefillRunInput([{ pipelineId: 'b', params: { input: 'x' } }], 'a')).toBe('')
  })
})

// ── 区块树编辑 ─────────────────────────────────────────────────────────

const task = (id: string, extra: Record<string, unknown> = {}): PipelineBlock => ({
  kind: 'task', id, goal: '做点事', agentId: 'writer', ...extra,
} as PipelineBlock)
const loop = (id: string, children: PipelineBlock[], extra: Record<string, unknown> = {}): PipelineBlock => ({
  kind: 'loop', id, source: { kind: 'chapters', from: 'outline' }, children, ...extra,
} as PipelineBlock)
const group = (id: string, children: PipelineBlock[]): PipelineBlock => ({
  kind: 'group', id, mode: 'sequence', children,
})

describe('区块 id 与派生子块', () => {
  it('派生 id 不撞已占用集合', () => {
    const taken = new Set(['task-1', 'task-2'])
    expect(draftBlockId('task', taken)).toBe('task-3')
  })

  it('takenBlockIds 含容器与叶子', () => {
    expect([...takenBlockIds([task('a'), group('g', [task('b')])])].sort()).toEqual(['a', 'b', 'g'])
  })

  it('id 形态校验与长度上限', () => {
    expect(isValidBlockId('write-body')).toBe(true)
    expect(isValidBlockId('写章')).toBe(false)
    expect(isValidBlockId('a'.repeat(C().pipeline.blockIdMaxLength + 1))).toBe(false)
  })

  it('新任务块带默认代理与空目标', () => {
    const block = newTaskBlock(new Set(), 'writer') as Extract<PipelineBlock, { kind: 'task' }>
    expect(block.kind).toBe('task')
    expect(block.agentId).toBe('writer')
    expect(block.goal).toBe('')
  })

  it('新循环块出厂即全串行且带一个任务子块（空循环恒空集）', () => {
    const child = newTaskBlock(new Set(), 'writer')
    const block = newLoopBlock(new Set(), child) as Extract<PipelineBlock, { kind: 'loop' }>
    expect(block.concurrency).toBe(1)
    expect(block.children).toHaveLength(1)
  })

  it('新分组块出厂即顺序执行（并发是显式选择）', () => {
    const block = newGroupBlock(new Set(), newTaskBlock(new Set(), 'writer')) as Extract<PipelineBlock, { kind: 'group' }>
    expect(block.mode).toBe('sequence')
  })

  it('嵌套容器新建子块用全树占用表：不得复用其它容器已占用的 id', () => {
    const root: PipelineBlock[] = [
      { kind: 'group', id: 'group-1', mode: 'sequence', children: [{ kind: 'task', id: 'task-1', goal: 'a', agentId: 'writer' }] },
      { kind: 'group', id: 'group-2', mode: 'sequence', children: [{ kind: 'task', id: 'task-2', goal: 'b', agentId: 'writer' }] },
    ]
    // 全树占用表是唯一正确输入：只看 group-2 子树会返回 task-1（与 group-1 撞键，校验拒绝自动保存）
    const taken = takenBlockIds(root)
    const sibling = newTaskBlock(taken, 'writer')
    expect(sibling.id).toBe('task-3')
    expect(taken.has(sibling.id)).toBe(false)
  })
})

describe('树操作', () => {
  const tree = (): PipelineBlock[] => [task('a'), loop('l', [task('b')]), group('g', [task('c')])]

  it('locateBlock 定位顶层与深层', () => {
    const blocks = tree()
    expect(locateBlock(blocks, 'a')?.index).toBe(0)
    expect(locateBlock(blocks, 'b')?.index).toBe(0)
    expect(locateBlock(blocks, '不存在')).toBeNull()
  })

  it('appendInto 已退役：新子块统一经 replaceChildrenOf 回写（顶层与容器同一入口）', () => {
    const loopChildren = (tree().find(node => node.id === 'l') as Extract<PipelineBlock, { kind: 'loop' }>).children
    const withNew = replaceChildrenOf(tree(), 'l', [...loopChildren, task('e')])
    const loopNode = withNew.find(node => node.id === 'l') as Extract<PipelineBlock, { kind: 'loop' }>
    expect(loopNode.children.map(item => item.id)).toEqual(['b', 'e'])
    expect(replaceChildrenOf(tree(), 'g', [task('d')])).toHaveLength(3)
  })

  it('removeBlock 连子树一起删', () => {
    const blocks = removeBlock(tree(), 'g')
    expect(blocks.map(item => item.id)).toEqual(['a', 'l'])
    expect(removeBlock(blocks, '不存在')).toHaveLength(2)
  })

  it('容器最后一个子区块不可删除，根级唯一区块仍可删成空树', () => {
    const nested = [group('g', [task('only')])]
    expect(removeBlock(nested, 'only')).toEqual(nested)
    expect(removeBlock(nested, 'g')).toEqual([])
    expect(validateBlockDraft([{ kind: 'group', id: 'empty', mode: 'sequence', children: [] }], '流水线')).toContain('至少需要一个子区块')
  })

  it('moveBlock 同级换位，越界原样返回', () => {
    const blocks = tree()
    expect(moveBlock(blocks, 'a', 1).map(item => item.id)).toEqual(['l', 'a', 'g'])
    expect(moveBlock(blocks, 'a', -1).map(item => item.id)).toEqual(['a', 'l', 'g'])
    expect(moveBlock(blocks, 'g', 1).map(item => item.id)).toEqual(['a', 'l', 'g'])
  })

  it('深层块换位不动父容器顺序', () => {
    const blocks = [group('g1', [task('x'), task('y')]), group('g2', [task('z')])]
    const moved = moveBlock(blocks, 'x', 1)
    expect(moved.map(item => item.id)).toEqual(['g1', 'g2'])
    expect((moved[0] as Extract<PipelineBlock, { kind: 'group' }>).children.map(item => item.id)).toEqual(['y', 'x'])
  })

  it('patchBlock 字段级 patch 且不改未指定字段', () => {
    const patched = patchBlock(tree(), 'a', { goal: '新目标' }) as PipelineBlock[]
    expect((patched[0] as Extract<PipelineBlock, { kind: 'task' }>).goal).toBe('新目标')
    expect((patched[0] as Extract<PipelineBlock, { kind: 'task' }>).agentId).toBe('writer')
  })

  it('patchBlock 能改容器字段', () => {
    const patched = patchBlock(tree(), 'l', { concurrency: 4 }) as PipelineBlock[]
    expect((patched[1] as Extract<PipelineBlock, { kind: 'loop' }>).concurrency).toBe(4)
  })

  it('toggleBlockEnabled 三形态同一入口', () => {
    const disabled = toggleBlockEnabled(tree(), 'a', false) as PipelineBlock[]
    expect((disabled[0] as Extract<PipelineBlock, { kind: 'task' }>).enabled).toBe(false)
    expect(toggleBlockEnabled(disabled, 'a', true)[0].enabled).toBe(true)
  })

  it('replaceChildrenOf 回写子级，父节点 id 不存在时原样返回', () => {
    const blocks = tree()
    const replaced = replaceChildrenOf(blocks, 'g', [task('d')]) as PipelineBlock[]
    expect((replaced[2] as Extract<PipelineBlock, { kind: 'group' }>).children.map(item => item.id)).toEqual(['d'])
    expect(replaceChildrenOf(blocks, '不存在', [])).toHaveLength(3)
  })

  it('操作不改动入参（不可变）', () => {
    const blocks = tree()
    const snapshot = JSON.stringify(blocks)
    removeBlock(blocks, 'a')
    moveBlock(blocks, 'a', 1)
    patchBlock(blocks, 'a', { goal: 'x' })
    replaceChildrenOf(blocks, 'l', [])
    expect(JSON.stringify(blocks)).toBe(snapshot)
  })
})

describe('草稿校验', () => {
  it('空树默认拒绝，allowEmpty 放行（流水线与模板都从零编排）', () => {
    expect(validateBlockDraft([], '流水线')).toBe('流水线至少需要一个区块')
    expect(validateBlockDraft([], '流水线', { allowEmpty: true })).toBeNull()
  })

  it('模板允许零区块（空白骨架），流水线同样允许（从零编排的中间态）', () => {
    expect(validateBlockDraft([], '模板', { allowEmpty: true })).toBeNull()
    expect(validateBlockDraft([], '模板')).toBe('模板至少需要一个区块')
  })

  it('区块数超上限即拒绝', () => {
    const many = Array.from({ length: C().pipeline.blocksMaxLength + 1 }, (_, index) => task(`t${index}`))
    expect(validateBlockDraft(many, '模板')).toMatch(/不能超过/)
  })

  it('id 非法或重复即拒绝并点名', () => {
    expect(validateBlockDraft([task('带空格')], '模板')).toMatch(/ID 无效/)
    expect(validateBlockDraft([task('a'), task('a')], '模板')).toMatch(/ID 不可重复/)
  })

  it('嵌套深度超限即拒绝', () => {
    let deep: PipelineBlock[] = [task('leaf')]
    for (let index = 0; index < C().pipeline.blockMaxDepth + 2; index += 1) deep = [group(`g${index}`, deep)]
    expect(validateBlockDraft(deep, '模板')).toMatch(/嵌套深度/)
  })

  it('目标为空或未选代理即拒绝并点名任务', () => {
    expect(validateBlockDraft([task('a', { goal: '  ' })], '流水线')).toBe('流水线任务「正文创作代理」的目标不能为空')
    expect(validateBlockDraft([task('a', { agentId: '' })], '流水线')).toMatch(/未选代理/)
  })

  it('停用区块仍参与校验（作者可再启用，不留死定义）', () => {
    expect(validateBlockDraft([task('a', { enabled: false, goal: '' })], '流水线')).toMatch(/目标不能为空/)
  })

  it('合法草稿通过', () => {
    expect(validateBlockDraft([task('a'), loop('l', [task('b')])], '流水线')).toBeNull()
  })
})