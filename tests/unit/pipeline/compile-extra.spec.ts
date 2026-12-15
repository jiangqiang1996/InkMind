// 区块树编译器（compile.ts）补充覆盖：声明边界、规模上限与嵌套容器的空分支
//
// 与 compile.spec.ts 分工：那边钉住「单元键与依赖边的形状」与常见拒绝路径，
// 这边钉住「每一条规模/路径/成员校验的硬上限」与「容器嵌套时空子树的处理」
// （空循环、停用容器、无产物的分组）—— 这些分支一旦漏掉，编译器会在
// 「推不出依赖区间」或「单元数失控」时才崩，定位成本极高。
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { compilePlan } from '../../../src/main/pipeline/compile.js'
import { C } from '../../../src/shared/app-config.js'
import type { PipelineBlock, PipelineDefinition, PipelineUnitResult } from '../../../src/shared/types/pipeline.js'

let cwd: string

const definition = (blocks: PipelineBlock[]): PipelineDefinition => ({
  id: 'p1',
  novelId: 'n1',
  name: '测试流水线',
  blocks,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
})

const task = (id: string, extra: Record<string, unknown> = {}): PipelineBlock => ({
  kind: 'task', id, goal: '做点事', agentId: 'writer',
  ...(extra.mode === 'readonly' ? {} : { writes: [`资料库/${id}.md`] }),
  ...extra,
} as PipelineBlock)

const loop = (id: string, source: unknown, children: PipelineBlock[], extra: Record<string, unknown> = {}): PipelineBlock => ({
  kind: 'loop', id, source, children, ...extra,
} as PipelineBlock)

const group = (id: string, mode: 'sequence' | 'parallel', children: PipelineBlock[]): PipelineBlock => ({
  kind: 'group', id, mode, children,
})

const compile = (blocks: PipelineBlock[], params?: Record<string, unknown>) =>
  compilePlan(definition(blocks), cwd, params)

const emptyLoop = (id: string): PipelineBlock => loop(id, { kind: 'items', items: [] }, [task(`${id}-task`)])

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-compile-extra-'))
})

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})

describe('声明式路径边界', () => {
  it('输出声明条数超上限即拒绝（跑模型之前拦住）', async () => {
    const writes = Array.from({ length: C().pipeline.writesMaxLength + 1 }, (_, index) => `资料库/${index}.md`)
    await expect(compile([task('a', { writes })])).rejects.toThrow(/输出声明不能超过/)
  })

  it('输出声明为绝对路径即拒绝（永远不写到工作空间之外）', async () => {
    await expect(compile([task('a', { writes: ['/绝对路径.md'] })])).rejects.toThrow(/工作空间相对路径/)
  })
})

describe('规模上限', () => {
  it('顶层区块数超上限即拒绝', async () => {
    const many = Array.from({ length: C().pipeline.blocksMaxLength + 1 }, (_, index) => task(`t${index}`))
    await expect(compile(many)).rejects.toThrow(/区块数量不能超过/)
  })

  it('单元数超上限即拒绝（烧 token 之前拦住）', async () => {
    const items = Array.from({ length: C().pipeline.unitCountMax + 1 }, (_, index) => `第${index}项`)
    await expect(compile([loop('many', { kind: 'items', items }, [task('t')])]))
      .rejects.toThrow(/单元计划超过上限/)
  })

  it('全部区块停用即拒绝（没有启用的区块不是「本次不写」，是编排写错了）', async () => {
    await expect(compile([task('a', { enabled: false }), task('b', { enabled: false })]))
      .rejects.toThrow(/流水线没有启用的区块/)
  })
})

describe('容器嵌套中的空子树', () => {
  it('外层循环的每一项若都编译不出单元，该项跳过而不是中断整个循环', async () => {
    const compiled = await compile([
      loop('outer', { kind: 'items', items: ['甲', '乙'] }, [emptyLoop('inner')]),
    ])
    expect(compiled.plan.units).toEqual([])
    expect(compiled.plan.edges).toEqual([])
  })

  it('顺序分组里的空循环子级被跳过，分组其余子级照常成链', async () => {
    const compiled = await compile([group('g', 'sequence', [task('a'), emptyLoop('inner'), task('b')])])
    expect(compiled.plan.units.map(unit => unit.key)).toEqual(['g::a', 'g::b'])
    expect(compiled.plan.edges).toEqual([['g::a', 'g::b']])
  })

  it('分组全部子级都编译不出单元即整体不产单元（分组自身不出单元）', async () => {
    const compiled = await compile([group('g', 'parallel', [emptyLoop('inner1'), emptyLoop('inner2')])])
    expect(compiled.plan.units).toEqual([])
  })

  it('停用的容器整棵子树不产单元（enabled: false 对容器与叶子同义）', async () => {
    const compiled = await compile([
      loop('outer', { kind: 'items', items: ['甲'] }, [
        task('a'),
        loop('inner', { kind: 'items', items: ['甲', '乙'] }, [task('b')], { enabled: false }),
      ]),
    ])
    expect(compiled.plan.units.map(unit => unit.key)).toEqual(['outer::甲::a'])
  })

  it('分组直挂的停用容器同样不产单元（面板对容器也提供启停开关）', async () => {
    const compiled = await compile([
      group('g', 'sequence', [
        task('a'),
        loop('inner', { kind: 'items', items: ['甲', '乙'] }, [task('b')], { enabled: false }),
      ]),
    ])
    expect(compiled.plan.units.map(unit => unit.key)).toEqual(['g::a'])
  })

  it('分组内全部子级停用即整体不产单元', async () => {
    const compiled = await compile([
      group('g', 'sequence', [task('a', { enabled: false }), task('b', { enabled: false })]),
    ])
    expect(compiled.plan.units).toEqual([])
  })
})

