import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  PipelineAuthoringDefinition,
  PipelineAuthoringPhase,
  PipelineBlock,
  PipelineUnitPlan,
  PipelineUnitResult,
} from '../../../src/shared/types/pipeline.js'
import { C, setAppConstants } from '../../../src/shared/app-config.js'
import { assembleBody } from '../../../src/shared/body-format.js'
import { authoringPlanner } from '../../../src/main/pipeline/authoring.js'

vi.mock('../../../src/main/settings/runtime-settings.js', () => ({
  getChapterWordsSetting: async () => '1-3000',
}))

const phases: PipelineAuthoringPhase[] = ['worldview', 'characters', 'outline', 'body', 'review', 'publish']

function definition(): PipelineAuthoringDefinition {
  const blocks: PipelineBlock[] = [
    { kind: 'task', id: 'worldview', agentId: 'worldview', goal: '补世界观', writes: ['设计/世界观/核心.md'] },
    { kind: 'task', id: 'characters', agentId: 'character', goal: '补角色', writes: ['设计/角色设计/00-角色索引.md', '设计/角色设计/'] },
    {
      kind: 'group', id: 'outline', mode: 'sequence', children: [
        { kind: 'task', id: 'main', agentId: 'outline', goal: '补总纲', writes: ['总纲/00-总纲.md'] },
        {
          kind: 'loop', id: 'outline-loop', source: { kind: 'chapters', from: 'outline' }, concurrency: 1,
          children: [{ kind: 'task', id: 'outline-fill', agentId: 'outline', goal: '补章纲', writes: ['章纲/'] }],
        },
      ],
    },
    {
      kind: 'group', id: 'body', mode: 'sequence', children: [{
        kind: 'loop', id: 'body-loop', source: { kind: 'chapters', from: 'outline' }, concurrency: 1,
        children: [
          { kind: 'task', id: 'write', agentId: 'writer', goal: '写正文', writes: ['正文/{{item.name}}.txt'] },
          { kind: 'task', id: 'check', agentId: 'writer', mode: 'readonly', goal: '只读检查' },
        ],
      }],
    },
    { kind: 'task', id: 'review', agentId: 'research', mode: 'readonly', goal: '只读审阅' },
    { kind: 'task', id: 'publish', agentId: 'publish', goal: '发版', writes: ['设计/封面设计/封面提示词.md', '设计/发版介绍/发布资料.md'] },
    { kind: 'task', id: 'assessment', agentId: 'general', mode: 'readonly', goal: '评估' },
    { kind: 'task', id: 'completion', agentId: 'general', mode: 'readonly', goal: '核验完成' },
  ]
  return {
    id: 'auto', novelId: 'n1', name: '自动创作', blocks,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    authoring: {
      version: 1, mode: 'continuous', assessmentBlockId: 'assessment', assessmentAgentId: 'general',
      completionBlockId: 'completion', completionAgentId: 'general',
      stages: phases.map(phase => ({ phase, blockIds: [phase], batchSize: phase === 'body' ? 20 : 2 })),
      maxGenerations: 100, noProgressLimit: 3,
    },
  }
}

function assessment(
  overrides: Partial<Record<PipelineAuthoringPhase, 'complete' | 'partial' | 'missing'>> = {},
  storyComplete = Object.values(overrides).every(status => status === 'complete'),
) {
  return {
    version: 1,
    phases: Object.fromEntries(phases.map(phase => [phase, {
      status: overrides[phase] ?? 'complete', reason: `${phase} disk evidence`,
    }])),
    storyComplete,
    nextAction: storyComplete ? 'finish' : 'continue',
  }
}

async function put(path: string, content: string): Promise<void> {
  await mkdir(dirname(join(cwd, path)), { recursive: true })
  await writeFile(join(cwd, path), content, 'utf-8')
}

async function body(text: string, path = '正文/0001-开端.txt'): Promise<string> {
  return assembleBody(path, text)
}

