/**
 * 目录指南构建补充单测（src/main/agent/directory-guide.ts）
 *
 * 覆盖既有 directory-guide.spec 未触达的边界路径：
 * - renderDirectoryTree：清单祖先无法定位时整组自建目录跳过（脏清单防御）、空描述条目不追加描述尾注
 * - deriveSplitExamples：设计/ 子树无子目录时回退顶层「设计+章纲」；两者均缺席时示例为空、规则编号前移
 * - listSubDirs / scanWorkspaceFiles：ENOENT 静默处理、非 ENOENT 故障留痕（prefix 空 / 非空两侧）
 * - scanCustomDirs：入口上限复查、同层收集上限、递归归并上限、扫描深度上限
 * - scanWorkspaceFiles：文件预算 / 目录条目预算 / 并行分支入口预算三级剪枝、入口预算复查
 *
 * 清单树经 mock design-catalog 按用例注入（控制树形态触发回退分支）；
 * 扫描上限经常量快照临时替换为测试值（afterEach 恢复），断言取值均从 C() 派生，不硬编码业务常量。
 * 权限模型下没有按代理区分的路径范围，故本份一律以会话 cwd 为扫描根，不存在读范围过滤分支。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import type * as FsPromises from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildDirectoryGuide } from '../../../src/main/agent/directory-guide.js'
import type { CatalogTreeEntry } from '../../../src/shared/design-catalog.js'
import { C, setAppConstants } from '../../../src/shared/app-config.js'
import type { AppConstants } from '../../../src/shared/app-constants.js'
import { rmWithRetry } from '../../helpers/cleanup'

const { mockGetCatalogTree, mockReaddir, realFs } = vi.hoisted(() => ({
  mockGetCatalogTree: vi.fn(),
  mockReaddir: vi.fn(),
  realFs: { readdir: null as unknown },
}))

// 清单树按用例注入（真实清单恒含设计/章纲子树，无法触发派生回退与脏清单防御分支）
vi.mock('../../../src/shared/design-catalog.js', () => ({ getCatalogTree: mockGetCatalogTree }))

// 拦截 readdir：默认委托真实实现（临时工作空间照常走真实磁盘）；特定用例注入 EACCES 故障触发留痕分支
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  realFs.readdir = actual.readdir
  mockReaddir.mockImplementation((...args: unknown[]) => (realFs.readdir as (...a: unknown[]) => unknown)(...args))
  return { ...actual, readdir: mockReaddir }
})

function entry(path: string, depth: number, description = ''): CatalogTreeEntry {
  return { path, depth, description }
}

/** 基线清单树：设计/章纲/正文 三个顶层预设目录（目录名取自 C().dirNames） */
function baseTree(): CatalogTreeEntry[] {
  const d = C().dirNames
  return [entry(d.design, 0), entry(d.chapterOutline, 0, '章节大纲目录'), entry(d.mainText, 0, '正文目录')]
}

const USER_DIR_MARK = '用户自建目录'

/** 目录结构指南块（预算(directoryScanMaxDirs)只治理本块；现有内容清单块自有文件预算，
 *  全串断言会把清单块的合法条目误判为预算泄漏） */
function guideBlockOf(result: string): string {
  return result.split('【文件域现有内容】')[0]
}

/** 文件域现有内容清单块（目录结构指南块恒含全部自建目录，断言清单预算须切到本块） */
function existingBlockOf(result: string): string {
  const [head, tail] = result.split('【文件域现有内容】')
  return tail ?? head
}

