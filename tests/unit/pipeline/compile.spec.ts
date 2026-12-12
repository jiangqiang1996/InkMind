// 区块树编译器：结构 → 单元与依赖边
//
// 编译是唯一的编排真源：运行期不再解释区块树，只认编译出的单元表与边表。
// 本组用例钉住三件事：单元键与区块路径的一致性、依赖边由 Span 机制推导出的成链形状、
// 以及编排层对作者错误声明的拒绝（唯一 id、深度上限、路径围栏、产物兜底为空）。
// 判定与输入由编译期按产出路径派生（作者不配置）：本组同时钉住派生集合的形状。
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { compilePlan } from '../../../src/main/pipeline/compile.js'
import { C } from '../../../src/shared/app-config.js'
import { effectiveChapterWords } from '../../../src/shared/writing-range.js'
import type { PipelineBlock, PipelineDefinition } from '../../../src/shared/types/pipeline.js'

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
  kind: 'task',
  id,
  goal: '做点事',
  agentId: 'writer',
  ...(extra.mode === 'readonly' ? {} : { writes: [`资料库/${id}.md`] }),
  ...extra,
} as PipelineBlock)

const loop = (id: string, source: unknown, children: PipelineBlock[], extra: Record<string, unknown> = {}): PipelineBlock => ({
  kind: 'loop',
  id,
  source,
  children,
  ...extra,
} as PipelineBlock)

const group = (id: string, mode: 'sequence' | 'parallel', children: PipelineBlock[]): PipelineBlock => ({
  kind: 'group',
  id,
  mode,
  children,
})

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-compile-'))
})

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})

async function compile(blocks: PipelineBlock[], params?: Record<string, unknown>) {
  return compilePlan(definition(blocks), cwd, params)
}

