// 流水线定义存储（definition-store.ts）补充覆盖：声明校验的非法分支与读盘故障降级
//
// 与 definition-store.spec.ts 分工：那边钉住「合法形态原样通过 + CRUD 主闭环」，
// 这边钉住「每一类非法声明都有可读的中文原因」与「磁盘故障按空列表/未删成功处理」。
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  assertPipelineRunInput,
  createPipeline,
  deletePipeline,
  getPipeline,
  getPipelinesDir,
  listPipelines,
  validatePipelineBlocks,
} from '../../../src/main/pipeline/definition-store.js'
import { C } from '../../../src/shared/app-config.js'

/** 删除失败注入点（其余 fs 调用全部走真实实现，只把 rm 换成可编排的桩） */
const fsHooks = vi.hoisted(() => ({ rm: null as null | (() => Promise<void>) }))

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rm: ((...args: Parameters<typeof actual.rm>) =>
      (fsHooks.rm ? fsHooks.rm() : actual.rm(...args)) as Promise<void>) as typeof actual.rm,
  }
})

let cwd: string

const task = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: 'task', id, goal: '做点事', agentId: 'writer', ...extra,
})

const loop = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: 'loop', id: 'l', source: { kind: 'items', items: ['甲'] }, children: [task('inner')], ...extra,
})

const group = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: 'group', id: 'g', mode: 'sequence', children: [task('inner')], ...extra,
})

/** 以「只有一个区块」的最小树提交非法声明，返回编译期拒绝的中文原因 */
const rejectOf = (block: unknown): string => {
  try {
    validatePipelineBlocks([block] as unknown[])
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error('该声明本应被拒绝，但校验放行了')
}

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-dstore-'))
  fsHooks.rm = null
})

afterEach(async () => {
  fsHooks.rm = null
  await rm(cwd, { recursive: true, force: true })
})

describe('任务形态：旧字段不再被接受', () => {
  it('缺 goal 即拒绝（旧的 instruction 不再顶替目标）', () => {
    expect(rejectOf({ kind: 'task', id: 'a', agentId: 'writer', instruction: '做点事' })).toContain('任务目标无效')
  })

  it('旧字段被丢弃，只保留新模型字段（label/instruction/reads/checks/keeps/onFailure/gate/budgets）', () => {
    const parsed = validatePipelineBlocks([task('a', {
      label: '旧名', instruction: '旧指令', reads: [], checks: [], keeps: [], onFailure: 'degrade', gate: 'required', budgets: { infra: 2 }, auditOnly: true,
    })] as unknown[])[0] as unknown as Record<string, unknown>
    expect(parsed).toEqual({ kind: 'task', id: 'a', goal: '做点事', agentId: 'writer' })
  })

  it('执行模式枚举非法即拒绝', () => {
    expect(rejectOf(task('a', { mode: 'audit' }))).toContain('任务执行模式无效')
  })

  it('只读模式原样通过', () => {
    expect(validatePipelineBlocks([task('a', { mode: 'readonly' })] as unknown[])[0])
      .toMatchObject({ mode: 'readonly' })
  })
})

describe('枚举字段：未知取值即拒绝（不静默猜测）', () => {
  it('分组的模式', () => {
    expect(rejectOf(group({ mode: '串行' }))).toContain('分组模式无效')
  })

  it('循环的并发', () => {
    expect(rejectOf(loop({ concurrency: -1 }))).toContain('循环并发无效')
    expect(rejectOf(loop({ concurrency: 1.5 }))).toContain('循环并发无效')
  })

  it('循环范围的模式', () => {
    expect(rejectOf(loop({ select: { only: 'done' } }))).toContain('循环范围模式无效')
  })

  it('已有位置区间字段 from 保留，旧字段 to / order 不再保留', () => {
    const parsed = validatePipelineBlocks([loop({ select: { limit: 2, from: 3, to: '0010', order: 'reverse', only: 'unsatisfied' } })] as unknown[])[0] as unknown as { select: Record<string, unknown> }
    expect(parsed.select).toEqual({ limit: 2, from: 3, only: 'unsatisfied' })
  })

  it('工作项来源的形态', () => {
    expect(rejectOf(loop({ source: { kind: 'everything' } }))).toContain('工作项来源无效')
    expect(rejectOf(loop({ source: { kind: 'chapters', from: 'draft' } }))).toContain('工作项来源无效')
  })
})

