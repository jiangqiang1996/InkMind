// 工作项集枚举（work-set-resolver.ts）：六种来源的求值口径与产物路径推导
//
// 钉住几条「不是章节/不是一卷」的判定：章号文件名契约是硬前提（解析不出章号即不参与逐章循环），
// 卷枚举里子目录内的文件不算独立一卷、非大纲三格式文件不算卷纲；卷作用域内的 chapters 自动收敛为当前卷。
// 另钉住章纲/卷纲扩三扩展名（.md/.mind/.tl）后三类文件同样进入枚举。
// 另外钉住「已满足」判定的产物路径推导：模板里出现 item 之外的占位符即视为无法解析。
//
// 清单源（manifest）另钉一组硬约束：清单缺失且不由本流水线产出时编译期硬拒（缺失≠空集），
// 且拒绝理由必须可执行——点名文件、说清不放行的原因、给出两条出路（用户报出的缺陷：
// 干跑预览只显示「清单文件不存在或已被移动」，作者既不知是哪个文件也不知该做什么）。
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const logMock = vi.hoisted(() => ({ writeLog: vi.fn() }))
vi.mock('../../../src/main/logger.js', () => ({ writeLog: logMock.writeLog }))

const { declaredArtifactPaths, resolveWorkSet } = await import('../../../src/main/pipeline/work-set-resolver.js')
import type { WorkItemCandidate } from '../../../src/shared/pipeline/work-sets.js'

/** 测试侧便捷读取：首个可解析的产物路径（生产只使用 declaredArtifactPaths） */
function declaredArtifactPath(writes: readonly string[], candidate: WorkItemCandidate): string | undefined {
  return declaredArtifactPaths(writes, candidate)[0]
}

let cwd: string

const context = (scope: string[] = [], scopeKinds: string[] = []): Parameters<typeof resolveWorkSet>[3] => ({
  cwd,
  scope,
  scopeKinds: scopeKinds as Parameters<typeof resolveWorkSet>[3]['scopeKinds'],
  isSatisfied: () => false,
})

const labelsOf = async (source: Parameters<typeof resolveWorkSet>[0], scope: string[] = [], scopeKinds: string[] = []): Promise<string[]> => {
  const { items } = await resolveWorkSet(source, undefined, undefined, context(scope, scopeKinds), ['循环区块'])
  return items.map(item => item.label)
}

beforeEach(async () => {
  logMock.writeLog.mockClear()
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-wset-'))
})

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})

describe('scripts 来源：剧本/大纲 与 剧本/正文 的集号契约', () => {
  it('剧本大纲认三格式，脚本正文只认 .script；目录条目不参与', async () => {
    await mkdir(join(cwd, '剧本', '大纲'), { recursive: true })
    await mkdir(join(cwd, '剧本', '正文', '子目录'), { recursive: true })
    await writeFile(join(cwd, '剧本', '大纲', '0001-开端.md'), '大纲', 'utf-8')
    await writeFile(join(cwd, '剧本', '大纲', '0002-承接.mind'), '{}', 'utf-8')
    await writeFile(join(cwd, '剧本', '大纲', '随笔.md'), '不是集', 'utf-8')
    await writeFile(join(cwd, '剧本', '正文', '0001-开端.script'), '剧本', 'utf-8')
    await writeFile(join(cwd, '剧本', '正文', '0002-承接.txt'), '不是剧本', 'utf-8')
    expect(await labelsOf({ kind: 'scripts', from: 'outline' })).toEqual(['0001-开端', '0002-承接'])
    expect(await labelsOf({ kind: 'scripts', from: 'body' })).toEqual(['0001-开端'])
  })

  it('小说项目无 剧本/ 目录时回退读取 资料库/来源剧本/ 大纲与正文', async () => {
    await mkdir(join(cwd, '资料库', '来源剧本', '大纲'), { recursive: true })
    await mkdir(join(cwd, '资料库', '来源剧本', '正文'), { recursive: true })
    await writeFile(join(cwd, '资料库', '来源剧本', '大纲', '0001-夜雨.md'), '# 第1集大纲\n', 'utf-8')
    await writeFile(join(cwd, '资料库', '来源剧本', '正文', '0001-夜雨.script'), '〔集〕第1集 夜雨\n', 'utf-8')
    expect(await labelsOf({ kind: 'scripts', from: 'outline' })).toEqual(['0001-夜雨'])
    expect(await labelsOf({ kind: 'scripts', from: 'body' })).toEqual(['0001-夜雨'])
    // 本源项目目录存在时优先枚举本源，不混入参考资料
    await mkdir(join(cwd, '剧本', '正文'), { recursive: true })
    await writeFile(join(cwd, '剧本', '正文', '0002-本源.script'), '〔集〕第2集 本源\n', 'utf-8')
    expect(await labelsOf({ kind: 'scripts', from: 'body' })).toEqual(['0002-本源'])
  })

  it('缺目录返回空集并给出剧本专属提示', async () => {
    const result = await resolveWorkSet({ kind: 'scripts', from: 'body' }, undefined, undefined, context(), ['循环区块'])
    expect(result.items).toEqual([])
    expect(result.diagnostics[0]?.message).toContain('剧本正文尚未落盘')
  })

  it('剧本目录条目超过上限时返回可执行诊断，不抛穿', async () => {
    const body = join(cwd, '剧本', '正文')
    await mkdir(body, { recursive: true })
    await Promise.all(Array.from({ length: 501 }, (_, index) =>
      writeFile(join(body, `${String(index + 1).padStart(4, '0')}-超限.script`), '△ x。', 'utf-8')))
    const result = await resolveWorkSet({ kind: 'scripts', from: 'body' }, undefined, undefined, context(), ['循环区块'])
    expect(result.items).toEqual([])
    expect(result.diagnostics[0]?.message).toContain('工作项超过上限')
  })
})