describe('单元派生', () => {
  it('每个 task 一个单元，单元键含区块路径与 task id', async () => {
    const compiled = await compile([task('a'), task('b')])
    expect(compiled.plan.units.map(unit => unit.key)).toEqual(['a', 'b'])
    expect(compiled.plan.units.map(unit => unit.agentId)).toEqual(['writer', 'writer'])
  })

  it('循环内单元的键含循环区块 id 与项标签', async () => {
    await mkdir(join(cwd, '章纲', '第一卷'), { recursive: true })
    await writeFile(join(cwd, '章纲', '第一卷', '0001-开端.md'), '章纲', 'utf-8')
    await writeFile(join(cwd, '章纲', '第一卷', '0002-承接.md'), '章纲', 'utf-8')
    const compiled = await compile([
      loop('write', { kind: 'chapters', from: 'outline' }, [task('body')], { concurrency: 1 }),
    ])
    expect(compiled.plan.units.map(unit => unit.key)).toEqual([
      'write::第一卷-0001-开端::body',
      'write::第一卷-0002-承接::body',
    ])
    expect(compiled.plan.units[0].item?.label).toBe('第一卷/0001-开端')
    expect(compiled.plan.units[0].item?.path).toBe('章纲/第一卷/0001-开端.md')
    expect(compiled.plan.units[0].item?.placeholders['item.index']).toBe('1')
    expect(compiled.plan.units[0].item?.placeholders['item.total']).toBe('2')
    expect(compiled.plan.units[0].item?.placeholders['item.file']).toBe('章纲/第一卷/0001-开端.md')
    expect(compiled.plan.units[0].blockPath).toEqual(['write', 'body'])
  })

  it('输出声明里的 {{input}} 编译期放行，运行期按任务输入装配', async () => {
    const compiled = await compile([task('a', { writes: ['资料库/{{input}}/笔记.md'] })], { input: '对标' })
    expect(compiled.plan.units[0].writes).toEqual(['资料库/对标/笔记.md'])
  })

  it('并行分组的子单元键含分组 id（分组本身不出单元）', async () => {
    const compiled = await compile([group('g', 'parallel', [task('x'), task('y')])])
    expect(compiled.plan.units.map(unit => unit.key)).toEqual(['g::x', 'g::y'])
  })

  it('并行分支写同一产物在编译期拒绝；顺序返工写同一产物允许', async () => {
    await expect(compile([
      group('g', 'parallel', [
        task('x', { writes: ['资料库/同一份.md'] }),
        task('y', { writes: ['资料库/同一份.md'] }),
      ]),
    ])).rejects.toThrow('并行分支不得写同一产物')
    // 缺省 concurrency（执行侧按 unitConcurrency=2 并行）同样必须被冲突检查看见
    await expect(compile([
      loop('l', { kind: 'items', items: ['a', 'b'] }, [task('x', { writes: ['资料库/同一份.md'] })]),
    ])).rejects.toThrow('并行分支不得写同一产物')
    const compiled = await compile([
      task('x', { writes: ['资料库/同一份.md'] }),
      task('y', { writes: ['资料库/同一份.md'] }),
    ])
    expect(compiled.plan.units.map(unit => unit.key)).toEqual(['x', 'y'])
    expect(compiled.plan.edges).toEqual([['x', 'y']])
  })

  it('停用区块不产出单元（enabled: false）', async () => {
    const compiled = await compile([task('a'), task('b', { enabled: false })])
    expect(compiled.plan.units.map(unit => unit.key)).toEqual(['a'])
  })

  it('嵌套循环：外层并发 × 内层串行，外层不同项写同一产物在编译期拒绝', async () => {
    // 盲区回归：内层串行只收口同项内部，外层不同项的单元确实同时跑——
    // 按「最近的循环祖先」（内层串行）裁决会放过同产物冲突，须按首个差异层（外层并发）裁决
    await expect(compile([
      loop('volumes', { kind: 'items', items: ['第一卷', '第二卷'] }, [
        loop('chapters', { kind: 'items', items: ['c1', 'c2'] }, [
          task('body', { writes: ['资料库/同一份.md'] }),
        ], { concurrency: 1 }),
      ], { concurrency: 2 }),
    ])).rejects.toThrow('并行分支不得写同一产物')
  })

  it('嵌套循环：同外层项内的串行内层写同一产物允许（内层成链收口，不误报）', async () => {
    const compiled = await compile([
      loop('volumes', { kind: 'items', items: ['第一卷'] }, [
        loop('chapters', { kind: 'items', items: ['c1', 'c2'] }, [
          task('body', { writes: ['资料库/同一份.md'] }),
        ], { concurrency: 1 }),
      ], { concurrency: 2 }),
    ])
    // 同外层项的内层两项已由内层串行成链：有依赖边，冲突检查在 reaches 处放行
    expect(compiled.plan.edges).toEqual([[
      'volumes::chapters::第一卷::c1::body',
      'volumes::chapters::第一卷::c2::body',
    ]])
  })

  it('循环内嵌套分组：启用任务递归参与枚举（收集不停在首层）', async () => {
    await mkdir(join(cwd, '章纲'), { recursive: true })
    await writeFile(join(cwd, '章纲', '0001-开端.md'), '章纲', 'utf-8')
    const compiled = await compile([
      loop('write', { kind: 'chapters', from: 'outline' }, [
        group('g', 'sequence', [task('body')]),
      ], { select: { only: 'missing' } }),
    ])
    expect(compiled.plan.units.map(unit => unit.key)).toEqual(['write::g::0001-开端::body'])
  })

  it('只读模式随单元带下去（mode: readonly）', async () => {
    const compiled = await compile([task('a', { mode: 'readonly' }), task('b')])
    expect(compiled.plan.units[0].readonly).toBe(true)
    expect(compiled.plan.units[1].readonly).toBeUndefined()
  })

  it('循环无工作项时整条流水线零单元（空计划合法：本次无事可做）', async () => {
    const compiled = await compile([loop('write', { kind: 'chapters', from: 'outline' }, [task('body')])])
    expect(compiled.plan.units).toEqual([])
    expect(compiled.plan.edges).toEqual([])
    expect(compiled.plan.estimate).toMatchObject({ unitCount: 0, modelCallEstimate: 0, chapters: [] })
  })

  it('清单文件缺失 = 空计划 + 警告（无人值守不硬拒）', async () => {
    const compiled = await compile([
      loop('write', { kind: 'manifest', file: '总纲/章节清单.md' }, [task('body', { writes: ['正文/{{item.name}}.txt'] })]),
    ])
    expect(compiled.plan.units).toEqual([])
    expect(compiled.plan.warnings.some(warning => warning.message.includes('清单文件'))).toBe(true)
  })

  it('清单在场：卷名前缀条目照抄进产物路径，且 only=missing 只留缺项单元', async () => {
    // 真实书形态：章纲在 卷名/ 子目录下，正文同名同构（分卷时两层都放卷名之下）
    await mkdir(join(cwd, '总纲'), { recursive: true })
    await mkdir(join(cwd, '章纲', '第一卷'), { recursive: true })
    await mkdir(join(cwd, '正文', '第一卷'), { recursive: true })
    await writeFile(join(cwd, '总纲', '章节清单.md'), '第一卷/0001-今夜不结案\n第一卷/0002-第一页四行字\n第一卷/0003-已完结\n', 'utf-8')
    // 0001：只有章纲，正文缺失 → 整项仍要跑（只判首个产物会把正文永久跳过）
    await writeFile(join(cwd, '章纲', '第一卷', '0001-今夜不结案.md'), '已有章纲', 'utf-8')
    // 0003：章纲与正文都在场 → 两项子任务都不出单元
    await writeFile(join(cwd, '章纲', '第一卷', '0003-已完结.md'), '已有章纲', 'utf-8')
    await writeFile(join(cwd, '正文', '第一卷', '0003-已完结.txt'), '已有正文', 'utf-8')
    const compiled = await compile([
      loop('write', { kind: 'manifest', file: '总纲/章节清单.md' }, [
        task('outline', { writes: ['章纲/{{item.name}}.md'] }),
        task('body', { writes: ['正文/{{item.name}}.txt'] }),
      ], { select: { only: 'missing' } }),
    ])
    // 0001（缺正文）与 0002（全缺）各出两项子任务；0003 全部产物在场 → 整项跳过
    expect(compiled.plan.units.map(unit => unit.item?.label)).toEqual([
      '第一卷/0001-今夜不结案',
      '第一卷/0001-今夜不结案',
      '第一卷/0002-第一页四行字',
      '第一卷/0002-第一页四行字',
    ])
    expect(compiled.plan.units.map(unit => unit.writes[0])).toEqual([
      '章纲/第一卷/0001-今夜不结案.md',
      '正文/第一卷/0001-今夜不结案.txt',
      '章纲/第一卷/0002-第一页四行字.md',
      '正文/第一卷/0002-第一页四行字.txt',
    ])
  })

  it('停用任务不参与 only=missing 的已满足判定（停用章纲任务后正文缺失项仍要跑）', async () => {
    await mkdir(join(cwd, '总纲'), { recursive: true })
    await mkdir(join(cwd, '章纲', '第一卷'), { recursive: true })
    await writeFile(join(cwd, '总纲', '章节清单.md'), '第一卷/0001-开端\n', 'utf-8')
    await writeFile(join(cwd, '章纲', '第一卷', '0001-开端.md'), '已有章纲', 'utf-8')
    const compiled = await compile([
      loop('write', { kind: 'manifest', file: '总纲/章节清单.md' }, [
        // 章纲任务已停用：它的产物在场不得让整项判成已满足（正文还缺）
        task('outline', { writes: ['章纲/{{item.name}}.md'], enabled: false }),
        task('body', { writes: ['正文/{{item.name}}.txt'] }),
      ], { select: { only: 'missing' } }),
    ])
    expect(compiled.plan.units.map(unit => unit.key)).toEqual(['write::第一卷-0001-开端::body'])
  })

  it('工作项标签含上溯段时按未满足处理并在编译期拒绝（不读工作空间外文件）', async () => {
    await mkdir(join(cwd, '总纲'), { recursive: true })
    const marker = `outside-${Date.now()}.txt`
    const outsidePath = join(cwd, '..', '..', marker)
    await writeFile(outsidePath, '工作空间外的内容', 'utf-8')
    await writeFile(join(cwd, '总纲', '章节清单.md'), `../../${marker}\n`, 'utf-8')
    try {
      await expect(compile([
        loop('write', { kind: 'manifest', file: '总纲/章节清单.md' }, [
          task('body', { writes: ['正文/{{item.name}}.txt'] }),
        ], { select: { only: 'missing' } }),
      ])).rejects.toThrow(/工作空间相对路径/)
    } finally {
      await rm(outsidePath, { force: true })
    }
  })

  it('volumes 循环内的 chapters 收敛为当前卷（零配置嵌套）', async () => {
    await mkdir(join(cwd, '卷纲'), { recursive: true })
    await mkdir(join(cwd, '章纲', '第一卷'), { recursive: true })
    await mkdir(join(cwd, '章纲', '第二卷'), { recursive: true })
    await writeFile(join(cwd, '卷纲', '第一卷.md'), '卷纲', 'utf-8')
    await writeFile(join(cwd, '卷纲', '第二卷.md'), '卷纲', 'utf-8')
    await writeFile(join(cwd, '章纲', '第一卷', '0001-开端.md'), '章纲', 'utf-8')
    await writeFile(join(cwd, '章纲', '第一卷', '0002-承接.md'), '章纲', 'utf-8')
    await writeFile(join(cwd, '章纲', '第二卷', '0001-新章.md'), '章纲', 'utf-8')
    const compiled = await compile([
      loop('volumes', { kind: 'volumes' }, [
        loop('write', { kind: 'chapters', from: 'outline' }, [
          task('body', { writes: ['正文/{{item.name}}.txt'] }),
        ]),
      ]),
    ])
    expect(compiled.plan.units.map(unit => unit.item?.label)).toEqual([
      '第一卷/0001-开端',
      '第一卷/0002-承接',
      '第二卷/0001-新章',
    ])
    // 外层卷名进入单元键：两卷下同名章节不会折叠成同一个键
    expect(compiled.plan.units[0].key).toBe('volumes::write::第一卷::第一卷-0001-开端::body')
    expect(compiled.plan.units[2].key).toBe('volumes::write::第二卷::第二卷-0001-新章::body')
  })

  it('only: unsatisfied 只选产物在场但程序判定不过的项（返工范围）', async () => {
    await mkdir(join(cwd, '总纲'), { recursive: true })
    // 产物检查用文件级判定（不掺入正文的字数区间，测试不受本机写作参数影响）
    await writeFile(join(cwd, '总纲', '01-坏项.md'), '内容 TODO 还没写完\n', 'utf-8')
    await writeFile(join(cwd, '总纲', '02-好项.md'), '内容已经完整\n', 'utf-8')
    const compiled = await compile([
      loop('rework', { kind: 'files', baseDir: '总纲', match: '*.md' }, [
        task('rewrite', { writes: ['总纲/{{item.name}}.md'] }),
      ], { select: { only: 'unsatisfied' } }),
    ])
    expect(compiled.plan.units.map(unit => unit.item?.label)).toEqual(['01-坏项'])

    // 主产物缺失不是「判定不过」：那是 missing 的范围，unsatisfied 不得把它捞进来
    await rm(join(cwd, '总纲', '01-坏项.md'))
    const missing = await compile([
      loop('rework', { kind: 'files', baseDir: '总纲', match: '*.md' }, [
        task('rewrite', { writes: ['总纲/{{item.name}}.md'] }),
      ], { select: { only: 'unsatisfied' } }),
    ])
    expect(missing.plan.units.map(unit => unit.item?.label)).toEqual([])

    // 任务未声明任何产物：无从判定，也不属于返工范围
    await writeFile(join(cwd, '总纲', '03-无产物.md'), '内容 TODO\n', 'utf-8')
    const noWrites = await compile([
      loop('rework', { kind: 'files', baseDir: '总纲', match: '*.md' }, [task('rewrite')], { select: { only: 'unsatisfied' } }),
    ])
    expect(noWrites.plan.units).toEqual([])
  })

  it('only: unsatisfied 的正文判定按正文产物执行，不拿首条写入（台账）当主产物', async () => {
    await mkdir(join(cwd, '设计'), { recursive: true })
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '设计', '台账.md'), '台账内容完整\n', 'utf-8')
    await writeFile(join(cwd, '正文', '0001-开端.txt'), `第1章 开端\n\n　　${'字'.repeat(2_200)}\n`, 'utf-8')
    const compiled = await compile([
      loop('rework', { kind: 'items', items: ['x'] }, [
        task('write', { writes: ['设计/台账.md', '正文/0001-开端.txt'] }),
      ], { select: { only: 'unsatisfied' } }),
    ])
    // 正文格式/字数都在正文产物上通过；若把台账当主产物会误判为返工项
    expect(compiled.plan.units).toEqual([])
  })

  it('only: missing 支持 {{item.index}}/{{item.total}}，且序号按枚举序列不因过滤移位', async () => {
    await mkdir(join(cwd, '资料库'), { recursive: true })
    await writeFile(join(cwd, '资料库', '1.md'), '已存在\n', 'utf-8')
    const compiled = await compile([
      loop('l', { kind: 'items', items: ['甲', '乙'] }, [
        task('t', { writes: ['资料库/{{item.index}}.md'] }),
      ], { select: { only: 'missing' } }),
    ])
    expect(compiled.plan.units.map(unit => unit.item?.label)).toEqual(['乙'])
    expect(compiled.plan.units[0]?.item?.placeholders['item.index']).toBe('2')
    expect(compiled.plan.units[0]?.item?.placeholders['item.total']).toBe('2')
  })

  it('章节域判定不依赖首条产物：台账在前、正文在后也注入写作上下文', async () => {
    const compiled = await compile([
      task('t', { writes: ['设计/台账.md', '正文/随笔.txt'] }),
    ])
    expect(compiled.plan.units[0].reads).toEqual([{ of: 'writing-context' }])
  })

  it('展开后的产物路径指向工作空间配置目录：编译期拒绝（判定不得读到配置/会话文件）', async () => {
    await expect(compile([
      loop('l', { kind: 'items', items: ['.inkmind/secret'] }, [
        task('t', { writes: ['{{item.name}}.yaml'] }),
      ]),
    ])).rejects.toThrow('配置目录')
  })

  it('嵌套在非 volumes 循环里的 chapters 不把外层标签当卷名过滤', async () => {
    await mkdir(join(cwd, '总纲'), { recursive: true })
    await mkdir(join(cwd, '章纲', '第一卷'), { recursive: true })
    await writeFile(join(cwd, '总纲', '调研清单.md'), '记录一\n', 'utf-8')
    await writeFile(join(cwd, '章纲', '第一卷', '0001-开端.md'), '章纲', 'utf-8')
    const compiled = await compile([
      loop('research', { kind: 'manifest', file: '总纲/调研清单.md' }, [
        loop('write', { kind: 'chapters', from: 'outline' }, [
          task('body', { writes: ['正文/{{item.name}}.txt'] }),
        ]),
      ]),
    ])
    expect(compiled.plan.units.map(unit => unit.item?.label)).toEqual(['第一卷/0001-开端'])
    expect(compiled.plan.units[0].writes[0]).toBe('正文/第一卷/0001-开端.txt')
  })

  it('清单缺失但由本流水线启用任务产出时按空集放行并给计划警告（从零开书可启动）', async () => {
    const compiled = await compile([
      task('chapter-list', { writes: ['总纲/章节清单.md'] }),
      loop('write', { kind: 'manifest', file: '总纲/章节清单.md' }, [task('body', { writes: ['正文/{{item.name}}.txt'] })]),
    ])
    expect(compiled.plan.units.map(unit => unit.key)).toEqual(['chapter-list'])
    expect(compiled.plan.warnings.some(warning => warning.message.includes('尚不存在'))).toBe(true)
  })

  it('产出清单的任务被停用：循环空集 + 警告，不硬拒', async () => {
    const compiled = await compile([
      task('chapter-list', { writes: ['总纲/章节清单.md'], enabled: false }),
      loop('write', { kind: 'manifest', file: '总纲/章节清单.md' }, [task('body')]),
    ])
    expect(compiled.plan.units).toEqual([])
    expect(compiled.plan.warnings.some(warning => warning.message.includes('清单文件'))).toBe(true)
  })
})