describe('声明路径：含 NUL 即拒绝', () => {
  it('输出声明路径', () => {
    expect(rejectOf(task('a', { writes: ['正文/\0x.txt'] }))).toContain('输出声明路径无效')
  })

  it('工作项清单与匹配式', () => {
    expect(rejectOf(loop({ source: { kind: 'manifest', file: '总纲/\0清单.md' } }))).toContain('工作项来源清单无效')
    expect(rejectOf(loop({ source: { kind: 'files', baseDir: '章纲', match: '\0' } }))).toContain('工作项来源匹配式无效')
  })
})

describe('声明路径与编译期同一把尺（占位符白名单与规范段校验）', () => {
  it('拒绝首尾空白、未知占位符、空段与点段，合法模板归一为 POSIX 并保留占位符', () => {
    expect(rejectOf(task('a', { writes: [' 正文/x.md'] }))).toContain('首尾空白')
    expect(rejectOf(task('a', { writes: ['正文/{{unknown}}.md'] }))).toContain('无法解析的占位符')
    expect(rejectOf(task('a', { writes: ['正文//x.md'] }))).toContain('规范的工作空间相对路径')
    expect(rejectOf(task('a', { writes: ['正文/./x.md'] }))).toContain('规范的工作空间相对路径')
    expect(rejectOf(loop({ source: { kind: 'files', baseDir: ' 章纲', match: '*.md' } }))).toContain('首尾空白')
    expect(rejectOf(loop({ source: { kind: 'files', baseDir: '章纲', match: ' *.md' } }))).toContain('首尾空白')
    expect(rejectOf(loop({ source: { kind: 'files', baseDir: '章纲', match: '../*.md' } }))).toContain('匹配式无效')
    expect(rejectOf(loop({ source: { kind: 'files', baseDir: '章纲', match: 'a//*.md' } }))).toContain('匹配式无效')
    expect(rejectOf(loop({ source: { kind: 'files', baseDir: '章纲', match: 'C:/*.md' } }))).toContain('匹配式无效')
    expect(rejectOf(loop({ source: { kind: 'manifest', file: '总纲\\..\\x.md' } }))).toContain('工作空间相对路径')
    const parsed = validatePipelineBlocks([task('a', { writes: ['./正文\\{{item.name}}.md'] })] as unknown[])[0] as unknown as { writes: string[] }
    expect(parsed.writes).toEqual(['正文/{{item.name}}.md'])
  })

  it('动态创作运行输入边界拒绝非字符串、超长与 NUL', () => {
    expect(() => assertPipelineRunInput({})).not.toThrow()
    expect(() => assertPipelineRunInput({ input: '继续' })).not.toThrow()
    for (const input of [5, 'x'.repeat(C().pipeline.inputMaxLength + 1), '含\0空']) {
      expect(() => assertPipelineRunInput({ input: input as string })).toThrow('任务输入无效')
    }
  })
})

describe('非负整数判定：负数与非整数即拒绝', () => {
  it('循环范围上限', () => {
    expect(rejectOf(loop({ select: { limit: -1 } }))).toContain('循环范围上限无效')
    expect(rejectOf(loop({ select: { limit: 1.5 } }))).toContain('循环范围上限无效')
  })
})

describe('输出声明', () => {
  it('必须是非空数组且不超上限', () => {
    expect(rejectOf(task('a', { writes: [] }))).toContain('输出声明无效')
    expect(rejectOf(task('a', { writes: '正文/x.txt' }))).toContain('输出声明无效')
    const tooMany = Array.from({ length: C().pipeline.writesMaxLength + 1 }, (_, index) => `正文/${index}.txt`)
    expect(rejectOf(task('a', { writes: tooMany }))).toContain('输出声明无效')
  })
})