describe('buildDirectoryGuide 补充边界', () => {
  let cwd = ''
  let originalConstants: AppConstants

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'inkmind-guide-extra-'))
    originalConstants = C()
    mockGetCatalogTree.mockReturnValue(baseTree())
    mockReaddir.mockReset()
    mockReaddir.mockImplementation((...args: unknown[]) => (realFs.readdir as (...a: unknown[]) => unknown)(...args))
  })

  afterEach(async () => {
    setAppConstants(originalConstants)
    vi.restoreAllMocks()
    if (cwd) await rmWithRetry(cwd)
  })

  /** 用测试值整体替换扫描上限（afterEach 恢复出厂快照） */
  function withLimits(overrides: Partial<AppConstants['limits']>): void {
    setAppConstants({ ...originalConstants, limits: { ...originalConstants.limits, ...overrides } })
  }

  /** 把某上限常量替换为按读取次序取值的序列：模拟扫描期间配置快照被替换（更深层调用读到更小上限，触发入口复查分支） */
  function withSeqLimit(key: 'directoryScanMaxFiles', seq: number[]): void {
    const limits = { ...originalConstants.limits }
    let reads = 0
    Object.defineProperty(limits, key, {
      get: () => seq[Math.min(reads++, seq.length - 1)],
      configurable: true,
      enumerable: true,
    })
    setAppConstants({ ...originalConstants, limits })
  }

  it('清单祖先无法定位时其自建目录组并入清单末尾渲染并留痕（脏清单防御）', async () => {
    const d = C().dirNames
    const tree = baseTree()
    tree.splice(1, 0, entry(`${d.design}/${d.worldview}`, 1, '世界观设定'))
    // 脏清单形态：路径存在于 catalogPaths（map 派生）但 findIndex 无法定位 → 该祖先组并入末尾渲染
    tree.findIndex = () => -1
    mockGetCatalogTree.mockReturnValue(tree)
    await mkdir(join(cwd, d.design, '自建资料'), { recursive: true })

    const result = await buildDirectoryGuide(cwd)

    // 描述为空的条目只有路径行（无「—— 描述」尾注）
    expect(result).toContain(`- ${d.design}/\n`)
    expect(result).toContain(`- ${d.design}/${d.worldview}/ —— 世界观设定`)
    // 祖先定位失败的自建目录不再静默消失：并入清单末尾（根组同点）渲染，warn 留痕
    expect(result).toContain(`${d.design}/自建资料/ ——（${USER_DIR_MARK}：`)
  })

  it('设计子树无子目录时拆分示例回退为顶层设计与章纲', async () => {
    const d = C().dirNames
    // 三个候选列表（世界观子树 / 设计二级 / 设计一级）均不足 2 项 → 回退顶层过滤
    mockGetCatalogTree.mockReturnValue([entry(d.design, 0), entry(d.chapterOutline, 0), entry(d.material, 0)])

    const result = await buildDirectoryGuide(cwd)

    expect(result).toContain(`${d.design}相关内容写入 ${d.design}/`)
    expect(result).toContain(`${d.chapterOutline}相关内容写入 ${d.chapterOutline}/`)
    // 示例非空 → 通用规则从 2 起编号
    expect(result).toContain('2. 优先使用预设子目录')
  })

  it('设计与章纲均缺席清单时拆分示例为空，规则编号前移', async () => {
    const d = C().dirNames
    mockGetCatalogTree.mockReturnValue([entry(d.mainText, 0), entry(d.material, 0)])

    const result = await buildDirectoryGuide(cwd)

    expect(result).not.toContain('相关内容写入')
    expect(result).toContain('1. 优先使用预设子目录')
    expect(result).toContain('4. 文件格式')
    // 格式判据按内容形态给、不绑目录：模型据此在任意目录选图格式，而不是按目录名硬选
    expect(result).toContain('选哪种看内容形态，不看所在目录')
    expect(result).toContain('思维导图')
    expect(result).toContain('时间轴')
    expect(result).toContain('角色关系图')
  })

  it('工作空间路径不存在时两处扫描静默按空处理（ENOENT 不留痕）', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await buildDirectoryGuide(join(cwd, 'definitely-missing'))

    expect(result).toContain('【目录结构指南】')
    expect(result).not.toContain('【文件域现有内容】')
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('工作空间路径是普通文件时扫描留痕非 ENOENT 故障并跳过', async () => {
    const fileCwd = join(cwd, 'plain-file.txt')
    await writeFile(fileCwd, '不是目录', 'utf-8')
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await buildDirectoryGuide(fileCwd)

    expect(result).toContain('【目录结构指南】')
    expect(result).not.toContain('【文件域现有内容】')
    const calls = warnSpy.mock.calls
    const fileScanWarn = calls.find(call => String(call[0]).includes('文件域目录读取失败'))
    expect(fileScanWarn).toBeDefined()
    // 顶层扫描 prefix 为空 → 留痕位置回退完整 cwd（prefix || cwd 的 cwd 侧）
    expect(fileScanWarn![1]).toBe(fileCwd)
  })

  it('预设子目录读取失败时留痕位置为相对前缀（prefix 非空侧）', async () => {
    const d = C().dirNames
    await mkdir(join(cwd, d.design), { recursive: true })
    mockReaddir.mockImplementation((...args: unknown[]) => {
      if (String(args[0]).endsWith(d.design)) {
        const err = new Error('权限不足') as NodeJS.ErrnoException
        err.code = 'EACCES'
        return Promise.reject(err)
      }
      return (realFs.readdir as (...a: unknown[]) => unknown)(...args)
    })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await buildDirectoryGuide(cwd)

    expect(result).toContain('【目录结构指南】')
    const fileScanWarn = warnSpy.mock.calls.find(call => String(call[0]).includes('文件域目录读取失败'))
    expect(fileScanWarn).toBeDefined()
    expect(fileScanWarn![1]).toBe(d.design)
  })

  it('现有内容清单覆盖文件域全树：根级文件与各预设子目录文件均以前缀拼接列出', async () => {
    const d = C().dirNames
    mockGetCatalogTree.mockReturnValue([entry(d.mainText, 0), entry(d.design, 0)])
    // 根下两个文件（同时触发文件名排序比较器）+ 两个预设目录各含一个文件
    await writeFile(join(cwd, '随手一.md'), 'x', 'utf-8')
    await writeFile(join(cwd, '随手二.md'), 'x', 'utf-8')
    await mkdir(join(cwd, d.mainText), { recursive: true })
    await writeFile(join(cwd, d.mainText, '第一章.txt'), '正文', 'utf-8')
    await mkdir(join(cwd, d.design), { recursive: true })
    await writeFile(join(cwd, d.design, '设定.md'), '设定', 'utf-8')

    const result = await buildDirectoryGuide(cwd)

    // cwd 围栏之内一律可见：无按代理的读范围过滤，根级文件与两个预设子目录同时进清单
    expect(result).toContain('- 随手一.md')
    expect(result).toContain('- 随手二.md')
    expect(result).toContain(`- ${d.mainText}/第一章.txt`)
    expect(result).toContain(`- ${d.design}/设定.md`)
  })

  it('文件收集达预算上限后同层其余文件不再列出', async () => {
    withLimits({ directoryScanMaxFiles: 2 })
    await writeFile(join(cwd, '01.md'), 'a', 'utf-8')
    await writeFile(join(cwd, '02.md'), 'b', 'utf-8')
    await writeFile(join(cwd, '03.md'), 'c', 'utf-8')

    const existing = existingBlockOf(await buildDirectoryGuide(cwd))

    expect(existing).toContain('- 01.md')
    expect(existing).toContain('- 02.md')
    expect(existing).not.toContain('03.md')
  })

  it('恰好用满文件预算且无剩余条目不误报截断；确有剩余才提示清单不完整', async () => {
    withLimits({ directoryScanMaxFiles: 2 })
    await writeFile(join(cwd, '01.md'), 'a', 'utf-8')
    await writeFile(join(cwd, '02.md'), 'b', 'utf-8')

    const exact = existingBlockOf(await buildDirectoryGuide(cwd))
    expect(exact).toContain('- 01.md')
    expect(exact).toContain('- 02.md')
    expect(exact).not.toContain('清单已达上限')

    await writeFile(join(cwd, '03.md'), 'c', 'utf-8')
    const overflow = existingBlockOf(await buildDirectoryGuide(cwd))
    expect(overflow).toContain('清单已达上限')
  })

  it('文件预算耗尽后目录条目收集即停', async () => {
    withLimits({ directoryScanMaxFiles: 1 })
    await writeFile(join(cwd, 'note.md'), 'n', 'utf-8')
    await mkdir(join(cwd, '自建甲'), { recursive: true })
    await mkdir(join(cwd, '自建乙'), { recursive: true })

    const existing = existingBlockOf(await buildDirectoryGuide(cwd))

    expect(existing).toContain('- note.md')
    expect(existing).not.toContain('自建甲/')
    expect(existing).not.toContain('自建乙/')
    // 自建目录仍出现在目录结构指南块（该块自有目录预算，与清单块的文件预算互不挤占）
    expect(guideBlockOf(await buildDirectoryGuide(cwd))).toContain('自建甲/ ——')
  })

  it('自建目录预算独立：超过 directoryScanMaxDirs 的同层目录不再进入指南', async () => {
    withLimits({ directoryScanMaxDirs: 1, directoryScanMaxFiles: 50 })
    await mkdir(join(cwd, '自建甲'), { recursive: true })
    await mkdir(join(cwd, '自建乙'), { recursive: true })

    const guide = guideBlockOf(await buildDirectoryGuide(cwd))
    expect(guide).toContain('自建甲/ ——')
    expect(guide).not.toContain('自建乙/')
  })

  it('预算耗尽后并行分支入口不再下探', async () => {
    withLimits({ directoryScanMaxFiles: 2 })
    await writeFile(join(cwd, 'note.md'), 'n', 'utf-8')
    await mkdir(join(cwd, '自建'), { recursive: true })
    await writeFile(join(cwd, '自建', '内.md'), 'x', 'utf-8')

    const existing = existingBlockOf(await buildDirectoryGuide(cwd))

    // 文件 + 自建目录条目恰好用满预算 → 自建/ 子树扫描在分支入口放弃
    expect(existing).toContain('- note.md')
    expect(existing).toContain('- 自建/')
    expect(existing).not.toContain('内.md')
  })

  it('配置快照扫描中途收窄时子扫描入口预算复查即返回', async () => {
    // 顶层扫描读到宽松上限（10），下探子目录时快照已收窄为 0 → 子调用入口复查立即返回
    withSeqLimit('directoryScanMaxFiles', [10, 0])
    await mkdir(join(cwd, '自建'), { recursive: true })
    await writeFile(join(cwd, '自建', '内.md'), 'x', 'utf-8')

    const existing = existingBlockOf(await buildDirectoryGuide(cwd))

    expect(existing).toContain('- 自建/')
    expect(existing).not.toContain('内.md')
  })

  it('扫描深度达上限后不再下探更深层', async () => {
    const maxDepth = C().limits.directoryScanMaxDepth
    // 链条比上限深 2 层：深度 maxDepth 的调用收集第 maxDepth+1 层后收口，第 maxDepth+2 层永不列出
    const chain = Array.from({ length: maxDepth + 2 }, (_, i) => `深${i + 1}`)
    await mkdir(join(cwd, ...chain), { recursive: true })

    const result = await buildDirectoryGuide(cwd)

    expect(result).toContain(`- ${chain.slice(0, maxDepth + 1).join('/')}/`)
    expect(result).not.toContain(`深${maxDepth + 2}`)
  })
})