describe('派生输入（写作上下文）', () => {
  it('章节来源的循环自动注入写作上下文四件', async () => {
    await mkdir(join(cwd, '章纲'), { recursive: true })
    await writeFile(join(cwd, '章纲', '0001-开端.md'), '章纲', 'utf-8')
    const compiled = await compile([
      loop('write', { kind: 'chapters', from: 'outline' }, [task('outline')]),
    ])
    expect(compiled.plan.units[0].reads).toEqual([{ of: 'writing-context' }])
    // 章纲循环写正文：正文锚点由章纲路径同构合成，四件材料按锚点现读（章纲本身进入声明输入）
    expect(compiled.plan.units[0].bodyAnchor).toBe(`正文/0001-开端${C().dirNames.bodyFileExt}`)
    expect(compiled.plan.units[0].inputs.map(input => input.path)).toContain('章纲/0001-开端.md')
  })

  it('清单与卷来源同属章节域（内层换成其它来源仍按章节域注入）', async () => {
    await mkdir(join(cwd, '总纲'), { recursive: true })
    await writeFile(join(cwd, '总纲', '章节清单.md'), '0001-开端\n', 'utf-8')
    const compiled = await compile([
      loop('write', { kind: 'manifest', file: '总纲/章节清单.md' }, [
        loop('inner', { kind: 'items', items: ['甲'] }, [task('body')]),
      ]),
    ])
    expect(compiled.plan.units[0].reads).toEqual([{ of: 'writing-context' }])
    expect(compiled.plan.units[0].blockPath).toEqual(['write', 'inner', 'body'])
  })

  it('首条产物落在正文/ 的任务（无循环）同样注入写作上下文', async () => {
    const compiled = await compile([task('body', { writes: ['正文/0001-开端.txt'] })])
    expect(compiled.plan.units[0].reads).toEqual([{ of: 'writing-context' }])
  })

  it('非章节域单元不注入写作上下文（其余读取由代理按目标自行完成）', async () => {
    const compiled = await compile([
      loop('parts', { kind: 'items', items: ['甲'] }, [task('part', { writes: ['章纲/{{item.name}}.md'] })]),
    ])
    expect(compiled.plan.units[0].reads).toEqual([])
  })
})