describe('chapters 来源：章号文件名契约是硬前提', () => {
  it('解析不出章号的文件不参与逐章循环（超短成篇稿不会混进章节循环）', async () => {
    await mkdir(join(cwd, '章纲'), { recursive: true })
    await writeFile(join(cwd, '章纲', '0001-开端.md'), '章纲', 'utf-8')
    await writeFile(join(cwd, '章纲', '随笔.md'), '不是章节', 'utf-8')
    expect(await labelsOf({ kind: 'chapters', from: 'outline' })).toEqual(['0001-开端'])
  })

  it('无卷作用域时返回全部章节（顶层循环不收敛）', async () => {
    await mkdir(join(cwd, '正文', '第一卷'), { recursive: true })
    await writeFile(join(cwd, '正文', '0001-开端.txt'), '甲', 'utf-8')
    await writeFile(join(cwd, '正文', '第一卷', '0002-承接.txt'), '乙', 'utf-8')
    expect(await labelsOf({ kind: 'chapters', from: 'body' })).toEqual(['0001-开端', '第一卷/0002-承接'])
  })

  it('有卷作用域时自动收敛为当前卷的章（嵌套循环零配置）', async () => {
    await mkdir(join(cwd, '正文', '第一卷'), { recursive: true })
    await mkdir(join(cwd, '正文', '第二卷'), { recursive: true })
    await writeFile(join(cwd, '正文', '第一卷', '0001-开端.txt'), '甲', 'utf-8')
    await writeFile(join(cwd, '正文', '第二卷', '0002-承接.txt'), '乙', 'utf-8')
    expect(await labelsOf({ kind: 'chapters', from: 'body' }, ['第一卷'], ['volumes'])).toEqual(['第一卷/0001-开端'])
  })

  it('非 volumes 外层作用域不把标签当卷名（清单循环里的 chapters 照常枚举全部章）', async () => {
    await mkdir(join(cwd, '正文', '第一卷'), { recursive: true })
    await writeFile(join(cwd, '正文', '第一卷', '0001-开端.txt'), '甲', 'utf-8')
    expect(await labelsOf({ kind: 'chapters', from: 'body' }, ['记录一'], ['manifest'])).toEqual(['第一卷/0001-开端'])
  })

  it('作用域末段为空标签时按「无卷」处理（不把章节全过滤掉）', async () => {
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', '0001-开端.txt'), '甲', 'utf-8')
    expect(await labelsOf({ kind: 'chapters', from: 'body' }, [''])).toEqual(['0001-开端'])
  })

  it('章纲扩三种扩展名：.mind/.tl 章纲同样进入逐章循环（唯一映射表 outlineExtensions）', async () => {
    await mkdir(join(cwd, '章纲'), { recursive: true })
    await writeFile(join(cwd, '章纲', '0001-开端.md'), '散文章纲', 'utf-8')
    await writeFile(join(cwd, '章纲', '0002-暗流.mind'), '- 起\n- 承\n', 'utf-8')
    await writeFile(join(cwd, '章纲', '0003-收束.tl'), '# 时间轴\n## 前日\n', 'utf-8')
    expect(await labelsOf({ kind: 'chapters', from: 'outline' }))
      .toEqual(['0001-开端', '0002-暗流', '0003-收束'])
  })
})