async function completeStructure(): Promise<void> {
  await put('设计/世界观/核心.md', '世界规则完整。')
  await put('设计/角色设计/00-角色索引.md', '主角：林岚。')
  await put('设计/角色设计/林岚.md', '主角档案完整。')
  await put('总纲/00-总纲.md', '主线与结局完整。')
  await put('章纲/0001-开端.md', '本章事件与结尾完整。')
  await put('正文/0001-开端.txt', await body('文'.repeat(2200)))
  await put('设计/封面设计/封面提示词.md', '可直接生成的封面提示词。')
  await put('设计/发版介绍/发布资料.md', '简介、分类与目标读者完整。')
}

function unitsOf(plan: Awaited<ReturnType<typeof authoringPlanner.prepareAuthoringGeneration>>) {
  return plan.plan.units
}

function bodyUnitCount(plan: Awaited<ReturnType<typeof authoringPlanner.prepareAuthoringGeneration>>): number {
  return plan.plan.units.filter(unit => unit.task.id === 'write').length
}

function result(reportPath: string): PipelineUnitResult {
  return {
    key: 'g1::assessment', status: 'completed', label: '评估', agentId: 'general', blockPath: ['assessment'],
    output: '输出被截断', reportPath,
  }
}

let cwd: string
const agentDir = () => join(cwd, '.inkmind')
const prepare = (priorAssessment?: unknown, priorCompletion?: unknown, generation = 1, def = definition(), params = {}) =>
  authoringPlanner.prepareAuthoringGeneration(def, cwd, agentDir(), params, priorAssessment, priorCompletion, generation)

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-authoring-'))
  await mkdir(agentDir(), { recursive: true })
})

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})