describe('派生验收契约（Pipeline 2.0）', () => {
  const kinds = (checks: Array<{ kind: string }>): string[] => checks.map(check => check.kind)

  it('普通声明产出派生存在/非空/占位三项，不挂模型审阅', async () => {
    const compiled = await compile([task('a', { writes: ['章纲/0001-开端.md'] })])
    expect(kinds(compiled.plan.units[0].acceptance.hard)).toEqual(['file-exists', 'file-nonempty', 'no-placeholder'])
    expect(compiled.plan.units[0].acceptance.style).toEqual([])
    expect(compiled.plan.units[0].acceptance.hard).toContainEqual({
      kind: 'no-placeholder', path: '章纲/0001-开端.md', patterns: [...C().pipeline.autoChecks.placeholderPatterns],
    })
  })

  it('正文类单元派生格式/字数硬门禁 + 风格 advisory', async () => {
    const compiled = await compile([task('a', { writes: ['正文/0001-开端.txt'] })])
    expect(kinds(compiled.plan.units[0].acceptance.hard)).toEqual([
      'file-exists', 'file-nonempty', 'no-placeholder', 'body-format', 'word-count',
    ])
    const wordCount = compiled.plan.units[0].acceptance.hard.find(check => check.kind === 'word-count')
    const expected = effectiveChapterWords(C().writing.defaultChapterWords)
    expect(wordCount).toMatchObject({ kind: 'word-count', min: expected.min, max: expected.max })
    expect(compiled.plan.units[0].acceptance.style).toContainEqual({ kind: 'ai-flavor', lexicon: C().pipeline.aiFlavorLexiconPath })
  })

  it('多份产物逐条派生，正文类判定只作用于正文产物（并给警告）', async () => {
    const compiled = await compile([
      task('a', { writes: ['正文/0001-开端.txt', '资料库/摘要/0001-开端.md'] }),
    ])
    const hard = compiled.plan.units[0].acceptance.hard
    expect(kinds(hard).filter(kind => kind === 'file-exists')).toHaveLength(2)
    expect(kinds(hard)).toContain('body-format')
    expect(compiled.plan.warnings.some(warning => warning.message.includes('正文产物'))).toBe(true)
  })

  it('正文不在 writes 首位时仍派生正文门禁（主产物取正文，不取首条）', async () => {
    const compiled = await compile([
      task('a', { writes: ['伏笔/伏笔台账.md', '正文/0001-开端.txt'] }),
    ])
    expect(kinds(compiled.plan.units[0].acceptance.hard)).toContain('body-format')
    expect(kinds(compiled.plan.units[0].acceptance.hard)).toContain('word-count')
  })

  it('非正文产物不跑正文门禁', async () => {
    const compiled = await compile([task('a', { writes: ['设计/世界观/00-设定.md'] })])
    expect(kinds(compiled.plan.units[0].acceptance.hard)).toEqual(['file-exists', 'file-nonempty', 'no-placeholder'])
  })

  it('目录产物派生 dir-nonempty', async () => {
    const compiled = await compile([task('a', { writes: ['章纲/'] })])
    expect(kinds(compiled.plan.units[0].acceptance.hard)).toEqual(['dir-nonempty', 'chapter-title-unique'])
  })

  it('章纲目录额外派生标题唯一门禁；其它目录产物不派生', async () => {
    const outline = await compile([task('a', { writes: [`${C().dirNames.chapterOutline}/`] })])
    expect(kinds(outline.plan.units[0].acceptance.hard)).toContain('chapter-title-unique')
    for (const dir of ['设计/世界观/', '卷纲/', '资料库/调研/']) {
      const compiled = await compile([task('a', { writes: [dir] })])
      expect(kinds(compiled.plan.units[0].acceptance.hard)).not.toContain('chapter-title-unique')
    }
  })

  it('正文/ 下的成篇稿不套单章字数区间与章节格式，只记风格 advisory', async () => {
    const compiled = await compile([task('a', { writes: ['正文/正文.txt'] })])
    expect(kinds(compiled.plan.units[0].acceptance.hard)).toEqual(['file-exists', 'file-nonempty', 'no-placeholder'])
    expect(compiled.plan.units[0].acceptance.style).toContainEqual({ kind: 'body-readability' })
  })

  it('重叠判定按 kind + path 去重（同一产物重复声明不重复判定）', async () => {
    const compiled = await compile([task('a', { writes: ['章纲/0001-开端.md', '章纲/0001-开端.md'] })])
    expect(kinds(compiled.plan.units[0].acceptance.hard)).toEqual(['file-exists', 'file-nonempty', 'no-placeholder'])
  })

  it('判定路径随工作项展开（模板占位符不进入运行期判定）', async () => {
    const compiled = await compile([
      loop('l', { kind: 'items', items: ['甲'] }, [task('a', { writes: ['章纲/{{item.name}}.md'] })]),
    ])
    const checks = compiled.plan.units[0].acceptance.hard as Array<{ kind: string; path?: string }>
    const pathBound = checks.filter(check => check.path !== undefined).map(check => check.path)
    expect(pathBound).not.toContain('章纲/{{item.name}}.md')
    expect(pathBound.every(path => path === '章纲/甲.md')).toBe(true)
    expect(compiled.plan.units[0].writes).toEqual(['章纲/甲.md'])
  })
})