describe('volumes 来源：一层条目才算一卷', () => {
  beforeEach(async () => {
    await mkdir(join(cwd, '卷纲', '第三卷'), { recursive: true })
    await writeFile(join(cwd, '卷纲', '第一卷.md'), 'x', 'utf-8')
    await writeFile(join(cwd, '卷纲', '第二卷.txt'), '不是卷纲', 'utf-8')
    await writeFile(join(cwd, '卷纲', '第三卷', '0001-开端.md'), '子目录内的章节', 'utf-8')
  })

  it('md 文件去扩展名、子目录取目录名；非大纲三格式文件与子目录内文件都不算卷', async () => {
    expect(await labelsOf({ kind: 'volumes' })).toEqual(['第一卷', '第三卷'])
  })

  it('卷纲扩三种扩展名：.mind/.tl 卷纲文件同样算一卷', async () => {
    await writeFile(join(cwd, '卷纲', '第五卷.mind'), '- x', 'utf-8')
    await writeFile(join(cwd, '卷纲', '第六卷.tl'), '# 时间轴', 'utf-8')
    expect(await labelsOf({ kind: 'volumes' })).toEqual(['第一卷', '第三卷', '第五卷', '第六卷'])
  })

  it('条目形态取目录/文件事实：含点的目录名算一卷、无扩展名文件不算卷（不再用点号推断）', async () => {
    await mkdir(join(cwd, '卷纲', '第四卷.v2'), { recursive: true })
    await writeFile(join(cwd, '卷纲', '第五卷'), '无扩展名文件', 'utf-8')
    expect(await labelsOf({ kind: 'volumes' })).toEqual(['第一卷', '第三卷', '第四卷.v2'])
  })

  it('空目录即空集（缺省即缺省，不报错）', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'inkmind-wset-empty-'))
    try {
      await mkdir(join(empty, '卷纲'), { recursive: true })
      const { items } = await resolveWorkSet({ kind: 'volumes' }, undefined, undefined, { cwd: empty, scope: [], isSatisfied: () => false }, ['卷循环'])
      expect(items).toEqual([])
    } finally {
      await rm(empty, { recursive: true, force: true })
    }
  })
})

describe('范围控制后清空即留诊断（空集合法但要说清原因）', () => {
  it('位置区间在真实磁盘上生效：后 N 项 / 第 M–N 项按自然序取项', async () => {
    await mkdir(join(cwd, '章纲'), { recursive: true })
    for (const name of ['0001-一', '0002-二', '0003-三', '0004-四', '0005-五']) {
      await writeFile(join(cwd, '章纲', `${name}.md`), '章纲', 'utf-8')
    }
    const source = { kind: 'chapters' as const, from: 'outline' as const }
    const labelsOf = async (select: { from?: number; limit?: number }): Promise<string[]> =>
      (await resolveWorkSet(source, select, undefined, context(), ['章节循环'])).items.map(item => item.label)
    // 后 2 项
    expect(await labelsOf({ from: 2 })).toEqual(['0004-四', '0005-五'])
    // 第 2–3 项
    expect(await labelsOf({ from: 2, limit: 2 })).toEqual(['0002-二', '0003-三'])
    // 前 2 项
    expect(await labelsOf({ limit: 2 })).toEqual(['0001-一', '0002-二'])
    // 起点越界 = 空集 + 诊断
    const beyond = await resolveWorkSet(source, { from: 99, limit: 2 }, undefined, context(), ['章节循环'])
    expect(beyond.items).toEqual([])
    expect(beyond.diagnostics.length).toBeGreaterThan(0)
  })

  it('limit: 0 即零工作项，并给出可读诊断', async () => {
    await mkdir(join(cwd, '章纲'), { recursive: true })
    await writeFile(join(cwd, '章纲', '0001-开端.md'), '章纲', 'utf-8')
    const { items, diagnostics } = await resolveWorkSet(
      { kind: 'chapters', from: 'outline' },
      { limit: 0 },
      undefined,
      context(),
      ['章节循环'],
    )
    expect(items).toEqual([])
    expect(diagnostics).toEqual([{ blockPath: ['章节循环'], message: '范围控制后无工作项（源共 1 项）' }])
  })

  it('枚举源本身为空时留一条可执行诊断（空集合法但要说清原因）', async () => {
    const { items, diagnostics } = await resolveWorkSet({ kind: 'chapters', from: 'body' }, undefined, undefined, context(), ['正文循环'])
    expect(items).toEqual([])
    expect(diagnostics).toEqual([{
      blockPath: ['正文循环'],
      message: '正文尚未落盘：本轮不展开该循环（目标章节生成后再次运行即可续写）',
    }])
  })

  it('章纲尚未落盘时按「两阶段」给出诊断（正文循环工作集来源为章纲）', async () => {
    const { items, diagnostics } = await resolveWorkSet({ kind: 'chapters', from: 'outline' }, undefined, undefined, context(), ['正文循环'])
    expect(items).toEqual([])
    expect(diagnostics[0].message).toContain('章纲尚未落盘')
  })
})

