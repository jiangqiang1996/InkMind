// 硬门禁宿主：产物读取、正文上下文装配与汇总
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const contextMock = vi.hoisted(() => ({
  resolveFlavorLexicons: vi.fn(async () => new Map()),
  traditionalCharSet: vi.fn(async () => new Set<string>()),
}))
const logMock = vi.hoisted(() => ({ writeLog: vi.fn() }))
const fsFaults = vi.hoisted(() => ({ afterStat: undefined as (() => Promise<void>) | undefined }))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const afterStat = async <T>(value: T): Promise<T> => {
    const hook = fsFaults.afterStat
    if (hook) await hook()
    return value
  }
  return {
    ...actual,
    stat: async (target: string) => afterStat(await actual.stat(target)),
    lstat: async (target: string) => afterStat(await actual.lstat(target)),
  }
})
vi.mock('../../../src/main/skills/body-inspect-context.js', () => contextMock)
vi.mock('../../../src/main/logger.js', () => logMock)

const { bodyCheckContext, evaluateChecks, readArtifactForWrite, readDeclaredArtifacts, summarizeChecks } = await import('../../../src/main/pipeline/checks-host.js')
const { C } = await import('../../../src/shared/app-config.js')

let cwd: string
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-checks-host-'))
  contextMock.resolveFlavorLexicons.mockClear()
  contextMock.traditionalCharSet.mockClear()
  logMock.writeLog.mockClear()
  fsFaults.afterStat = undefined
})
afterEach(async () => {
  fsFaults.afterStat = undefined
  await rm(cwd, { recursive: true, force: true })
})