describe('依赖边', () => {
  it('顶层 task 顺序执行 → 相邻成链', async () => {
    const compiled = await compile([task('a'), task('b'), task('c')])
    expect(compiled.plan.edges).toEqual([['a', 'b'], ['b', 'c']])
  })

  it('顺序分组同样成链', async () => {
    const compiled = await compile([group('g', 'sequence', [task('a'), task('b')])])
    expect(compiled.plan.edges).toEqual([['g::a', 'g::b']])
  })

  it('顺序分组夹在中间时首个子级接组外入边（前段 lasts 连后段首键，不得并发开跑）', async () => {
    const compiled = await compile([
      task('head'),
      group('g', 'sequence', [task('x'), task('y')]),
      task('tail'),
    ])
    expect(compiled.plan.edges).toEqual([['head', 'g::x'], ['g::x', 'g::y'], ['g::y', 'tail']])
  })

  it('并行分组内不连边', async () => {
    const compiled = await compile([group('g', 'parallel', [task('a'), task('b')])])
    expect(compiled.plan.edges).toEqual([])
  })

  it('并行分组整体与前后节点成链（组外入边分叉到各子级首键，全部组末键扇入下游）', async () => {
    const compiled = await compile([
      task('head'),
      group('g', 'parallel', [task('x'), task('y')]),
      task('tail'),
    ])
    expect(compiled.plan.edges).toEqual([['head', 'g::x'], ['head', 'g::y'], ['g::x', 'tail'], ['g::y', 'tail']])
  })

  it('并行循环的每一项都接外层入边，下游等所有项（不得只连首/末项）', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', '0001-开端.txt'), '甲', 'utf-8')
    await writeFile(join(cwd, '正文', '0002-承接.txt'), '乙', 'utf-8')
    const compiled = await compile([
      task('head'),
      loop('write', { kind: 'chapters', from: 'body' }, [task('body', { writes: ['资料库/{{item.name}}.md'] })], { concurrency: 2 }),
      task('tail'),
    ])
    const bodies = compiled.plan.units.filter(unit => unit.blockPath.includes('write')).map(unit => unit.key)
    expect(bodies.length).toBe(2)
    const expected: Array<[string, string]> = [
      ...bodies.map(key => ['head', key] as [string, string]),
      ...bodies.map(key => [key, 'tail'] as [string, string]),
    ]
    expect(compiled.plan.edges).toEqual(expected)
    expect(compiled.plan.edges.filter(([, to]) => to === 'tail')).toHaveLength(2)
  })

  it('同一条依赖边不会被重复推入（串边单一兑现点）', async () => {
    const compiled = await compile([task('a'), task('b'), task('c')])
    const unique = new Set(compiled.plan.edges.map(([from, to]) => `${from}->${to}`))
    expect(unique.size).toBe(compiled.plan.edges.length)
  })

  it('串行循环的相邻项成链（滚动续写：上一项定稿即下一项输入）', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', '0001-开端.txt'), '甲', 'utf-8')
    await writeFile(join(cwd, '正文', '0002-承接.txt'), '乙', 'utf-8')
    const compiled = await compile([
      loop('write', { kind: 'chapters', from: 'body' }, [task('body')], { concurrency: 1 }),
    ])
    const keys = compiled.plan.units.map(unit => unit.key)
    expect(keys).toHaveLength(2)
    expect(compiled.plan.edges).toEqual([[keys[0], keys[1]]])
  })

  it('串行循环体含多个任务时，跨项边来自上一项**末**键（不是首个任务）', async () => {
    // 出厂「续写缺失章节」「正文流水线」等模板的循环体都是「章纲 → 正文（→ 润色 …）」多任务串：
    // 下一章的章纲必须等上一章正文/润色落盘后才能生成（写作上下文要读前章正文）。
    // 回交首个子级的 lasts 会让下一章章纲与上一章正文并发，产出失去连续性。
    const compiled = await compile([
      loop('write', { kind: 'items', items: ['0001-开端', '0002-承接'] }, [
        task('outline', { writes: ['章纲/{{item.name}}.md'] }),
        task('body', { writes: ['正文/{{item.name}}.txt'] }),
        task('polish', { writes: ['正文/{{item.name}}.txt'] }),
      ], { concurrency: 1 }),
    ])
    expect(compiled.plan.edges).toEqual([
      ['write::0001-开端::outline', 'write::0001-开端::body'],
      ['write::0001-开端::body', 'write::0001-开端::polish'],
      ['write::0001-开端::polish', 'write::0002-承接::outline'],
      ['write::0002-承接::outline', 'write::0002-承接::body'],
      ['write::0002-承接::body', 'write::0002-承接::polish'],
    ])
    // 跨项边不得从上一项首个任务直连下一项（否则两项的后半段会交错执行）
    expect(compiled.plan.edges).not.toContainEqual(['write::0001-开端::outline', 'write::0002-承接::outline'])
  })

  it('串行循环体的末段是嵌套容器时，跨项边来自容器末键', async () => {
    const compiled = await compile([
      loop('outer', { kind: 'items', items: ['甲', '乙'] }, [
        task('seed'),
        group('tail-group', 'sequence', [task('a'), task('b')]),
      ], { concurrency: 1 }),
    ])
    expect(compiled.plan.edges).toEqual([
      ['outer::甲::seed', 'outer::tail-group::甲::a'],
      ['outer::tail-group::甲::a', 'outer::tail-group::甲::b'],
      ['outer::tail-group::甲::b', 'outer::乙::seed'],
      ['outer::乙::seed', 'outer::tail-group::乙::a'],
      ['outer::tail-group::乙::a', 'outer::tail-group::乙::b'],
    ])
  })

  it('串行循环体含多任务时，下游只等循环整体末键（不得提前于后半段）', async () => {
    const compiled = await compile([
      loop('write', { kind: 'items', items: ['甲', '乙'] }, [task('a'), task('b')], { concurrency: 1 }),
      task('tail'),
    ])
    expect(compiled.plan.edges).toEqual([
      ['write::甲::a', 'write::甲::b'],
      ['write::甲::b', 'write::乙::a'],
      ['write::乙::a', 'write::乙::b'],
      ['write::甲::b', 'tail'],
      ['write::乙::b', 'tail'],
    ])
  })

  it('并发循环的项之间不连边（并发即无序）', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', '0001-开端.txt'), '甲', 'utf-8')
    await writeFile(join(cwd, '正文', '0002-承接.txt'), '乙', 'utf-8')
    const compiled = await compile([
      loop('write', { kind: 'chapters', from: 'body' }, [task('body', { writes: ['资料库/{{item.name}}.md'] })], { concurrency: 2 }),
    ])
    expect(compiled.plan.edges).toEqual([])
  })

  it('嵌套循环的 blockPath 逐层含循环 id（分组不改变循环作用域）', async () => {
    const compiled = await compile([
      loop('outer', { kind: 'items', items: ['卷一'] }, [
        group('g', 'sequence', [task('a')]),
        loop('inner', { kind: 'items', items: ['章一'] }, [task('b')]),
      ]),
    ])
    expect(compiled.plan.units.find(unit => unit.key.endsWith('::a'))?.blockPath).toEqual(['outer', 'g', 'a'])
    expect(compiled.plan.units.find(unit => unit.key.endsWith('::b'))?.blockPath).toEqual(['outer', 'inner', 'b'])
  })
})