describe('持续创作按磁盘状态规划', () => {
  it('空项目从世界观开始，已有一半设定时仍补完而非跳阶段', async () => {
    expect((await prepare()).selectedStages).toEqual(['worldview'])
    await put('设计/世界观/核心.md', '只写了时代，尚未写力量规则。')
    const next = await prepare(assessment({ worldview: 'partial' }, false))
    expect(next.selectedStages).toEqual(['worldview'])
    expect(next.plan.units[0]?.task.goal).toContain('保留已经正确的内容')
  })

  it('角色索引存在但档案缺失时进入角色阶段', async () => {
    await completeStructure()
    await rm(join(cwd, '设计/角色设计/林岚.md'))
    const next = await prepare(assessment({ characters: 'partial' }))
    expect(next.selectedStages).toEqual(['characters'])
  })

  it('只有角色索引时结构不完整，评估声称 complete 也不能跳过角色卡', async () => {
    await completeStructure()
    await rm(join(cwd, '设计/角色设计/林岚.md'))
    const next = await prepare(assessment())
    expect(next.selectedStages).toEqual(['characters'])
  })

  it('停用的固定产物任务不得让结构门禁永远失败', async () => {
    await completeStructure()
    const def = definition()
    const publish = def.blocks.find(block => block.id === 'publish')!
    def.blocks = def.blocks.map(block => block.id === 'publish' ? {
      kind: 'group', id: 'publish', mode: 'sequence', children: [
        publish,
        { kind: 'task', id: 'disabled-publish', agentId: 'publish', goal: '已停用', enabled: false, writes: ['设计/发版介绍/不存在.md'] },
      ],
    } : block)
    const next = await prepare(assessment(), undefined, 1, def)
    expect(next.selectedStages).toEqual(['review'])
  })

  it('自定义阶段声明的角色卡不能被当作索引排除', async () => {
    await completeStructure()
    const def = definition()
    def.blocks[1] = {
      kind: 'task', id: 'characters', agentId: 'character', goal: '补角色',
      writes: ['设计/角色设计/00-角色索引.md', '设计/角色设计/林岚.md'],
    }
    const next = await prepare(assessment(), undefined, 1, def)
    expect(next.selectedStages).toEqual(['review'])
  })

  it('角色索引文件名覆盖层生效，只有覆盖后的索引时仍缺角色卡', async () => {
    const original = C()
    setAppConstants({ ...original, dirNames: { ...original.dirNames, characterIndexFile: '00-人物索引.md' } })
    try {
      await completeStructure()
      await rm(join(cwd, '设计/角色设计/00-角色索引.md'))
      await rm(join(cwd, '设计/角色设计/林岚.md'))
      await put('设计/角色设计/00-人物索引.md', '主角：林岚。')
      const def = definition()
      def.blocks[1] = {
        kind: 'task', id: 'characters', agentId: 'character', goal: '补角色',
        writes: ['设计/角色设计/00-人物索引.md', '设计/角色设计/'],
      }
      const next = await prepare(assessment(), undefined, 1, def)
      expect(next.selectedStages).toEqual(['characters'])
    } finally {
      setAppConstants(original)
    }
  })

  it('发布阶段的全动态产物按 params.input 展开后参与结构判定', async () => {
    await completeStructure()
    const def = definition()
    def.blocks = def.blocks.map(block => block.id === 'publish' ? {
      kind: 'task', id: 'publish', agentId: 'publish', goal: '发版',
      writes: ['设计/发版介绍/{{input}}.md'],
    } : block)
    await put('设计/发版介绍/动态发布.md', '动态发布资料完整。')
    const next = await prepare(assessment(), undefined, 1, def, { input: '动态发布' })
    expect(next.selectedStages).toEqual(['review'])
  })

  it('正文已完整但故事未收束时回到大纲阶段', async () => {
    await completeStructure()
    const next = await prepare(assessment({}, false))
    expect(next.selectedStages).toEqual(['outline'])
  })

  it('正文批次排除合格章节，显式包含缺失与残缺正文，且不受运行 limit 覆盖', async () => {
    await completeStructure()
    await put('章纲/0002-发展.md', '第二章事件完整。')
    await put('章纲/0003-转折.md', '第三章事件完整。')
    await put('正文/0002-发展.txt', '只有半段。')
    const next = await prepare(assessment(), undefined, 1, definition(), { limit: 1, only: 'unsatisfied' })
    expect(next.selectedStages).toEqual(['body'])
    expect(bodyUnitCount(next)).toBe(2)
    expect(next.plan.units.filter(unit => unit.task.id === 'write').map(unit => unit.writes)).toEqual([
      ['正文/0002-发展.txt'], ['正文/0003-转折.txt'],
    ])
    expect(next.plan.units.filter(unit => unit.task.id === 'write').every(unit =>
      unit.item?.path?.startsWith('章纲/') && unit.reads.some(read => read.of === 'writing-context'))).toBe(true)
  })

  it('作者写了显式位置区间时批量缩减只压数量、不改起点（后 N 项 / 第 M 项起）', async () => {
    await put('设计/世界观/核心.md', '已有世界观。')
    for (const label of ['a', 'b', 'c', 'd']) await put(`设计/世界观/工作项/${label}.md`, `设定 ${label}。`)
    const def = definition()
    // 第 3 项起（from=3），批量上限小于剩余项数
    def.blocks[0] = {
      kind: 'loop', id: 'worldview', concurrency: 1,
      source: { kind: 'files', baseDir: '设计/世界观/工作项', match: '*.md' },
      select: { from: 3, limit: 10 },
      children: [{ kind: 'task', id: 'worldview-fill', agentId: 'worldview', goal: '补设定', writes: ['设计/世界观/{{item.name}}.md'] }],
    }
    def.authoring.stages.find(stage => stage.phase === 'worldview')!.batchSize = 2
    const next = await prepare(assessment({ worldview: 'partial' }, false), undefined, 1, def)
    const loop = next.plan.units.filter(unit => unit.task.id === 'worldview-fill')
    // 数量被压到批量 2，但起点保留 from=3（不退回从首项开始）
    expect(loop.map(unit => unit.item?.label)).toEqual(['c', 'd'])
    expect(next.plan.units.every(unit => unit.task.id !== 'worldview-fill' || (unit.item?.placeholders['item.index'] !== '1'))).toBe(true)
  })

  it('只写 select.from 不给 limit 时同样以 batchSize 封顶（不得绕过单代批量上限）', async () => {
    await put('设计/世界观/核心.md', '已有世界观。')
    for (const label of ['a', 'b', 'c', 'd', 'e']) await put(`设计/世界观/工作项/${label}.md`, `设定 ${label}。`)
    const def = definition()
    def.blocks[0] = {
      kind: 'loop', id: 'worldview', concurrency: 1,
      source: { kind: 'files', baseDir: '设计/世界观/工作项', match: '*.md' },
      select: { from: 3 },
      children: [{ kind: 'task', id: 'worldview-fill', agentId: 'worldview', goal: '补设定', writes: ['设计/世界观/{{item.name}}.md'] }],
    }
    def.authoring.stages.find(stage => stage.phase === 'worldview')!.batchSize = 2
    const next = await prepare(assessment({ worldview: 'partial' }, false), undefined, 1, def)
    const loop = next.plan.units.filter(unit => unit.task.id === 'worldview-fill')
    expect(loop.map(unit => unit.item?.label)).toEqual(['c', 'd'])
    expect(next.plan.estimate.unitCount).toBe(next.plan.units.length)
  })

  it('semanticPartial 轮转 items 工作源时清除残留 select.from，已轮转子集不被二次截空', async () => {
    await put('设计/世界观/核心.md', '已有世界观。')
    const def = definition()
    def.blocks[0] = {
      kind: 'loop', id: 'worldview', concurrency: 1,
      source: { kind: 'items', items: ['a', 'b', 'c', 'd'] },
      select: { from: 3 },
      children: [{ kind: 'task', id: 'worldview-fill', agentId: 'worldview', goal: '补设定', writes: ['设计/世界观/{{item.name}}.md'] }],
    }
    def.authoring.stages.find(stage => stage.phase === 'worldview')!.batchSize = 2
    const first = await prepare(assessment({ worldview: 'partial' }, false), undefined, 1, def)
    expect(first.plan.units.filter(unit => unit.task.id === 'worldview-fill').map(unit => unit.item?.label)).toEqual(['a', 'b'])
    const second = await prepare(assessment({ worldview: 'partial' }, false), undefined, 2, def)
    expect(second.plan.units.filter(unit => unit.task.id === 'worldview-fill').map(unit => unit.item?.label)).toEqual(['c', 'd'])
  })

  it('semanticPartial 轮转 chapter-items 工作源同样清除残留 select.from', async () => {
    await put('设计/世界观/核心.md', '已有世界观。')
    const def = definition()
    def.blocks[0] = {
      kind: 'loop', id: 'worldview', concurrency: 1,
      source: {
        kind: 'chapter-items',
        items: [
          { label: '0001-甲', path: '章纲/0001-甲.md' },
          { label: '0002-乙', path: '章纲/0002-乙.md' },
          { label: '0003-丙', path: '章纲/0003-丙.md' },
          { label: '0004-丁', path: '章纲/0004-丁.md' },
        ],
      },
      select: { from: 3, limit: 9 },
      children: [{ kind: 'task', id: 'worldview-fill', agentId: 'worldview', goal: '补设定', writes: ['设计/世界观/{{item.name}}.md'] }],
    }
    def.authoring.stages.find(stage => stage.phase === 'worldview')!.batchSize = 2
    const first = await prepare(assessment({ worldview: 'partial' }, false), undefined, 1, def)
    expect(first.plan.units.filter(unit => unit.task.id === 'worldview-fill').map(unit => unit.item?.label)).toEqual(['0001-甲', '0002-乙'])
    const second = await prepare(assessment({ worldview: 'partial' }, false), undefined, 2, def)
    expect(second.plan.units.filter(unit => unit.task.id === 'worldview-fill').map(unit => unit.item?.label)).toEqual(['0003-丙', '0004-丁'])
  })

  it('semanticPartial 轮转 catalog 工作源并清除残留 select.from', async () => {
    await put('设计/世界观/核心.md', '已有世界观。')
    const def = definition()
    def.blocks[0] = {
      kind: 'loop', id: 'worldview', concurrency: 1,
      source: { kind: 'catalog', key: '设计' },
      select: { from: 3, limit: 9 },
      children: [{ kind: 'task', id: 'worldview-fill', agentId: 'worldview', goal: '补设定', writes: ['设计/{{item.name}}/补写.md'] }],
    }
    def.authoring.stages.find(stage => stage.phase === 'worldview')!.batchSize = 2
    const first = await prepare(assessment({ worldview: 'partial' }, false), undefined, 1, def)
    const firstLabels = first.plan.units.filter(unit => unit.task.id === 'worldview-fill').map(unit => unit.item?.label)
    const second = await prepare(assessment({ worldview: 'partial' }, false), undefined, 2, def)
    const secondLabels = second.plan.units.filter(unit => unit.task.id === 'worldview-fill').map(unit => unit.item?.label)
    expect(firstLabels).toHaveLength(2)
    expect(secondLabels).toHaveLength(2)
    expect([...firstLabels, ...secondLabels].sort()).toEqual(['世界观', '发版介绍', '封面设计', '角色设计'].sort())
    expect(firstLabels).not.toEqual(secondLabels)
  })

  it('semanticPartial 对非轮转工作源保留 kind，并把显式 only=all 改成按磁盘缺失/返工推进', async () => {
    await put('设计/世界观/核心.md', '已有世界观。')
    for (const label of ['a', 'b', 'c']) await put(`设计/世界观/工作项/${label}.md`, `设定 ${label}。`)
    const def = definition()
    def.blocks[0] = {
      kind: 'loop', id: 'worldview', concurrency: 1,
      source: { kind: 'files', baseDir: '设计/世界观/工作项', match: '*.md' },
      select: { only: 'all' },
      children: [{ kind: 'task', id: 'worldview-fill', agentId: 'worldview', goal: '补设定', writes: ['设计/世界观/{{item.name}}.md'] }],
    }
    def.authoring.stages.find(stage => stage.phase === 'worldview')!.batchSize = 2
    const next = await prepare(assessment({ worldview: 'partial' }, false), undefined, 1, def)
    expect(next.plan.units.filter(unit => unit.task.id === 'worldview-fill').map(unit => unit.item?.label)).toEqual(['a', 'b'])
  })

  it('语义修复优先残缺章节，不重写同批结构合格章节', async () => {
    await completeStructure()
    await put('章纲/0002-发展.md', '第二章事件完整。')
    await put('章纲/0003-转折.md', '第三章事件完整。')
    await put('正文/0002-发展.txt', await body('文'.repeat(2200), '正文/0002-发展.txt'))
    await put('正文/0003-转折.txt', '第三章只有半段。')
    const next = await prepare(assessment({ body: 'partial' }), { version: 1, complete: false, unresolved: ['第三章正文截断'] }, 2)
    expect(next.selectedStages).toEqual(['body'])
    expect(next.plan.units.filter(unit => unit.task.id === 'write').map(unit => unit.item?.path)).toEqual(['章纲/0003-转折.md'])
  })

  it.each(['manifest', 'files'] as const)('语义 partial 的 %s 工作源也按代轮转批次', async (kind) => {
    await put('设计/世界观/核心.md', '已有世界观。')
    if (kind === 'manifest') {
      await put('总纲/工作项.md', 'a\nb\nc\nd\n')
    } else {
      for (const label of ['a', 'b', 'c', 'd']) await put(`设计/世界观/工作项/${label}.md`, `设定 ${label}。`)
    }
    const def = definition()
    def.blocks[0] = {
      kind: 'loop', id: 'worldview', concurrency: 1,
      source: kind === 'manifest'
        ? { kind: 'manifest', file: '总纲/工作项.md' }
        : { kind: 'files', baseDir: '设计/世界观/工作项', match: '*.md' },
      children: [{ kind: 'task', id: 'worldview-fill', agentId: 'worldview', goal: '补设定', writes: ['设计/世界观/{{item.name}}.md'] }],
    }
    const first = await prepare(assessment({ worldview: 'partial' }, false), undefined, 1, def)
    expect(first.plan.units.filter(unit => unit.task.id === 'worldview-fill').map(unit => unit.item?.label)).toEqual(['a', 'b'])
    await put('设计/世界观/a.md', '设定 a 已完成。')
    await put('设计/世界观/b.md', '设定 b 已完成。')
    const second = await prepare(assessment({ worldview: 'partial' }, false), undefined, 2, def)
    expect(second.plan.units.filter(unit => unit.task.id === 'worldview-fill').map(unit => unit.item?.label)).toEqual(['c', 'd'])
  })

  it('semanticPartial 的 files 工作源不获得章节域 reads', async () => {
    await put('设计/世界观/核心.md', '已有世界观。')
    for (const label of ['0001-开端', '0002-发展']) await put(`章纲/${label}.md`, '章节事件。')
    const def = definition()
    def.blocks[0] = {
      kind: 'loop', id: 'worldview', concurrency: 1,
      source: { kind: 'files', baseDir: '章纲', match: '*.md' },
      children: [{ kind: 'task', id: 'worldview-fill', agentId: 'worldview', goal: '补设定', writes: ['设计/世界观/{{item.name}}.md'] }],
    }
    const next = await prepare(assessment({ worldview: 'partial' }, false), undefined, 1, def)
    const units = next.plan.units.filter(unit => unit.task.id === 'worldview-fill')
    expect(units).toHaveLength(2)
    expect(units.every(unit => unit.reads.length === 0)).toBe(true)
  })

  it('semanticPartial 的 volumes 工作源保留卷作用域，内层章节不跨卷重复展开', async () => {
    await put('设计/世界观/核心.md', '已有世界观。')
    await put('卷纲/第一卷.md', '第一卷。')
    await put('卷纲/第二卷.md', '第二卷。')
    await put('章纲/第一卷/0001-开端.md', '第一章。')
    await put('章纲/第二卷/0002-发展.md', '第二章。')
    const def = definition()
    def.blocks[0] = {
      kind: 'loop', id: 'worldview', concurrency: 1, source: { kind: 'volumes' }, children: [{
        kind: 'loop', id: 'chapter-loop', concurrency: 1, source: { kind: 'chapters', from: 'outline' },
        children: [{ kind: 'task', id: 'worldview-fill', agentId: 'worldview', goal: '补设定', writes: ['设计/世界观/{{item.name}}.md'] }],
      }],
    }
    const next = await prepare(assessment({ worldview: 'partial' }, false), undefined, 1, def)
    expect(next.plan.units.filter(unit => unit.task.id === 'worldview-fill').map(unit => unit.item?.path)).toEqual([
      '章纲/第一卷/0001-开端.md',
      '章纲/第二卷/0002-发展.md',
    ])
  })

  it('章纲语义修复保留真实路径、正文锚点与写作上下文', async () => {
    await completeStructure()
    await put('章纲/0002-发展.md', '')
    const next = await prepare(assessment({ outline: 'partial' }), { version: 1, complete: false, unresolved: ['第二章大纲残缺'] }, 2)
    const unit = next.plan.units.find(item => item.task.id === 'outline-fill')
    expect(next.plan.units.filter(item => item.task.id === 'outline-fill')).toHaveLength(1)
    expect(unit).toMatchObject({
      item: { label: '0002-发展', path: '章纲/0002-发展.md' },
      bodyAnchor: '正文/0002-发展.txt',
      reads: [{ of: 'writing-context' }],
    })
  })

  it.each([
    ['mind', '{ 不是合法 JSON'],
    ['tl', JSON.stringify({ version: 1, axis: 'chapter', items: '不是数组' })],
  ])('损坏的 .%s 章纲不得判完整', async (_kind, content) => {
    await completeStructure()
    await rm(join(cwd, '章纲/0001-开端.md'))
    await put(`章纲/0001-开端.${_kind}`, content)
    const next = await prepare(assessment())
    expect(next.selectedStages).toEqual(['outline'])
  })

  it.each([
    ['mind', JSON.stringify({ version: 1, title: '开端', children: [{ title: '事件' }] })],
    ['tl', JSON.stringify({ version: 1, axis: 'chapter', items: [{ title: '开端', chapter: 1 }] })],
  ])('合法的 .%s 章纲仍判完整', async (_kind, content) => {
    await completeStructure()
    await rm(join(cwd, '章纲/0001-开端.md'))
    await put(`章纲/0001-开端.${_kind}`, content)
    const next = await prepare(assessment())
    expect(next.selectedStages).toEqual(['review'])
  })

  it('合法大 .mind 章纲不因验收读取上限被误判为损坏', async () => {
    await completeStructure()
    await rm(join(cwd, '章纲/0001-开端.md'))
    await put('章纲/0001-开端.mind', JSON.stringify({
      version: 1, title: '开端', body: 'x'.repeat(C().pipeline.artifactReadMaxBytes),
    }))
    const next = await prepare(assessment())
    expect(next.selectedStages).toEqual(['review'])
  })

  it('结构与故事就绪但没有完成回执时只生成 completion 核验代', async () => {
    await completeStructure()
    const next = await prepare(assessment())
    expect(next.selectedStages).toEqual(['review'])
    expect(next.completionRequested).toBe(true)
    expect(next.plan.units).toHaveLength(1)
    expect(next.plan.units[0]).toMatchObject({ task: { id: 'completion' }, authoringReceipt: 'completion' })
  })

  it('完成核验的未决事项路由到对应修复阶段', async () => {
    await completeStructure()
    const cases: Array<[string, PipelineAuthoringPhase]> = [
      ['世界观规则冲突', 'worldview'], ['角色动机断裂', 'characters'], ['结局没有收束', 'outline'],
      ['第二章正文截断', 'body'], ['封面提示词缺失', 'publish'], ['关键矛盾尚未解决', 'review'],
    ]
    for (const [issue, phase] of cases) {
      const next = await prepare(assessment(), { version: 1, complete: false, unresolved: [issue] })
      expect(next.selectedStages).toEqual([phase])
    }
  })

  it('同一未决事项涉及多个阶段时组合执行，并按阶段顺序去重', async () => {
    await completeStructure()
    const next = await prepare(assessment(), {
      version: 1,
      complete: false,
      unresolved: ['第三章正文截断，人物弧线未完成', '角色动机断裂'],
    })
    expect(next.selectedStages).toEqual(['characters', 'body'])
    expect(next.plan.units.some(unit => unit.task.id === 'characters')).toBe(true)
    expect(next.plan.units.some(unit => unit.task.id === 'write')).toBe(true)
    expect(next.plan.units.filter(unit => unit.authoringReceipt === 'completion')).toHaveLength(1)
  })

  it('发布结构缺少任一固定产物时不能直接完成', async () => {
    await completeStructure()
    await rm(join(cwd, '设计/发版介绍/发布资料.md'))
    const next = await prepare(assessment(), { version: 1, complete: true, unresolved: [] })
    expect(next.selectedStages).toEqual(['publish'])
  })

  // 该用例逐文件落盘 149 个章纲，524 文件并发 + E2E 抢 CPU 时会逼近默认 30s 超时；
  // 单独运行约 6s，故显式放宽到 60s，避免全量门禁的边界 flaky（不改被测逻辑）。
  it('批量在编译前逐级缩减，每代不超过 workflow 上限', async () => {
    await completeStructure()
    for (let index = 2; index <= 150; index++) await put(`章纲/${String(index).padStart(4, '0')}-章节.md`, '事件完整。')
    const def = definition()
    def.authoring.stages.find(stage => stage.phase === 'body')!.batchSize = 150
    const next = await prepare(assessment(), undefined, 1, def)
    expect(next.plan.units.length).toBeLessThanOrEqual(C().dsh.workflow.maxTotalAgents)
    expect(next.plan.warnings.at(-1)?.message).toContain('批量 75')
  }, 60_000)

  it('嵌套章节循环明确拒绝，避免卷作用域重复展开', async () => {
    await completeStructure()
    await put('章纲/0002-发展.md', '第二章事件完整。')
    await put('正文/0002-发展.txt', '未完正文。')
    const def = definition()
    const body = def.blocks.find(block => block.id === 'body') as Extract<PipelineBlock, { kind: 'group' }>
    const loop = body.children[0] as Extract<PipelineBlock, { kind: 'loop' }>
    body.children = [{ kind: 'loop', id: 'volumes', source: { kind: 'volumes' }, children: [loop] }]
    await expect(prepare(assessment(), undefined, 1, def)).rejects.toThrow('不能嵌套')
  })
})