describe('manifest 来源：缺失 = 空集 + 警告', () => {
  it('缺失不抛错：返回空集与可执行诊断', async () => {
    const { items, diagnostics } = await resolveWorkSet(
      { kind: 'manifest', file: '总纲/章节清单.md' }, undefined, undefined, context(), ['章节循环'],
    )
    expect(items).toEqual([])
    expect(diagnostics[0]?.message).toContain('清单文件')
    expect(diagnostics[0]?.message).toContain('再次运行')
  })

  it('缺失也留痕：日志带文件与区块路径', async () => {
    await resolveWorkSet({ kind: 'manifest', file: '总纲/章节清单.md' }, undefined, undefined, context(), ['章节循环'])
    expect(logMock.writeLog).toHaveBeenCalledWith(
      'warn',
      'pipeline',
      expect.stringContaining('manifest_missing'),
    )
    const logged = logMock.writeLog.mock.calls.at(-1)?.[2] ?? ''
    expect(logged).toContain('总纲/章节清单.md')
    expect(logged).toContain('章节循环')
  })

  it('范围参数不影响缺失空集', async () => {
    const { items } = await resolveWorkSet(
      { kind: 'manifest', file: '总纲/章节清单.md' }, { only: 'missing' }, { limit: 3, only: 'missing' }, context(), ['章节循环'],
    )
    expect(items).toEqual([])
  })

  it('清单在场时逐行枚举（卷名前缀条目照抄，{{item.name}} 直接落到卷内路径）', async () => {
    await mkdir(join(cwd, '总纲'), { recursive: true })
    await writeFile(join(cwd, '总纲', '章节清单.md'), '第一卷/0001-开端\n第一卷/0002-承接\n', 'utf-8')
    const { items } = await resolveWorkSet(
      { kind: 'manifest', file: '总纲/章节清单.md' }, undefined, undefined, context(), ['章节循环'],
    )
    expect(items.map(item => item.label)).toEqual(['第一卷/0001-开端', '第一卷/0002-承接'])
    // 清单行即产物路径的段：分卷写法必须原样带进 {{item.name}}（否则产物落到 章纲/ 根下、与已有章纲不同构）
    expect(declaredArtifactPath(['章纲/{{item.name}}.md'], items[0])).toBe('章纲/第一卷/0001-开端.md')
  })

  it('清单路径不可读（非缺失故障，指向目录）时照常上抛', async () => {
    await mkdir(join(cwd, '总纲'), { recursive: true })
    await expect(resolveWorkSet(
      { kind: 'manifest', file: '总纲' }, undefined, undefined, context(), ['章节循环'],
    )).rejects.toThrow(/清单文件/)
  })
})

describe('declaredArtifactPath：产物路径按项替换', () => {
  const chapter = (label: string, path: string): WorkItemCandidate => ({ label, path })

  it('item.name 与 item.file 各自替换', () => {
    expect(declaredArtifactPath(['正文/{{item.name}}.txt'], chapter('0001-开端', '正文/0001-开端.txt')))
      .toBe('正文/0001-开端.txt')
    expect(declaredArtifactPath(['章纲/{{item.file}}'], chapter('0001-开端', '章纲/0001-开端.md')))
      .toBe('章纲/章纲/0001-开端.md')
  })

  it('无文件实体的项回退为标签（清单行与常量目录枚举项）', () => {
    expect(declaredArtifactPath(['总纲/{{item.file}}.md'], { label: '甲' })).toBe('总纲/甲.md')
  })

  it('分隔符与前导 ./ 归一（同一产物不因写法不同而被当成两个路径）', () => {
    expect(declaredArtifactPath(['.\\正文\\{{item.name}}.txt'], { label: '甲' })).toBe('正文/甲.txt')
  })

  it('含无法解析的占位符即无法证明整项已满足：返回空数组按未满足处理（含运行输入 {{input}}）', () => {
    // 只静默跳过该条会让其余产物在场即判「已满足」，{{input}} 产物在 only:'missing' 下永远不补写
    expect(declaredArtifactPaths(['正文/{{item.name}}/{{未知}}.txt'], { label: '甲' })).toEqual([])
    expect(declaredArtifactPaths(['正文/{{item.name}}.txt', '资料/{{input}}.md'], { label: '甲' })).toEqual([])
  })

  it('没有声明任何输出即无法推导产物路径', () => {
    expect(declaredArtifactPath([], { label: '甲' })).toBeUndefined()
  })
})