describe('编排层拒绝', () => {
  it('区块 id 重复即拒绝（单元键会碰撞）', async () => {
    await expect(compile([task('a'), group('x', 'sequence', [task('a')])]))
      .rejects.toThrow(/区块 ID 重复/)
  })

  it('运行输入超上限或含 NUL 即拒绝（IPC/CLI/MCP 三端同口径，不再静默截断）', async () => {
    await expect(compile([task('a')], { input: '甲'.repeat(C().pipeline.inputMaxLength + 1) }))
      .rejects.toThrow('任务输入无效')
    await expect(compile([task('a')], { input: '含 空字符' }))
      .rejects.toThrow('任务输入无效')
    await expect(compile([task('a')], { input: '合法输入' })).resolves.toBeDefined()
  })

  it('嵌套深度超限即拒绝', async () => {
    let deep: PipelineBlock[] = [task('leaf')]
    for (let i = 0; i < 8; i += 1) {
      deep = [group(`g${i}`, 'sequence', deep)]
    }
    await expect(compile(deep)).rejects.toThrow(/超过上限/)
  })

  it('输出声明含越界路径即拒绝', async () => {
    await expect(compile([task('a', { writes: ['../越界.txt'] })])).rejects.toThrow()
  })

  it('输出声明指向工作空间配置目录即拒绝', async () => {
    await expect(compile([task('a', { writes: ['.inkmind/配置.json'] })])).rejects.toThrow(/配置目录/)
  })

  it('输出声明含 item 之外的占位符即拒绝（文件名里的占位符一定是笔误）', async () => {
    await expect(compile([task('a', { writes: ['正文/{{未知}}.txt'] })])).rejects.toThrow(/无法解析的占位符/)
  })

  it('输出声明扩展名不受版本历史支持即拒绝（运行期必然写不进去）', async () => {
    await expect(compile([task('a', { writes: ['资料库/清单.csv'] })])).rejects.toThrow(/版本历史支持/)
  })

  it('单元键超过 IPC 详情上限即编译期拒绝（运行后详情打不开）', async () => {
    await expect(compile([
      loop('l', { kind: 'items', items: ['x'.repeat(C().pipeline.unitKeyMaxLength)] }, [task('a', { writes: ['资料库/{{item.index}}.md'] })]),
    ])).rejects.toThrow(/单元键超过/)
  })

  it('item.name / item.file 在路径里合法（占位符白名单）', async () => {
    const compiled = await compile([loop('l', { kind: 'items', items: ['甲'] }, [task('a', { writes: ['正文/{{item.name}}.txt', '章纲/{{item.file}}.md'] })])])
    expect(compiled.plan.units[0].writes).toEqual(['正文/甲.txt', '章纲/甲.md'])
  })

  it('非循环任务的输出路径残留 item 占位符即拒绝（展开后复核，防运行期查字面路径）', async () => {
    await expect(compile([
      task('a', { writes: ['章纲/{{item.name}}.md'] }),
    ])).rejects.toThrow(/含未替换的占位符/)
  })

  it('清单行的上溯内容随占位符展开即拒绝（展开后复核，不止模板骨架）', async () => {
    await mkdir(join(cwd, '总纲'), { recursive: true })
    await writeFile(join(cwd, '总纲', '章节清单.md'), '../越界.md\n', 'utf-8')
    await expect(compile([
      loop('write', { kind: 'manifest', file: '总纲/章节清单.md' }, [task('body', { writes: ['正文/{{item.name}}.txt'] })]),
    ])).rejects.toThrow(/工作空间相对路径/)
  })

  it('内联枚举项携带反斜杠上溯展开即拒绝（分隔符归一后同样拦截）', async () => {
    await expect(compile([
      loop('l', { kind: 'items', items: ['..\\越界'] }, [task('a', { writes: ['正文/{{item.name}}.txt'] })]),
    ])).rejects.toThrow(/工作空间相对路径/)
  })

  it('目标里的未知占位符原样保留（不拒绝：作者可以写给模型看的字面量）', async () => {
    const compiled = await compile([task('a', { goal: '参考 {{未定义}} 的写法' })])
    expect(compiled.plan.units[0].task.goal).toBe('参考 {{未定义}} 的写法')
  })

  it('写作任务没有声明产出时按只读报告任务执行（旧定义可加载）', async () => {
    const compiled = await compile([task('a', { writes: [] })])
    expect(compiled.plan.units[0]?.readonly).toBe(true)
    expect(compiled.plan.units[0]?.writes).toEqual([])
    expect(compiled.plan.warnings.some(warning => warning.message.includes('只读报告'))).toBe(true)
  })

  it('旧定义给审阅任务写了 writes：忽略并留警告', async () => {
    const compiled = await compile([task('a', { mode: 'readonly', writes: ['正文/0001.txt'] })])
    expect(compiled.plan.units[0]?.readonly).toBe(true)
    expect(compiled.plan.units[0]?.writes).toEqual([])
    expect(compiled.plan.warnings.some(warning => warning.message.includes('已被忽略'))).toBe(true)
  })
})