describe('启用标记与容器子级', () => {
  it('非布尔即拒绝（任务 / 循环 / 分组三处同口径）', () => {
    expect(rejectOf(task('a', { enabled: 'yes' }))).toContain('启用标记无效')
    expect(rejectOf(loop({ enabled: 'yes' }))).toContain('启用标记无效')
    expect(rejectOf(group({ enabled: 'yes' }))).toContain('启用标记无效')
  })

  it('子级必须是非空数组且不超上限', () => {
    expect(rejectOf(loop({ children: [] }))).toContain('区块子级无效')
    expect(rejectOf(group({ children: 'x' }))).toContain('区块子级无效')
    const tooMany = Array.from({ length: C().pipeline.blocksMaxLength + 1 }, (_, index) => task(`t${index}`))
    expect(rejectOf(group({ children: tooMany }))).toContain('区块子级无效')
  })

  it('顶层区块本身不是对象即拒绝（含数组形态）', () => {
    expect(rejectOf(null)).toContain('区块无效')
    expect(rejectOf([task('a')])).toContain('区块无效')
    expect(rejectOf('区块')).toContain('区块无效')
  })

  it('嵌套深度超上限即拒绝', () => {
    let nested: unknown = task('leaf')
    for (let level = 0; level < C().pipeline.blockMaxDepth; level += 1) nested = group({ id: `g${level}`, children: [nested] })
    expect(rejectOf(nested)).toContain('超过上限')
  })
})

describe('工作项来源六种形态', () => {
  const sourceOf = (source: unknown): unknown =>
    validatePipelineBlocks([loop({ source })] as unknown[])[0]

  it('files / catalog / manifest 原样通过', () => {
    expect(sourceOf({ kind: 'files', baseDir: '卷纲', match: '*' })).toMatchObject({ source: { kind: 'files', baseDir: '卷纲', match: '*' } })
    expect(sourceOf({ kind: 'catalog', key: '设计/世界观' })).toMatchObject({ source: { kind: 'catalog', key: '设计/世界观' } })
    expect(sourceOf({ kind: 'manifest', file: '总纲/章节清单.md' })).toMatchObject({ source: { kind: 'manifest' } })
  })

  it('files 的空匹配式即拒绝（会静默枚举零项）', () => {
    expect(rejectOf(loop({ source: { kind: 'files', baseDir: '卷纲', match: '' } }))).toContain('工作项来源匹配式无效')
  })

  it('catalog 与 manifest 的键与文件名非法即拒绝', () => {
    expect(rejectOf(loop({ source: { kind: 'catalog', key: 5 } }))).toContain('工作项来源键无效')
    expect(rejectOf(loop({ source: { kind: 'manifest', file: 5 } }))).toContain('工作项来源清单无效')
  })

  it('items 必须是 1..上限 的字符串数组', () => {
    expect(rejectOf(loop({ source: { kind: 'items', items: [] } }))).toContain('工作项来源无效')
    expect(rejectOf(loop({ source: { kind: 'items', items: '甲' } }))).toContain('工作项来源无效')
    expect(rejectOf(loop({ source: { kind: 'items', items: [5] } }))).toContain('工作项来源无效')
    const tooMany = Array.from({ length: C().pipeline.itemsMaxLength + 1 }, (_, index) => `第${index}项`)
    expect(rejectOf(loop({ source: { kind: 'items', items: tooMany } }))).toContain('工作项来源无效')
    expect(sourceOf({ kind: 'items', items: ['甲', '乙'] })).toMatchObject({ source: { items: ['甲', '乙'] } })
  })
})