describe('持续创作 inventory 与回执边界', () => {
  it('相同内容重写不改变 hash，修改 mtime 也不算进展', async () => {
    await put('设计/世界观/核心.md', '完整设定。')
    const before = await authoringPlanner.authoringInventoryHash(cwd)
    const future = new Date(Date.now() + 60_000)
    await utimes(join(cwd, '设计/世界观/核心.md'), future, future)
    expect(await authoringPlanner.authoringInventoryHash(cwd)).toBe(before)
    await put('设计/世界观/核心.md', '完整设定，补充一条规则。')
    expect(await authoringPlanner.authoringInventoryHash(cwd)).not.toBe(before)
  })

  it('伏笔目录从 constants.dirNames 覆盖层读取', async () => {
    const original = C()
    setAppConstants({ ...original, dirNames: { ...original.dirNames, foreshadow: '线索库' } })
    try {
      await put('线索库/伏笔台账.md', '线索甲。')
      const before = await authoringPlanner.authoringInventoryHash(cwd)
      await put('伏笔/伏笔台账.md', '不应进入库存。')
      expect(await authoringPlanner.authoringInventoryHash(cwd)).toBe(before)
      await put('线索库/伏笔台账.md', '线索乙。')
      expect(await authoringPlanner.authoringInventoryHash(cwd)).not.toBe(before)
    } finally {
      setAppConstants(original)
    }
  })

  it('大文件仅尾部变化也改变 inventory hash，不受验收读取上限欺骗', async () => {
    const prefix = 'x'.repeat(C().pipeline.artifactReadMaxBytes)
    await put('设计/世界观/核心.md', `${prefix}尾部一`)
    const before = await authoringPlanner.authoringInventoryHash(cwd)
    await put('设计/世界观/核心.md', `${prefix}尾部二`)
    expect(await authoringPlanner.authoringInventoryHash(cwd)).not.toBe(before)
  })

  it('从完整报告解析回执，不依赖截断 output', async () => {
    const path = '.inkmind/pipeline-runs/r1/reports/assessment.md'
    await put(path, `说明文字\n\`\`\`json\n${JSON.stringify(assessment())}\n\`\`\``)
    await expect(authoringPlanner.parseAuthoringReceipt(cwd, result(path))).resolves.toEqual(assessment())
  })

  it('多个 JSON 块、错误 schema 与缺失报告均拒绝', async () => {
    const path = '.inkmind/pipeline-runs/r1/reports/assessment.md'
    await put(path, '```json\n{}\n```\n```json\n{}\n```')
    await expect(authoringPlanner.parseAuthoringReceipt(cwd, result(path))).rejects.toThrow('多个 JSON')
    await put(path, JSON.stringify({ version: 1, phases: {} }))
    await expect(authoringPlanner.parseAuthoringReceipt(cwd, result(path))).rejects.toThrow('schema')
    await expect(authoringPlanner.parseAuthoringReceipt(cwd, result('.inkmind/pipeline-runs/r1/reports/missing.md'))).rejects.toThrow('不可读')
  })

  it('storyComplete=true 但任一阶段不是 complete 时拒绝回执', async () => {
    const path = '.inkmind/pipeline-runs/r1/reports/assessment.md'
    await put(path, JSON.stringify(assessment({ body: 'partial' }, true)))
    await expect(authoringPlanner.parseAuthoringReceipt(cwd, result(path))).rejects.toThrow('六阶段')
  })

  it('完成回执同时声明完成和未决事项时拒绝', async () => {
    const path = '.inkmind/pipeline-runs/r1/reports/completion.md'
    await put(path, JSON.stringify({ version: 1, complete: true, unresolved: ['正文未完成'] }))
    await expect(authoringPlanner.parseAuthoringReceipt(cwd, result(path))).rejects.toThrow('同时声明完成')
  })

  it('每代单元键和依赖边带代次前缀，普通只读单元不标回执', async () => {
    const next = await prepare(assessment())
    expect(next.plan.units.every((unit: PipelineUnitPlan) => unit.key.startsWith('g1::'))).toBe(true)
    expect(next.plan.edges.every(([from, to]) => from.startsWith('g1::') && to.startsWith('g1::'))).toBe(true)
    expect(unitsOf(next).filter(unit => unit.authoringReceipt !== undefined)).toHaveLength(1)
  })

  it('完成态返回空代次计划，代次前缀工具与生成器口径一致', async () => {
    await completeStructure()
    const done = await prepare(assessment(), { version: 1, complete: true, unresolved: [] })
    expect(done.plan.units).toEqual([])
    expect(done.selectedStages).toEqual([])
    expect(done.completionRequested).toBe(false)
    expect(authoringPlanner.authoringUnitPrefix(7)).toBe('g7::')
  })
})