describe('范围控制进入编译', () => {
  it('limit 截断循环项（不写任何章节 = 0）', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    for (const name of ['0001-开端', '0002-承接', '0003-转折']) {
      await writeFile(join(cwd, '正文', `${name}.txt`), '正文', 'utf-8')
    }
    const source = loop('write', { kind: 'chapters', from: 'body' }, [task('body', { writes: ['正文/{{item.name}}.txt'] })])
    const compiled = await compile([source], { limit: 2 })
    expect(compiled.plan.units).toHaveLength(2)

    await expect(compile([source], { limit: 0 })).resolves.toMatchObject({ plan: { units: [] } })
  })

  it('only: missing 只留产物缺失项（续写语义）', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', '0001-开端.txt'), '已写', 'utf-8')
    await writeFile(join(cwd, '正文', '0002-承接.txt'), '', 'utf-8')
    const compiled = await compile([
      loop('write', { kind: 'chapters', from: 'body' }, [task('body', { writes: ['正文/{{item.name}}.txt'] })], { select: { only: 'missing' } }),
    ])
    // 0001 非空 → 已满足被剔除；0002 空 → 未满足留下
    expect(compiled.plan.units).toHaveLength(1)
    expect(compiled.plan.units[0].item?.label).toBe('0002-承接')
  })

  it('only: missing 对目录产物按目录条目数判定（章纲/ 已产出即满足）', async () => {
    await mkdir(join(cwd, '章纲', '甲'), { recursive: true })
    await writeFile(join(cwd, '章纲', '甲', '0001-开端.md'), '章纲', 'utf-8')
    await mkdir(join(cwd, '章纲', '乙'), { recursive: true })
    const compiled = await compile([
      loop('outline-loop', { kind: 'items', items: ['甲', '乙'] }, [task('outline', { writes: ['章纲/{{item.name}}/'] })], { select: { only: 'missing' } }),
    ])
    expect(compiled.plan.units.map(unit => unit.item?.label)).toEqual(['乙'])
  })

  it('运行参数逐项覆盖模板声明的 select', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    for (const name of ['0001-开端', '0002-承接', '0003-转折']) {
      await writeFile(join(cwd, '正文', `${name}.txt`), '正文', 'utf-8')
    }
    const source = loop('write', { kind: 'chapters', from: 'body' }, [task('body', { writes: ['正文/{{item.name}}.txt'] })])
    const compiled = await compile([source], { limit: 1 })
    expect(compiled.plan.units[0].item?.label).toBe('0001-开端')
  })
})