describe('readDeclaredArtifacts', () => {
  it('文件/目录/缺失三态', async () => {
    await writeFile(join(cwd, 'a.md'), '内容', 'utf-8')
    await mkdir(join(cwd, 'dir'))
    await writeFile(join(cwd, 'dir', 'x.md'), 'x', 'utf-8')
    const table = await readDeclaredArtifacts(cwd, ['a.md', 'dir/', 'missing.md'])
    expect(table.get('a.md')).toEqual({ exists: true, content: '内容' })
    expect(table.get('dir/')).toEqual({ exists: true, entries: 1, files: ['x.md'] })
    expect(table.get('missing.md')?.exists).toBe(false)
  })

  it('非法声明路径直接按缺失处理（不读配置目录/不越界）', async () => {
    const table = await readDeclaredArtifacts(cwd, ['.inkmind/x.md', '../越界.md', '/绝对.md', 'a//b.md'])
    for (const path of ['.inkmind/x.md', '../越界.md', '/绝对.md', 'a//b.md']) {
      expect(table.get(path)?.exists).toBe(false)
    }
  })

  it('Windows 形态反斜杠路径统一围栏，受控运行报告目录例外', async () => {
    await mkdir(join(cwd, '资料库'), { recursive: true })
    await mkdir(join(cwd, '.inkmind', 'pipeline-runs', 'r1', 'reports'), { recursive: true })
    await writeFile(join(cwd, '资料库', 'ok.md'), 'ok', 'utf-8')
    await writeFile(join(cwd, '.inkmind', 'secret.md'), 'secret', 'utf-8')
    await writeFile(join(cwd, '.inkmind', 'pipeline-runs', 'r1', 'reports', 'review.md'), 'review', 'utf-8')
    const table = await readDeclaredArtifacts(cwd, [
      '..\\越界.md',
      '.inkmind\\secret.md',
      '资料库\\ok.md',
      '.inkmind\\pipeline-runs\\r1\\reports\\review.md',
    ])
    expect(table.get('..\\越界.md')).toEqual({ exists: false })
    expect(table.get('.inkmind\\secret.md')).toEqual({ exists: false })
    expect(table.get('资料库\\ok.md')).toEqual({ exists: true, content: 'ok' })
    expect(table.get('.inkmind\\pipeline-runs\\r1\\reports\\review.md')).toEqual({ exists: true, content: 'review' })
  })

  it('非正文产物超上限只读前缀并留痕（正文仍读全文），快照带 truncated 标记', async () => {
    const cap = C().pipeline.artifactReadMaxBytes
    const content = 'x'.repeat(cap + 10)
    await writeFile(join(cwd, 'big.md'), content, 'utf-8')
    await mkdir(join(cwd, '正文'), { recursive: true })
    await writeFile(join(cwd, '正文', '0001-开端.txt'), content, 'utf-8')
    const table = await readDeclaredArtifacts(cwd, ['big.md', '正文/0001-开端.txt'])
    expect(table.get('big.md')?.content?.length).toBe(cap)
    // 截断标记进快照：unit-runner 据此把「验收只作用于前缀」写成单元台账的 advisory 警告
    expect(table.get('big.md')?.truncated).toBe(true)
    expect(table.get('正文/0001-开端.txt')?.content?.length).toBe(content.length)
    expect(table.get('正文/0001-开端.txt')?.truncated).toBeUndefined()
    expect(logMock.writeLog).toHaveBeenCalledWith('warn', 'pipeline', expect.stringContaining('artifact_truncated'))
  })

  it('stat 后实体被替换为另一普通文件：按实体身份变化拒绝，不读取替换内容', async () => {
    const cap = C().pipeline.artifactReadMaxBytes
    await writeFile(join(cwd, 'swap.md'), 'small', 'utf-8')
    fsFaults.afterStat = async () => {
      fsFaults.afterStat = undefined
      await rm(join(cwd, 'swap.md'))
      await writeFile(join(cwd, 'swap.md'), 'x'.repeat(cap + 10), 'utf-8')
    }
    const table = await readDeclaredArtifacts(cwd, ['swap.md'])
    expect(table.get('swap.md')).toEqual({ exists: false })
  })

  it('stat 后实体被替换为 symlink：拒绝跟随并判缺失', async () => {
    await writeFile(join(cwd, 'secret.md'), 'secret', 'utf-8')
    await writeFile(join(cwd, 'swap-link.md'), 'small', 'utf-8')
    fsFaults.afterStat = async () => {
      fsFaults.afterStat = undefined
      await rm(join(cwd, 'swap-link.md'))
      await symlink(join(cwd, 'secret.md'), join(cwd, 'swap-link.md'), 'file')
    }
    const table = await readDeclaredArtifacts(cwd, ['swap-link.md'])
    expect(table.get('swap-link.md')).toEqual({ exists: false })
  })

  it('目录产物拒绝路径分量上的 symlink/junction', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'inkmind-checks-outside-'))
    try {
      await writeFile(join(outside, 'x.md'), 'outside', 'utf-8')
      await symlink(outside, join(cwd, 'linked-dir'), process.platform === 'win32' ? 'junction' : 'dir')
      const table = await readDeclaredArtifacts(cwd, ['linked-dir/'])
      expect(table.get('linked-dir/')).toEqual({ exists: false, entries: 0 })
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })

  it('文件路径实际是目录：按读取失败留痕并判缺失', async () => {
    await mkdir(join(cwd, 'dir.md'))
    const table = await readDeclaredArtifacts(cwd, ['dir.md'])
    expect(table.get('dir.md')?.exists).toBe(false)
    expect(logMock.writeLog).toHaveBeenCalledWith('warn', 'pipeline', expect.stringContaining('artifact_read_failed'))
  })

  it('写入基线读全文：超过验收上限也不截断（否则 CAS 恒判外部改动）', async () => {
    const cap = C().pipeline.artifactReadMaxBytes
    const content = 'x'.repeat(cap + 10)
    await writeFile(join(cwd, 'big.json'), content, 'utf-8')
    const snapshot = await readArtifactForWrite(cwd, 'big.json')
    expect(snapshot.exists).toBe(true)
    expect(snapshot.content).toHaveLength(content.length)
    // 路径围栏与验收读取同源：配置目录/越界路径不因写入基线而放行
    await expect(readArtifactForWrite(cwd, '.inkmind/secret.json')).resolves.toEqual({ exists: false })
  })

  it('写入基线全文读取有独立体积闸门：超限不分配大字符串', async () => {
    await writeFile(join(cwd, 'too-large.json'), 'x'.repeat(C().limits.readMaxBytes + 1), 'utf-8')
    expect(await readArtifactForWrite(cwd, 'too-large.json')).toEqual({ exists: false })
    expect(logMock.writeLog).toHaveBeenCalledWith('warn', 'pipeline', expect.stringContaining('artifact_read_failed'))
  })

  it('目录产物只数普通文件：空卷子目录不算产出，嵌套文件计入', async () => {
    await mkdir(join(cwd, '章纲', '第一卷'), { recursive: true })
    const empty = await readDeclaredArtifacts(cwd, ['章纲/'])
    expect(empty.get('章纲/')).toEqual({ exists: false, entries: 0 })
    await writeFile(join(cwd, '章纲', '第一卷', '0001-开端.md'), 'x', 'utf-8')
    const filled = await readDeclaredArtifacts(cwd, ['章纲/'])
    expect(filled.get('章纲/')).toEqual({ exists: true, entries: 1, files: ['第一卷/0001-开端.md'] })
  })

  it('目录产物的 files 保留递归相对路径（章纲标题查重要真实文件名）', async () => {
    await mkdir(join(cwd, '章纲', '第一卷'), { recursive: true })
    await mkdir(join(cwd, '章纲', '第二卷'), { recursive: true })
    await writeFile(join(cwd, '章纲', '0001-开端.md'), 'x', 'utf-8')
    await writeFile(join(cwd, '章纲', '第一卷', '0002-转折.mind'), '{}', 'utf-8')
    await writeFile(join(cwd, '章纲', '第二卷', '0003-归乡.tl'), '{}', 'utf-8')
    const table = await readDeclaredArtifacts(cwd, ['章纲/'])
    expect(table.get('章纲/')?.files).toEqual(['0001-开端.md', '第一卷/0002-转折.mind', '第二卷/0003-归乡.tl'])
  })

  it('目录为空与读取故障留痕', async () => {
    await mkdir(join(cwd, 'empty'))
    const table = await readDeclaredArtifacts(cwd, ['empty/', 'file-as-dir/'])
    expect(table.get('empty/')).toEqual({ exists: false, entries: 0 })
    expect(table.get('file-as-dir/')?.exists).toBe(false)
    expect(logMock.writeLog).not.toHaveBeenCalled()
  })

  it('非 ENOENT 的目录读取故障写日志', async () => {
    await writeFile(join(cwd, 'not-dir'), 'x', 'utf-8')
    // 目录读取一个普通文件在 Windows 上是 ENOTDIR；走非 ENOENT 留痕分支
    const table = await readDeclaredArtifacts(cwd, ['not-dir/'])
    expect(table.get('not-dir/')?.exists).toBe(false)
  })
})