describe('循环范围 select', () => {
  it('非对象即拒绝', () => {
    expect(rejectOf(loop({ select: [] }))).toContain('循环范围无效')
    expect(rejectOf(loop({ select: '前三章' }))).toContain('循环范围无效')
  })

  it('limit 与 only 逐项原样通过', () => {
    const parsed = validatePipelineBlocks([loop({
      select: { limit: 3, only: 'unsatisfied' },
    })] as unknown[])[0] as unknown as { select: Record<string, unknown> }
    expect(parsed.select).toEqual({ limit: 3, only: 'unsatisfied' })
  })

  it('三种范围模式原样通过', () => {
    for (const only of ['all', 'missing', 'unsatisfied'] as const) {
      expect(validatePipelineBlocks([loop({ select: { only } })] as unknown[])[0])
        .toMatchObject({ select: { only } })
    }
  })
})

describe('流水线描述', () => {
  it('超长、非字符串与含 NUL 即拒绝', async () => {
    await expect(createPipeline(cwd, { novelId: 'n1', name: '写章', description: 'x'.repeat(C().pipeline.descriptionMaxLength + 1), blocks: [task('a')] as unknown[] }))
      .rejects.toThrow(/流水线描述无效/)
    await expect(createPipeline(cwd, { novelId: 'n1', name: '写章', description: 5 as unknown as string, blocks: [task('a')] as unknown[] }))
      .rejects.toThrow(/流水线描述无效/)
    await expect(createPipeline(cwd, { novelId: 'n1', name: '写章', description: '含\0控制符', blocks: [task('a')] as unknown[] }))
      .rejects.toThrow(/流水线描述无效/)
  })
})