describe('常量目录与枚举源', () => {
  it('catalog 源枚举常量目录节点的直接子目录名', async () => {
    const compiled = await compile([
      loop('world', { kind: 'catalog', key: '设计' }, [task('part', { writes: ['设计/{{item.name}}/00-设定.md'] })]),
    ])
    // 范围控制统一按自然序排序（枚举声明序不是执行序）
    expect(compiled.plan.units.map(unit => unit.item?.label)).toEqual(['发版介绍', '封面设计', '角色设计', '世界观'])
  })

  it('catalog 源指向叶子目录即空集（叶子没有子目录可枚举）', async () => {
    await mkdir(join(cwd, '设计', '世界观'), { recursive: true })
    const compiled = await compile([
      loop('world', { kind: 'catalog', key: '设计/世界观' }, [task('part', { writes: ['设计/世界观/{{item.name}}/00-设定.md'] })]),
    ])
    expect(compiled.plan.units).toEqual([])
  })

  it('catalog 源指向未知目录即空集', async () => {
    const compiled = await compile([
      loop('world', { kind: 'catalog', key: '不存在' }, [task('part', { writes: ['总纲/{{item.name}}.md'] })]),
    ])
    expect(compiled.plan.units).toEqual([])
  })

  it('items 源按内联枚举展开（统一按自然序排序后成链）', async () => {
    const compiled = await compile([
      loop('inline', { kind: 'items', items: ['丙', '甲', '乙'] }, [task('part', { writes: ['总纲/{{item.name}}.md'] })]),
    ])
    const labels = compiled.plan.units.map(unit => unit.item?.label)
    expect([...labels].sort()).toEqual(['丙', '乙', '甲'].sort())
    expect(compiled.plan.units.map(unit => unit.writes[0])).toEqual(labels.map(label => `总纲/${label}.md`))
  })

  it('files 源按目录内文件匹配式枚举（自然序，项标签相对枚举目录）', async () => {
    await mkdir(join(cwd, '设计', '世界观'), { recursive: true })
    for (const name of ['03-地理.md', '01-力量.md', '02-历史.md']) {
      await writeFile(join(cwd, '设计', '世界观', name), 'x', 'utf-8')
    }
    const compiled = await compile([
      loop('world', { kind: 'files', baseDir: '设计/世界观', match: '*.md' }, [task('part', { writes: ['设计/世界观/{{item.name}}.md'] })]),
    ])
    expect(compiled.plan.units.map(unit => unit.item?.label)).toEqual(['01-力量', '02-历史', '03-地理'])
    expect(compiled.plan.units.map(unit => unit.writes[0])).toEqual([
      '设计/世界观/01-力量.md', '设计/世界观/02-历史.md', '设计/世界观/03-地理.md',
    ])
  })

  it('manifest 源逐行枚举清单文件（空行与纯空白跳过）', async () => {
    await mkdir(join(cwd, '总纲'), { recursive: true })
    await writeFile(join(cwd, '总纲', '章节清单.md'), '0001-开端\n\n  \n0002-承接\n', 'utf-8')
    const compiled = await compile([
      loop('write', { kind: 'manifest', file: '总纲/章节清单.md' }, [task('body', { writes: ['正文/{{item.name}}.txt'] })]),
    ])
    expect(compiled.plan.units.map(unit => unit.item?.label)).toEqual(['0001-开端', '0002-承接'])
  })

  it('volumes 源按卷纲目录枚举卷名', async () => {
    await mkdir(join(cwd, '卷纲'), { recursive: true })
    await writeFile(join(cwd, '卷纲', '第一卷.md'), 'x', 'utf-8')
    await writeFile(join(cwd, '卷纲', '第二卷.md'), 'x', 'utf-8')
    const compiled = await compile([
      loop('vol', { kind: 'volumes' }, [task('part', { writes: ['卷纲/{{item.name}}.md'] })]),
    ])
    expect(compiled.plan.units.map(unit => unit.item?.label)).toEqual(['第一卷', '第二卷'])
  })
})

describe('计划快照', () => {
  it('计划含单元数、预计模型调用与涉及章节', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', '0001-开端.txt'), '正文', 'utf-8')
    const compiled = await compile([
      loop('write', { kind: 'chapters', from: 'body' }, [task('body', { writes: ['正文/{{item.name}}.txt'] })]),
    ])
    expect(compiled.plan.estimate.unitCount).toBe(1)
    expect(compiled.plan.estimate.modelCallEstimate).toBe(1)
    expect(compiled.plan.estimate.chapters).toContain('正文/0001-开端.txt')
  })

  it('运行输入进入指纹（目标本身保持声明原样）', async () => {
    const compiled = await compile([task('a', { goal: '按 {{input}} 写' })], { input: '一段灵感' })
    expect(compiled.plan.units[0].task.goal).toBe('按 {{input}} 写')
    expect(compiled.plan.units[0].fingerprint).toBeTruthy()
  })

  it('已声明输出内容参与范围判定（only: missing 时已有产物被剔除）', async () => {
    await mkdir(join(cwd, '资料库'), { recursive: true })
    await writeFile(join(cwd, '资料库', '甲.md'), '已写内容', 'utf-8')
    const compiled = await compile(
      [loop('l', { kind: 'items', items: ['甲'] }, [task('a', { writes: ['资料库/{{item.name}}.md'] })], { select: { only: 'missing' } })],
      {},
    )
    expect(compiled.plan.units).toHaveLength(0)
  })
})