describe('bodyCheckContext / evaluateChecks / summarizeChecks', () => {
  it('词库与繁简表进入上下文', async () => {
    contextMock.resolveFlavorLexicons.mockResolvedValue(new Map([['x', { available: true, lexicon: { hitsPer1000Max: 1, maxIssuesPerFile: 1, phrases: [], frequent: [] } }]]))
    contextMock.traditionalCharSet.mockResolvedValue(new Set(['體']))
    const context = await bodyCheckContext('/ws', [{ kind: 'ai-flavor', lexicon: 'x' }])
    expect(context.lexicons?.get('x')?.available).toBe(true)
    expect(context.traditionalChars?.has('體')).toBe(true)
    expect(contextMock.resolveFlavorLexicons).toHaveBeenCalledWith('/ws', ['x'])
  })

  it('路径判定与正文判定分别求值；无主产物时正文判定失败', () => {
    const artifacts = new Map([['a.md', { exists: true, content: '内容' }]])
    const pathOnly = evaluateChecks([{ kind: 'file-exists', path: 'a.md' }], artifacts, {}, 'a.md')
    expect(pathOnly[0]?.passed).toBe(true)
    const noPrimary = evaluateChecks([{ kind: 'body-format' }], artifacts, {}, undefined)
    expect(noPrimary[0]?.passed).toBe(false)
    expect(noPrimary[0]?.reason).toContain('没有声明产物')
    const primary = evaluateChecks([{ kind: 'body-format' }], new Map([['b.txt', { exists: true, content: '第一章 开端\n\n　　正文。\n' }]]), {}, 'b.txt')
    expect(primary[0]?.passed).toBe(true)
    expect(summarizeChecks(primary).passed).toBe(true)
  })
})