describe('磁盘上损坏的记录：逐条跳过而不是整目录失败', () => {
  const dir = (): string => getPipelinesDir(cwd)

  const writeRecord = async (file: string, body: unknown): Promise<void> => {
    await mkdir(dir(), { recursive: true })
    await writeFile(join(dir(), file), JSON.stringify(body), 'utf-8')
  }

  it('记录不是对象（含 JSON 数组）即忽略', async () => {
    await writeRecord('arr.json', ['不是记录'])
    await writeRecord('null.json', null)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(listPipelines(cwd, 'n1')).resolves.toEqual([])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('流水线记录结构无效'))
    warn.mockRestore()
  })

  it('关键字段无效（id / 时间戳）即忽略', async () => {
    await writeRecord('a.json', { id: '../越界', novelId: 'n1', createdAt: 'x', updatedAt: 'y', name: '甲', blocks: [task('t')] })
    await writeRecord('b.json', { id: 'ok', novelId: 'n1', createdAt: 1, updatedAt: 'y', name: '甲', blocks: [task('t')] })
    await writeRecord('c.json', { id: 'ok2', novelId: 'n1', createdAt: 'x', updatedAt: 1, name: '甲', blocks: [task('t')] })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(listPipelines(cwd, 'n1')).resolves.toEqual([])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('关键字段无效'))
    warn.mockRestore()
  })

  it('记录带往期书号（导入换新书号）照常读出并归一为当前小说', async () => {
    // 归属判据是定义文件所在目录，不是记录里的书号（导出→导入必然换新书号）
    await writeRecord('legacy.json', { id: 'legacy', novelId: '别的书', createdAt: 'x', updatedAt: 'y', name: '甲', blocks: [task('t')] })
    const listed = await listPipelines(cwd, 'n1')
    expect(listed.map(item => item.id)).toEqual(['legacy'])
    expect(listed[0].novelId).toBe('n1')
  })

  it('字段校验失败（区块树非法）即忽略并留痕', async () => {
    // 空区块树是合法的「还没编排」中间态（编排页新建入口建出的就是它），故用真正非法的树做反例
    await writeRecord('bad-blocks.json', {
      id: 'bad-blocks', novelId: 'n1', createdAt: 'x', updatedAt: 'y', name: '甲', blocks: [{ kind: '未知' }],
    })
    await writeRecord('bad-name.json', {
      id: 'bad-name', novelId: 'n1', createdAt: 'x', updatedAt: 'y',
      name: '名'.repeat(C().pipeline.nameMaxLength + 1), blocks: [task('t')],
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(listPipelines(cwd, 'n1')).resolves.toEqual([])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('字段校验失败'), expect.any(Error))
    warn.mockRestore()
  })

  it('空区块树记录照常读出（编排中间态必须能读回来）', async () => {
    await writeRecord('empty.json', {
      id: 'empty', novelId: 'n1', createdAt: 'x', updatedAt: 'y', name: '空树', blocks: [],
    })
    const listed = await listPipelines(cwd, 'n1')
    expect(listed.map(item => item.id)).toEqual(['empty'])
    expect(listed[0].blocks).toEqual([])
  })

  it('旧定义（缺 goal 的旧任务字段）加载即忽略并留痕', async () => {
    await writeRecord('legacy.json', {
      id: 'legacy', novelId: 'n1', createdAt: 'x', updatedAt: 'y', name: '旧定义',
      blocks: [{ kind: 'task', id: 'a', label: '正文', agentId: 'writer', instruction: '写正文' }],
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(listPipelines(cwd, 'n1')).resolves.toEqual([])
    warn.mockRestore()
  })

  it('非 .json 条目不参与解析', async () => {
    await mkdir(dir(), { recursive: true })
    await writeFile(join(dir(), '说明.txt'), '不是定义', 'utf-8')
    await expect(listPipelines(cwd, 'n1')).resolves.toEqual([])
  })

  it('按 updatedAt 倒序排列', async () => {
    const record = (id: string, updatedAt: string) => ({
      id, novelId: 'n1', createdAt: '2026-01-01T00:00:00.000Z', updatedAt,
      name: `流水线-${id}`, blocks: [task(`t-${id}`)],
    })
    await writeRecord('older.json', record('older', '2026-01-01T00:00:00.000Z'))
    await writeRecord('newer.json', record('newer', '2026-02-01T00:00:00.000Z'))
    expect((await listPipelines(cwd, 'n1')).map(item => item.id)).toEqual(['newer', 'older'])
  })
})

describe('读盘与删除的故障降级', () => {
  it('定义目录不可枚举（路径被占用成文件）时按空列表处理', async () => {
    await mkdir(join(cwd, '.inkmind'), { recursive: true })
    await writeFile(join(cwd, '.inkmind', C().paths.pipelinesDir), '不是目录', 'utf-8')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(listPipelines(cwd, 'n1')).resolves.toEqual([])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('流水线目录读取失败'), expect.anything())
    warn.mockRestore()
  })

  it('目录尚未创建即空列表且不报警（没有定义的新小说是常态）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(listPipelines(cwd, 'n1')).resolves.toEqual([])
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('按 id 读取时文件不可读即返回 null 并留痕', async () => {
    const dir = getPipelinesDir(cwd)
    await mkdir(join(dir, 'unreadable.json'), { recursive: true })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(getPipeline(cwd, 'n1', 'unreadable')).resolves.toBeNull()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('流水线读取失败'), expect.anything())
    warn.mockRestore()
  })

  it('按 id 读取时文件不存在即返回 null 且不报警', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(getPipeline(cwd, 'n1', '11111111-1111-4111-8111-111111111111')).resolves.toBeNull()
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('删除时移除失败即返回 false（原文件留在盘上，可重试）', async () => {
    const created = await createPipeline(cwd, { novelId: 'n1', name: '写章', blocks: [task('a')] as unknown[] })
    fsHooks.rm = () => Promise.reject(new Error('文件被占用'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(deletePipeline(cwd, 'n1', created.id)).resolves.toBe(false)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('流水线删除失败'), expect.anything())
    warn.mockRestore()
    fsHooks.rm = null
    // 原文件仍在，重试可成功
    expect(await getPipeline(cwd, 'n1', created.id)).not.toBeNull()
    expect((await readdir(getPipelinesDir(cwd))).length).toBe(1)
  })
})