describe('并发循环的入边', () => {
  it('并发循环整体接上组外入边（段内无序但段外有边）', async () => {
    const compiled = await compile([
      task('head'),
      loop('later', { kind: 'items', items: ['甲', '乙'] }, [task('t', { writes: ['资料库/{{item.name}}.md'] })], { concurrency: 2 }),
      task('tail'),
    ])
    const keys = compiled.plan.units.map(unit => unit.key)
    expect(keys).toHaveLength(4)
    expect(compiled.plan.edges).toContainEqual(['head', 'later::甲::t'])
    expect(compiled.plan.edges).toContainEqual(['later::甲::t', 'tail'])
    expect(compiled.plan.edges).toContainEqual(['later::乙::t', 'tail'])
  })
})

describe('已满足判定', () => {
  it('任务没有声明任何输出时无法推导产物路径（按未满足处理）', async () => {
    const compiled = await compile([
      loop('later', { kind: 'items', items: ['甲'] }, [task('t')], { select: { only: 'missing' } }),
    ])
    expect(compiled.plan.units.map(unit => unit.key)).toEqual(['later::甲::t'])
  })

  it('unsatisfied 产物被截断时按未满足保留，截断点之后的占位符不得漏判', async () => {
    await mkdir(join(cwd, '资料库'), { recursive: true })
    const limit = C().pipeline.artifactReadMaxBytes
    await writeFile(join(cwd, '资料库', '甲.md'), `${'x'.repeat(limit)}TODO`, 'utf-8')
    const compiled = await compile([
      loop('rework', { kind: 'items', items: ['甲'] }, [task('fix', { writes: ['资料库/{{item.name}}.md'] })], { select: { only: 'unsatisfied' } }),
    ])
    expect(compiled.plan.units.map(unit => unit.key)).toEqual(['rework::甲::fix'])
    expect(compiled.plan.warnings.some(warning => warning.message.includes('超过读取上限'))).toBe(true)
  })

  it('续跑失败下游时，即使首任务产物已非空也保留整个循环项', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', '甲.txt'), '已写正文', 'utf-8')
    const blocks = [loop('later', { kind: 'items', items: ['甲'] }, [
      task('draft', { writes: ['正文/{{item.name}}.txt'] }),
      task('polish', { writes: ['正文/{{item.name}}.txt'] }),
    ], { select: { only: 'missing' } })]
    expect((await compile(blocks)).plan.units).toEqual([])
    const retryable: PipelineUnitResult = {
      key: 'later::甲::polish', status: 'failed', label: '润色', agentId: 'writer',
      blockPath: ['later', 'polish'], itemLabel: '甲',
    }
    const compiled = await compilePlan(definition(blocks), cwd, undefined, { retryableUnits: [retryable] })
    expect(compiled.plan.units.map(unit => unit.key)).toEqual(['later::甲::draft', 'later::甲::polish'])
  })

  it('续跑单元已不在当前工作集/定义时 fail-closed，不空计划假完成', async () => {
    const retryable: PipelineUnitResult = {
      key: 'gone::polish', status: 'failed', label: '润色', agentId: 'writer',
      blockPath: ['gone', 'polish'], itemLabel: '甲',
    }
    await expect(compilePlan(definition([task('a')]), cwd, undefined, { retryableUnits: [retryable] }))
      .rejects.toThrow(/续跑单元已不在当前计划中/)
  })

  it('同一产物在前序单元已读过快照时复用它（不重复读盘）', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', '甲.txt'), '已写内容', 'utf-8')
    const compiled = await compile([
      task('seed', { writes: ['正文/甲.txt'] }),
      loop('later', { kind: 'items', items: ['甲'] }, [task('t', { writes: ['正文/{{item.name}}.txt'] })], { select: { only: 'missing' } }),
    ])
    // 甲的产物已在盘上且非空 → 续写循环里这一项被剔除，只剩 seed 单元
    expect(compiled.plan.units.map(unit => unit.key)).toEqual(['seed'])
  })
})

describe('单元键碰撞', () => {
  it('两个工作项折出同一个单元键即报错，且错因是键碰撞而非循环依赖', async () => {
    // 'A B' 与 'A-B' 经 safeSegment 折算后是同一个键。撞键的自环会让 assertEdgesResolvable
    // 误报「区块编排存在循环依赖」，把作者引向区块结构去查；编译器在入表处先给出准确原因。
    await expect(compile([
      loop('l', { kind: 'items', items: ['A B', 'A-B'] }, [task('t')], { concurrency: 1 }),
    ])).rejects.toThrow(/工作项折算出同一个单元键/)
    await expect(compile([
      loop('l', { kind: 'items', items: ['A B', 'A-B'] }, [task('t')], { concurrency: 1 }),
    ])).rejects.toThrow(/l::A-B::t/)
  })
})
