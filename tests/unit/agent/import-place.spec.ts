/**
 * 单元测试：搬运层（按计划逐字搬运正文 / 设计稿 + 回读校验 + 计划解析）。
 * 真源 src/main/agent/import-place.ts，规则全文见仓库根 AGENTS.md §3「外部小说导入」段。
 * 核心承诺：模型只给「哪一章、哪一段、落到哪个文件」，内容一律由程序从文本投影按行号取原文，
 * 落盘后回读归一化比对——不一致即拒收该条。这是「禁止镀金」的机械保证。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectSources, readManifest } from '../../../src/main/agent/import-collect.js'
import {
  chapterBodyPath,
  findHoles,
  importSourceDirAbs,
  IMPORT_CHAPTER_INDEX_LIMIT,
  parseImportPlan,
  placeImportPlan,
  readImportPlan,
} from '../../../src/main/agent/import-place.js'
import { C, setAppConstants } from '../../../src/shared/app-config.js'
import { prepareBodyText } from '../../../src/shared/body-format.js'
import { rmWithRetry } from '../../helpers/cleanup'

const mockWriteLog = vi.hoisted(() => vi.fn())
vi.mock('../../../src/main/logger.js', () => ({ writeLog: mockWriteLog }))

const holders = vi.hoisted(() => ({
  updateNovelMeta: vi.fn(async () => undefined),
  validateNovelDisplayName: vi.fn((value: string) => value.trim()),
  rollbackVersion: vi.fn(),
  writeAgentFile: vi.fn(async (params: { cwd: string; relPath: string; content: string }): Promise<{
    filePath: string
    novelId: string
    cwd: string
    fileChange?: { versionId: string }
  }> => {
    // 落盘车道用真 fs；正文装配在版本仓库内完成，夹具必须同口径落「装配后」的内容——
    // 搬运层会回读并与同一装配器（prepareBodyText）的产物逐字比对
    const target = join(params.cwd, ...params.relPath.split('/'))
    await mkdir(join(target, '..'), { recursive: true })
    const prepared = prepareBodyText(params.relPath, params.content)
    if (!prepared.ok) throw new Error('夹具收到未过完整性闸门的内容')
    await writeFile(target, prepared.content, 'utf8')
    return { filePath: params.relPath, novelId: 'nv-1', cwd: params.cwd }
  }),
  getWorkspaceRoot: vi.fn(async (): Promise<string | null> => 'C:/ws'),
  getAppConfigPath: vi.fn(() => 'C:/fake/config.json'),
}))

vi.mock('../../../src/main/agent/agent-write.js', () => ({ writeAgentFile: holders.writeAgentFile }))
vi.mock('../../../src/main/agent/version-repository-loader.js', () => ({
  loadVersionRepository: async () => ({
    getVersionRepository: () => ({ rollbackVersion: holders.rollbackVersion }),
  }),
}))
vi.mock('../../../src/main/fs/novel-ops.js', () => ({
  updateNovelMeta: holders.updateNovelMeta,
  validateNovelDisplayName: holders.validateNovelDisplayName,
}))
vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: holders.getWorkspaceRoot,
  getAppConfigPath: holders.getAppConfigPath,
}))

const CONFIG = C().novelImport

let novelPath: string
let externalDir: string
/** 置备后文本投影的真实相对路径（来源目录名是临时目录名，用例不得硬编码） */
let TEXT: string
/** 无标题行的源（首行即正文） */
let PLAIN_TEXT: string
/** 裸标题行（无「第N章」前缀）的源 */
let BARE_TEXT: string
/** 含字符完整性坏点（U+FFFD）的源 */
let BAD_TEXT: string

const BODY = [
  '第一章 起风',
  '',
  '　　陆昭来药铺。',
  '　　白玉佩不是信物，是钥匙。',
  '第二章 落雨',
  '',
  '　　雨下了三天。',
].join('\n')

const PLAIN_BODY = [
  '　　陆昭来药铺。',
  '　　白玉佩不是信物，是钥匙。',
].join('\n')

const BARE_BODY = [
  '起风',
  '',
  '　　陆昭来药铺。',
  '　　白玉佩不是信物，是钥匙。',
].join('\n')

const BAD_BODY = [
  '第一章 坏点',
  '',
  '　　正常一句。',
  '　　乱码\uFFFD。',
].join('\n')

beforeEach(async () => {
  novelPath = await mkdtemp(join(tmpdir(), 'inkmind-place-novel-'))
  externalDir = await mkdtemp(join(tmpdir(), 'inkmind-place-src-'))
  await writeFile(join(externalDir, 'novel.txt'), BODY, 'utf8')
  await writeFile(join(externalDir, 'plain.txt'), PLAIN_BODY, 'utf8')
  await writeFile(join(externalDir, 'bare.txt'), BARE_BODY, 'utf8')
  await writeFile(join(externalDir, 'bad.txt'), BAD_BODY, 'utf8')
  const outcome = await collectSources(novelPath, 'nv-1', [externalDir])
  const textPathOf = (sourcePath: string): string =>
    outcome.manifest.entries.find(entry => entry.sourcePath === sourcePath)!.textPath!
  TEXT = textPathOf('novel.txt')
  PLAIN_TEXT = textPathOf('plain.txt')
  BARE_TEXT = textPathOf('bare.txt')
  BAD_TEXT = textPathOf('bad.txt')
  holders.writeAgentFile.mockClear()
  holders.updateNovelMeta.mockClear()
  holders.validateNovelDisplayName.mockClear()
  holders.rollbackVersion.mockReset()
  mockWriteLog.mockClear()
})

afterEach(async () => {
  await rmWithRetry(novelPath)
  await rmWithRetry(externalDir)
})

/** 计划落盘（读取入口与写入同一条路）。 */
async function writePlan(plan: unknown): Promise<void> {
  const dir = join(novelPath, C().dirNames.material, CONFIG.sourceDir)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, CONFIG.planFile), JSON.stringify(plan), 'utf8')
}

describe('import-place / 计划解析', () => {
  it('合法计划：章节按数组序推导章号，卷名与缺省透传', () => {
    const plan = parseImportPlan(JSON.stringify({
      version: 1,
      title: '退役后我还在打排位',
      chapters: [{ title: '起风', source: TEXT, startLine: 1, endLine: 4 }],
      design: [{ target: '设计/角色设计/陈默.md', source: TEXT, startLine: 5, endLine: 7 }],
    }))
    expect(plan?.title).toBe('退役后我还在打排位')
    expect(plan?.chapters).toHaveLength(1)
    expect(plan?.chapters[0]!.index).toBeUndefined()
    expect(plan?.design[0]!.target).toBe('设计/角色设计/陈默.md')
  })

  it('形态非法整体拒收：非法 JSON / 非对象 / 章节缺标题 / 设计稿缺目标 / 行区间非整数', () => {
    expect(parseImportPlan('{ 坏 json')).toBeNull()
    expect(parseImportPlan('[]')).toBeNull()
    expect(parseImportPlan(JSON.stringify({ chapters: [{ source: 'a.txt' }] }))).toBeNull()
    expect(parseImportPlan(JSON.stringify({ design: [{ source: 'a.txt', startLine: 1, endLine: 2 }] }))).toBeNull()
    expect(parseImportPlan(JSON.stringify({ design: [{ target: '总纲/a.md', source: 'a.txt', startLine: 0, endLine: 2 }] }))).toBeNull()
  })

  it('计划文件缺失或损坏返回 null（调用方降级为「请先写计划」）', async () => {
    expect(await readImportPlan(novelPath)).toBeNull()
    await writePlan({ chapters: '不是数组' })
    expect(await readImportPlan(novelPath)).toBeNull()
  })

  it('显式指定的计划路径必须是文件域内的相对路径（越界路径直接拒绝）', async () => {
    await expect(readImportPlan(novelPath, '../outside.json')).resolves.toBeNull()
    await expect(readImportPlan(novelPath, 'C:/outside.json')).resolves.toBeNull()
  })

  it('标题 / 卷名 / 书名归一：换行与连续空白折成单空格（标题行与目录名不得被换行破坏）', () => {
    const plan = parseImportPlan(JSON.stringify({
      title: '书\n名',
      chapters: [{ title: '起\n风', volume: '第一  卷  ' }],
    }))
    expect(plan?.title).toBe('书 名')
    expect(plan?.chapters[0]).toEqual({ title: '起 风', volume: '第一 卷' })
  })

  it('章节字段逐项归一：非法 index/volume/行号按缺省丢弃，合法项保留', () => {
    const plan = parseImportPlan(JSON.stringify({
      chapters: [{
        title: '  起风  ',
        index: 0,
        volume: '   ',
        source: '  ',
        startLine: -3,
        endLine: 2.5,
        startCandidate: '  f0c0  ',
      }],
    }))
    expect(plan?.chapters[0]).toEqual({ title: '起风', startCandidate: 'f0c0' })
  })

  it('数组元素不是对象即整体拒收（章节与设计稿同口径）', () => {
    expect(parseImportPlan(JSON.stringify({ chapters: ['起风'] }))).toBeNull()
    expect(parseImportPlan(JSON.stringify({ design: ['设计/角色设计/甲.md'] }))).toBeNull()
    expect(parseImportPlan(JSON.stringify({ chapters: [null] }))).toBeNull()
    expect(parseImportPlan(JSON.stringify({ design: [null] }))).toBeNull()
    expect(parseImportPlan(JSON.stringify({ design: '设计/角色设计/甲.md' }))).toBeNull()
  })

  it('章号超过上限整体拒收（防 1..max 线性展开），上限本身接受', () => {
    expect(parseImportPlan(JSON.stringify({ chapters: [{ title: '甲', index: IMPORT_CHAPTER_INDEX_LIMIT + 1 }] }))).toBeNull()
    const atLimit = parseImportPlan(JSON.stringify({ chapters: [{ title: '甲', index: IMPORT_CHAPTER_INDEX_LIMIT }] }))
    expect(atLimit?.chapters[0]?.index).toBe(IMPORT_CHAPTER_INDEX_LIMIT)
    // 其它非法 index 形态仍按旧口径宽容省略（不因上限校验变成整体拒收）
    expect(parseImportPlan(JSON.stringify({ chapters: [{ title: '乙', index: '3' }] }))?.chapters[0]?.index).toBeUndefined()
  })

  it('缺省 chapters / design 视作空数组（只识别书名或只搬运设计稿都合法）', () => {
    expect(parseImportPlan(JSON.stringify({ title: '书名' }))).toEqual({ version: 1, title: '书名', chapters: [], design: [] })
    expect(parseImportPlan(JSON.stringify({}))).toEqual({ version: 1, chapters: [], design: [] })
  })
})

describe('import-place / 正文搬运', () => {
  it('按行区间逐字搬运：落盘内容与源区间一致（归一化后逐行相同）', async () => {
    await writePlan({
      version: 1,
      title: '退役后我还在打排位',
      chapters: [
        { index: 1, title: '起风', source: TEXT, startLine: 1, endLine: 4 },
        { index: 2, title: '落雨', source: TEXT, startLine: 5, endLine: 7 },
      ],
      design: [],
    })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })

    expect(outcome.chapters).toHaveLength(2)
    expect(outcome.failed).toEqual([])
    expect(outcome.holes).toEqual([])
    const first = await readFile(join(novelPath, ...chapterBodyPath(null, '0001-起风').split('/')), 'utf8')
    expect(first).toContain('陆昭来药铺。')
    expect(first).toContain('白玉佩不是信物，是钥匙。')
    expect(first).not.toContain('雨下了三天')
    // 章节文件名由章号 + 标题派生（序号四位零填充、标题剥章号前缀）
    expect(outcome.chapters[0]!.bodyPath).toBe(chapterBodyPath(null, '0001-起风'))
  })

  it('上次搬运中途退出（文件已落盘、台账未写）后重跑：内容与计划一致即补记成功', async () => {
    await writePlan({
      chapters: [{ index: 1, title: '起风', source: TEXT, startLine: 1, endLine: 4 }],
      design: [],
    })
    const plan = await readImportPlan(novelPath)
    const first = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(first.failed).toEqual([])
    // 模拟写盘后、台账落盘前进程退出
    await rm(join(novelPath, C().dirNames.material, CONFIG.sourceDir, CONFIG.checksumFile), { force: true })

    const second = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(second.failed).toEqual([])
    expect(second.chapters).toHaveLength(1)
    expect(second.holes).toEqual([])
  })

  it('源区间首行是正文（无标题行）时首段完整保留，不被当作标题吞掉', async () => {
    await writePlan({
      chapters: [{ index: 1, title: '起风', source: PLAIN_TEXT, startLine: 1, endLine: 2 }],
      design: [],
    })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.failed).toEqual([])
    const written = await readFile(join(novelPath, ...chapterBodyPath(null, '0001-起风').split('/')), 'utf8')
    // 标题行由装配器按文件名产出；区间里的每一段都必须在（旧实现会把首段随标题一起吃掉）
    expect(written.split('\n')[0]).toBe('第1章 起风')
    expect(written).toContain('　　陆昭来药铺。')
    expect(written).toContain('　　白玉佩不是信物，是钥匙。')
  })

  it('源区间首行是强标题行时由装配器替换为规范标题行（原标题不重复落盘）', async () => {
    await writePlan({
      chapters: [{ index: 1, title: '起风', source: TEXT, startLine: 1, endLine: 4 }],
      design: [],
    })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.failed).toEqual([])
    const written = await readFile(join(novelPath, ...chapterBodyPath(null, '0001-起风').split('/')), 'utf8')
    expect(written.split('\n')[0]).toBe('第1章 起风')
    expect(written).not.toContain('第一章 起风')
    expect(written).toContain('　　陆昭来药铺。')
  })

  it('源首行与文件名标题段同文（裸标题行）时按标题处置；不等同时按正文保留', async () => {
    // 同文：裸写的「起风」是标题，不再进正文
    await writePlan({
      chapters: [{ index: 1, title: '起风', source: BARE_TEXT, startLine: 1, endLine: 4 }],
      design: [],
    })
    let plan = await readImportPlan(novelPath)
    let outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    let written = await readFile(join(novelPath, ...chapterBodyPath(null, '0001-起风').split('/')), 'utf8')
    expect(outcome.failed).toEqual([])
    // 裸标题只作为标题行出现一次（旧实现在这里把它当正文，标题行来自文件名而正文首段丢失）
    expect(written.match(/起风/g)).toHaveLength(1)
    expect(written).toContain('　　陆昭来药铺。')

    // 不同文：首行是正文，必须保留（换章号避开已用文件名天然不同，无需特殊处理）
    await writePlan({
      chapters: [{ index: 2, title: '落雨', source: BARE_TEXT, startLine: 1, endLine: 4 }],
      design: [],
    })
    plan = await readImportPlan(novelPath)
    outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    written = await readFile(join(novelPath, ...chapterBodyPath(null, '0002-落雨').split('/')), 'utf8')
    expect(outcome.failed).toEqual([])
    expect(written.split('\n').slice(2)).toContain('　　起风')
    expect(written).toContain('　　陆昭来药铺。')
  })

  it('起始行经候选命中（带 kind）时该行按标题处置，候选之后的段落逐字落盘', async () => {
    await writePlan({
      chapters: [{ index: 1, title: '起风', startCandidate: 'f0c0', endLine: 4 }],
      design: [],
    })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({
      novelPath,
      novelId: 'nv-1',
      plan: plan!,
      candidates: { files: [{ text: BARE_TEXT, candidates: [{ id: 'f0c0', line: 1, kind: 'bare-short' }] }] },
      agentId: 'global',
      taskId: 't1',
    })
    expect(outcome.failed).toEqual([])
    const written = await readFile(join(novelPath, ...chapterBodyPath(null, '0001-起风').split('/')), 'utf8')
    expect(written.split('\n')[0]).toBe('第1章 起风')
    expect(written).toContain('　　陆昭来药铺。')
    expect(written.match(/起风/g)).toHaveLength(1)
  })

  it('卷名越出小说目录（`..` 等）在落盘之前拒收该章', async () => {
    await writePlan({
      chapters: [{ index: 1, title: '起风', volume: '../../越界', source: TEXT, startLine: 1, endLine: 4 }],
      design: [],
    })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.chapters).toEqual([])
    expect(outcome.failed[0]!.reason).toContain('卷名非法')
    expect(holders.writeAgentFile).not.toHaveBeenCalled()
  })

  it.each(['第一卷/上', '第一卷\\上', 'CON', '第一卷.', '第一卷*'])(
    '卷名不是单级目录名即拒收: %s',
    async volume => {
      await writePlan({
        chapters: [{ index: 1, title: '起风', volume, source: TEXT, startLine: 1, endLine: 4 }],
        design: [],
      })
      const plan = await readImportPlan(novelPath)
      const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
      expect(outcome.chapters).toEqual([])
      expect(outcome.failed).toHaveLength(1)
      expect(outcome.failed[0]!.reason).toContain('卷名非法')
      expect(holders.writeAgentFile).not.toHaveBeenCalled()
    },
  )

  it('卷名非法只拒收该章：其余章节照常落盘，失败如实计数', async () => {
    await writePlan({
      chapters: [
        { index: 1, title: '起风', volume: '第一卷/上', source: TEXT, startLine: 1, endLine: 4 },
        { index: 2, title: '落雨', source: TEXT, startLine: 5, endLine: 7 },
      ],
      design: [],
    })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.failed.map(item => item.index)).toEqual([1])
    expect(outcome.chapters.map(item => item.index)).toEqual([2])
    expect(holders.writeAgentFile).toHaveBeenCalledTimes(1)
  })

  it('目录常量被工作空间覆盖成越界形态时，整条目标路径守卫在落盘前拒收该章', async () => {
    const original = C()
    // 串级守卫的唯一可达路径：卷名与文件名各自合法，但目录常量覆盖后可拼出越界整条路径。
    // 常量表是进程级单一真源，这里临时替换并在 finally 还原（vitest 按文件隔离，不外溢）
    setAppConstants({ ...original, dirNames: { ...original.dirNames, mainText: '../越界正文' } })
    try {
      await writePlan({ chapters: [{ index: 1, title: '起风', source: TEXT, startLine: 1, endLine: 4 }], design: [] })
      const plan = await readImportPlan(novelPath)
      const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
      expect(outcome.chapters).toEqual([])
      expect(outcome.failed[0]!.reason).toContain('章节目标路径非法')
      expect(holders.writeAgentFile).not.toHaveBeenCalled()
    } finally {
      setAppConstants(original)
    }
  })

  it('源区间含字符完整性坏点（U+FFFD）时落盘前整章拒收', async () => {
    await writePlan({ chapters: [{ index: 1, title: '坏点', source: BAD_TEXT, startLine: 1, endLine: 4 }], design: [] })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.chapters).toEqual([])
    expect(outcome.failed[0]!.reason).toContain('完整性闸门')
    expect(holders.writeAgentFile).not.toHaveBeenCalled()
  })

  it('显式章号重复：后一条拒收（两章争同一目录寻址），其余章节照常落盘', async () => {
    await writePlan({
      chapters: [
        { index: 1, title: '甲', source: TEXT, startLine: 1, endLine: 4 },
        { index: 1, title: '乙', source: TEXT, startLine: 5, endLine: 7 },
        { index: 2, title: '丙', source: TEXT, startLine: 5, endLine: 7 },
      ],
      design: [],
    })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.chapters.map(item => item.index)).toEqual([1, 2])
    expect(outcome.failed.map(item => item.index)).toEqual([1])
    expect(outcome.failed[0]!.reason).toContain('章号重复')
  })

  it('缺省章号与显式章号冲突：推导方拒收并给出统一编排建议', async () => {
    await writePlan({
      chapters: [
        { index: 2, title: '甲', source: TEXT, startLine: 1, endLine: 4 },
        // 数组位置 1（第 2 条）推导章号 2，与上一条显式 2 冲突
        { title: '乙', source: TEXT, startLine: 5, endLine: 7 },
        { title: '丙', source: TEXT, startLine: 5, endLine: 7 },
      ],
      design: [],
    })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.chapters.map(item => item.index)).toEqual([2, 3])
    expect(outcome.failed.map(item => item.index)).toEqual([2])
    expect(outcome.failed[0]!.reason).toContain('章号与其它条目冲突')
  })

  it('卷名给出时正文落进卷子目录', async () => {
    await writePlan({
      chapters: [{ index: 1, title: '起风', volume: '第一卷', source: TEXT, startLine: 1, endLine: 4 }],
      design: [],
    })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.chapters[0]!.bodyPath).toContain('第一卷')
    expect(await readFile(join(novelPath, ...outcome.chapters[0]!.bodyPath.split('/')), 'utf8')).toContain('陆昭来药铺。')
  })

  it('搬运前已存在的正文不是本次导入落盘：拒绝覆盖（用户内容原样保留）', async () => {
    const bodyPath = chapterBodyPath(null, '0001-起风')
    const absBody = join(novelPath, ...bodyPath.split('/'))
    await mkdir(join(absBody, '..'), { recursive: true })
    const existed = '第一章 起风\n\n　　用户自己写的正文。'
    await writeFile(absBody, existed, 'utf8')
    await writePlan({
      chapters: [{ index: 1, title: '起风', source: TEXT, startLine: 1, endLine: 4 }],
      design: [],
    })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.chapters).toHaveLength(0)
    expect(outcome.failed[0]!.reason).toContain('拒绝覆盖')
    expect(await readFile(absBody, 'utf8')).toBe(existed)
    expect(holders.writeAgentFile).not.toHaveBeenCalled()
  })

  it('同一章号上次落盘路径不同（标题变化）：拒绝搬运，避免留下两份同章号正文', async () => {
    const oldBodyPath = chapterBodyPath(null, '0001-旧标题')
    const checksumDir = join(novelPath, C().dirNames.material, CONFIG.sourceDir)
    await mkdir(checksumDir, { recursive: true })
    await mkdir(join(novelPath, ...oldBodyPath.split('/').slice(0, -1)), { recursive: true })
    await writeFile(join(novelPath, ...oldBodyPath.split('/')), '第1章 旧标题\n\n　　旧正文。\n', 'utf-8')
    await writeFile(join(checksumDir, CONFIG.checksumFile), JSON.stringify({
      version: 1,
      chapters: [{ index: 1, bodyPath: oldBodyPath, sha256: '0'.repeat(64) }],
      design: [],
      failed: [],
      holes: [],
      rejections: [],
    }), 'utf8')
    await writePlan({
      chapters: [{ index: 1, title: '新标题', source: TEXT, startLine: 1, endLine: 4 }],
      design: [],
    })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.chapters).toEqual([])
    expect(outcome.failed[0]!.reason).toContain('重复章号')
    expect(holders.writeAgentFile).not.toHaveBeenCalled()
  })

  it('回读不一致即撤回：上次导入落盘且未改动的正文恢复到写入前（不删用户既有内容）', async () => {
    const bodyPath = chapterBodyPath(null, '0001-起风')
    const absBody = join(novelPath, ...bodyPath.split('/'))
    await mkdir(join(absBody, '..'), { recursive: true })
    const existed = '第1章 起风\n\n　　上次导入落盘的正文。'
    await writeFile(absBody, existed, 'utf8')
    // 台账登记同一内容：重跑允许覆盖「上次导入落盘且未改动」的目标
    const checksumDir = join(novelPath, C().dirNames.material, CONFIG.sourceDir)
    await mkdir(checksumDir, { recursive: true })
    await writeFile(join(checksumDir, CONFIG.checksumFile), JSON.stringify({
      version: 1,
      chapters: [{ index: 1, bodyPath, sha256: createHash('sha256').update(existed).digest('hex') }],
      design: [],
      failed: [],
      holes: [],
      rejections: [],
    }), 'utf8')
    // 落盘车道写入与源区间不一致的内容 → 回读校验必然拒收
    holders.writeAgentFile.mockImplementationOnce(async (params: { cwd: string; relPath: string; content: string }) => {
      const target = join(params.cwd, ...params.relPath.split('/'))
      await mkdir(join(target, '..'), { recursive: true })
      await writeFile(target, '完全不相干的内容', 'utf8')
      return { filePath: params.relPath, novelId: 'nv-1', cwd: params.cwd }
    })
    await writePlan({
      chapters: [{ index: 1, title: '起风', source: TEXT, startLine: 1, endLine: 4 }],
      design: [],
    })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.chapters).toHaveLength(0)
    expect(outcome.failed).toHaveLength(1)
    expect(outcome.failed[0]!.reason).toContain('回读内容与装配结果不一致')
    // 撤回 = 恢复到写入前：既有正文原样还在（不因拒收被删）
    expect(await readFile(absBody, 'utf8')).toBe(existed)
  })

  it('回读不一致即撤回：此前不存在该文件时删除半成品（重跑不撞「文件已存在」）', async () => {
    const bodyPath = chapterBodyPath(null, '0001-起风')
    const absBody = join(novelPath, ...bodyPath.split('/'))
    holders.writeAgentFile.mockImplementationOnce(async (params: { cwd: string; relPath: string; content: string }) => {
      const target = join(params.cwd, ...params.relPath.split('/'))
      await mkdir(join(target, '..'), { recursive: true })
      await writeFile(target, '完全不相干的内容', 'utf8')
      return { filePath: params.relPath, novelId: 'nv-1', cwd: params.cwd }
    })
    await writePlan({
      chapters: [{ index: 1, title: '起风', source: TEXT, startLine: 1, endLine: 4 }],
      design: [],
    })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.failed).toHaveLength(1)
    await expect(readFile(absBody, 'utf8')).rejects.toThrow()
  })

  describe('回读失败撤回走版本回滚（保持版本历史与磁盘一致）', () => {
    const existed = '第1章 起风\n\n　　上次导入落盘的正文。'

    async function prepareExistingVersionedBody(): Promise<{ bodyPath: string; absBody: string }> {
      const bodyPath = chapterBodyPath(null, '0001-起风')
      const absBody = join(novelPath, ...bodyPath.split('/'))
      await mkdir(join(absBody, '..'), { recursive: true })
      await writeFile(absBody, existed, 'utf8')
      const checksumDir = join(novelPath, C().dirNames.material, CONFIG.sourceDir)
      await mkdir(checksumDir, { recursive: true })
      await writeFile(join(checksumDir, CONFIG.checksumFile), JSON.stringify({
        version: 1,
        chapters: [{ index: 1, bodyPath, sha256: createHash('sha256').update(existed).digest('hex') }],
        design: [],
        failed: [],
        holes: [],
        rejections: [],
      }), 'utf8')
      await writePlan({ chapters: [{ index: 1, title: '起风', source: TEXT, startLine: 1, endLine: 4 }], design: [] })
      return { bodyPath, absBody }
    }

    function writeBadWithVersion(versionId: string) {
      return async (params: { cwd: string; relPath: string; content: string }) => {
        const target = join(params.cwd, ...params.relPath.split('/'))
        await mkdir(join(target, '..'), { recursive: true })
        await writeFile(target, '完全不相干的内容', 'utf8')
        return { filePath: params.relPath, novelId: 'nv-1', cwd: params.cwd, fileChange: { versionId } }
      }
    }

    it('版本回滚成功：按版本号精确恢复且不再直接写盘', async () => {
      const { absBody } = await prepareExistingVersionedBody()
      const versionId = 'a'.repeat(40)
      holders.writeAgentFile.mockImplementationOnce(writeBadWithVersion(versionId))
      holders.rollbackVersion.mockImplementationOnce(async (_versionId: string) => {
        await writeFile(absBody, existed, 'utf8')
        return { success: true, filePath: chapterBodyPath(null, '0001-起风'), content: existed, fileChange: { versionId: 'b'.repeat(40) } }
      })
      const plan = await readImportPlan(novelPath)
      const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
      expect(outcome.failed[0]!.reason).toContain('回读内容与装配结果不一致')
      expect(holders.rollbackVersion).toHaveBeenCalledWith(versionId, true)
      expect(await readFile(absBody, 'utf8')).toBe(existed)
    })

    it('版本回滚未生效时留痕并退回直接恢复', async () => {
      const { absBody } = await prepareExistingVersionedBody()
      holders.writeAgentFile.mockImplementationOnce(writeBadWithVersion('c'.repeat(40)))
      holders.rollbackVersion.mockResolvedValueOnce({
        success: false,
        reason: 'working-tree-changed',
        currentContent: '完全不相干的内容',
        targetContent: existed,
        baseContent: '',
      })
      const plan = await readImportPlan(novelPath)
      await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
      expect(await readFile(absBody, 'utf8')).toBe(existed)
      expect(mockWriteLog).toHaveBeenCalledWith('warn', 'main', expect.stringContaining('版本回滚未生效'))
    })

    it('版本回滚抛错时留痕并退回直接恢复', async () => {
      const { absBody } = await prepareExistingVersionedBody()
      holders.writeAgentFile.mockImplementationOnce(writeBadWithVersion('d'.repeat(40)))
      holders.rollbackVersion.mockRejectedValueOnce(new Error('回滚历史失败'))
      const plan = await readImportPlan(novelPath)
      await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
      expect(await readFile(absBody, 'utf8')).toBe(existed)
      expect(mockWriteLog).toHaveBeenCalledWith('warn', 'main', expect.stringContaining('版本回滚失败'))
    })

    it('直接撤回写入失败只留痕，不掩盖回读失败原因', async () => {
      const { absBody } = await prepareExistingVersionedBody()
      holders.writeAgentFile.mockImplementationOnce(async (params: { cwd: string; relPath: string; content: string }) => {
        const target = join(params.cwd, ...params.relPath.split('/'))
        await rm(target, { force: true })
        await mkdir(target, { recursive: true })
        return { filePath: params.relPath, novelId: 'nv-1', cwd: params.cwd }
      })
      const plan = await readImportPlan(novelPath)
      const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
      expect(outcome.failed[0]!.reason).toContain('落盘后回读失败')
      expect(mockWriteLog).toHaveBeenCalledWith('warn', 'main', expect.stringContaining('拒收章节撤回失败'))
      expect(absBody).toContain('0001-起风')
    })
  })

  it('startCandidate 按候选 id 取源与行号（模型不必复述行号）', async () => {
    const textPath = TEXT
    await writePlan({
      chapters: [{ index: 1, title: '落雨', startCandidate: 'f0c1', endLine: 7 }],
      design: [{ target: '设计/角色设计/陈默.md', source: textPath, startLine: 1, endLine: 2 }],
    })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({
      novelPath,
      novelId: 'nv-1',
      plan: plan!,
      candidates: { files: [{ text: textPath, candidates: [{ id: 'f0c1', line: 5 }] }] },
      agentId: 'global',
      taskId: 't1',
    })
    expect(outcome.chapters[0]).toMatchObject({ source: textPath, startLine: 5, endLine: 7 })
    expect(outcome.chapters[0]!.bodyPath).toBe(chapterBodyPath(null, '0001-落雨'))
  })

  it('源不在置备台账内即拒收该章（不给计划越权读取留口子）', async () => {
    await writePlan({
      chapters: [{ index: 1, title: '起风', source: '整本稿/../../etc/passwd', startLine: 1, endLine: 2 }],
      design: [],
    })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.chapters).toEqual([])
    expect(outcome.failed[0]!.reason).toContain('源文本不在置备台账内')
  })

  it('行区间越界与缺字段逐条记失败，不阻断其余章节', async () => {
    await writePlan({
      chapters: [
        { index: 1, title: '起风', source: TEXT, startLine: 1, endLine: 999 },
        { index: 2, title: '落雨' },
        { index: 4, title: '缺号', source: TEXT, startLine: 5, endLine: 7 },
      ],
      design: [],
    })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.chapters.map(item => item.index)).toEqual([4])
    expect(outcome.failed.map(item => item.index)).toEqual([1, 2])
    expect(outcome.failed[0]!.reason).toContain('行区间非法')
    expect(outcome.failed[1]!.reason).toContain('缺少源文本路径')
    // 章号留洞不重排：成功序列从 4 起，1..3 全部记为空洞（与 import_finish 的 1..max 核对同口径）
    expect(outcome.holes).toEqual([1, 2, 3])
  })

  it('回读内容与源区间不一致即拒收该章（程序不得写入走形内容）', async () => {
    await writePlan({
      chapters: [{ index: 1, title: '起风', source: TEXT, startLine: 1, endLine: 4 }],
      design: [],
    })
    holders.writeAgentFile.mockImplementationOnce(async () => {
      throw new Error('模拟落盘车道写入走形内容')
    })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.chapters).toEqual([])
    expect(outcome.failed[0]!.reason).toContain('落盘失败')
  })

  it('回读内容与源区间不一致即拒收该章（程序不得把走形内容留在正文里）', async () => {
    await writePlan({
      chapters: [{ index: 1, title: '起风', source: TEXT, startLine: 1, endLine: 4 }],
      design: [],
    })
    // 车道报告成功却写了别的内容（模拟闸门外的手改/污染）：回读逐行比对必须拦住
    holders.writeAgentFile.mockImplementationOnce(async (params: { cwd: string; relPath: string }) => {
      const target = join(params.cwd, ...params.relPath.split('/'))
      await mkdir(join(target, '..'), { recursive: true })
      await writeFile(target, '完全不同的内容\n', 'utf8')
      return { filePath: params.relPath, novelId: 'nv-1', cwd: params.cwd }
    })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.chapters).toEqual([])
    expect(outcome.failed[0]!.reason).toContain('回读内容与装配结果不一致')
  })

  it('落盘后回读不到文件即拒收（车道与磁盘不一致时不留半成品）', async () => {
    await writePlan({
      chapters: [{ index: 1, title: '起风', source: TEXT, startLine: 1, endLine: 4 }],
      design: [],
    })
    holders.writeAgentFile.mockImplementationOnce(async (params: { relPath: string; cwd: string }) => ({ filePath: params.relPath, novelId: 'nv-1', cwd: params.cwd }))
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.chapters).toEqual([])
    expect(outcome.failed[0]!.reason).toContain('落盘后回读失败')
  })

  it('设计稿循环同样认中止信号（在途搬运可被随时叫停）', async () => {
    await writePlan({ chapters: [], design: [{ target: '总纲/00-总纲.md', source: TEXT, startLine: 1, endLine: 2 }] })
    const plan = await readImportPlan(novelPath)
    const controller = new AbortController()
    controller.abort()
    await expect(placeImportPlan({
      novelPath,
      novelId: 'nv-1',
      plan: plan!,
      agentId: 'global',
      taskId: 't1',
      signal: controller.signal,
    })).rejects.toThrow('导入已中止')
  })

  it('台账被手改成越界路径或文本缺失：该条目不进可搬运源', async () => {
    const manifest = await readManifest(novelPath)
    const good = manifest!.entries[0]!.textPath!
    const edited = structuredClone(manifest!)
    edited.entries = [
      { ...edited.entries[0]!, textPath: '../外逃.txt' },
      { ...edited.entries[0]!, sourcePath: 'b.txt', textPath: `${good}-缺失.txt` },
    ]
    await writeFile(
      join(novelPath, C().dirNames.material, CONFIG.sourceDir, CONFIG.manifestFile),
      JSON.stringify(edited, null, 2),
      'utf8',
    )
    await writePlan({ chapters: [{ index: 1, title: '起风', source: good, startLine: 1, endLine: 2 }], design: [] })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.chapters).toEqual([])
    expect(outcome.failed[0]!.reason).toContain('源文本不在置备台账内')
  })

  it('计划带书名时回写小说记录（占位名 → 识别出的书名）', async () => {
    await writePlan({ title: '退役后我还在打排位', chapters: [], design: [] })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.titleApplied).toBe('退役后我还在打排位')
    expect(holders.updateNovelMeta).toHaveBeenCalledWith('C:/ws', 'nv-1', { name: '退役后我还在打排位' }, 'C:/fake/config.json')
  })

  it('书名校验不通过时不抛错（书名落不了不该毁掉已搬运的正文）', async () => {
    holders.validateNovelDisplayName.mockImplementationOnce(() => { throw new Error('书名非法') })
    await writePlan({ title: '坏书名', chapters: [], design: [] })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.titleApplied).toBeNull()
  })

  it('未置备（无台账）直接报错：搬运必须跟在置备之后', async () => {
    const emptyNovel = await mkdtemp(join(tmpdir(), 'inkmind-place-empty-'))
    try {
      await expect(placeImportPlan({
        novelPath: emptyNovel,
        novelId: 'nv-x',
        plan: { version: 1, chapters: [], design: [] },
        agentId: 'global',
        taskId: 't1',
      })).rejects.toThrow('未找到置备台账')
    } finally {
      await rmWithRetry(emptyNovel)
    }
  })

  it('候选 id 未知或缺候选表时该章记失败（计划引用必须落在候选表里）', async () => {
    await writePlan({
      chapters: [
        { index: 1, title: '甲', startCandidate: 'f9c9', endLine: 3 },
        { index: 2, title: '乙', startCandidate: 'f9c9', endLine: 3 },
      ],
      design: [],
    })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({
      novelPath,
      novelId: 'nv-1',
      plan: plan!,
      candidates: { files: [{ text: TEXT, candidates: [{ id: 'f0c0', line: 1 }] }] },
      agentId: 'global',
      taskId: 't1',
    })
    expect(outcome.failed[0]!.reason).toContain('候选 id 不在候选表内')
    const withoutTable = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(withoutTable.failed[0]!.reason).toContain('未提供候选表')
  })

  it('缺 endLine / 缺起始行逐条记失败（计划字段不做静默兜底）', async () => {
    await writePlan({
      chapters: [
        { index: 1, title: '甲', source: TEXT, startLine: 1 },
        { index: 2, title: '乙', source: TEXT, endLine: 3 },
      ],
      design: [],
    })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.failed.map(item => item.index)).toEqual([1, 2])
    expect(outcome.failed[0]!.reason).toContain('缺少章结束行')
    expect(outcome.failed[1]!.reason).toContain('缺少章起始行')
  })

  it('同名章节标题派生 -2 后缀，两章互不覆盖', async () => {
    await writePlan({
      chapters: [
        { index: 1, title: '起风', source: TEXT, startLine: 1, endLine: 2 },
        { index: 2, title: '起风', source: TEXT, startLine: 3, endLine: 4 },
      ],
      design: [],
    })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.chapters.map(item => item.bodyPath)).toEqual([
      chapterBodyPath(null, '0001-起风'),
      chapterBodyPath(null, '0002-起风'),
    ])
  })

  it('行区间内容为空（空行区间）记失败，不落空章', async () => {
    await writePlan({
      chapters: [{ index: 1, title: '空', source: TEXT, startLine: 2, endLine: 2 }],
      design: [],
    })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.chapters).toEqual([])
    expect(outcome.failed[0]!.reason).toContain('行区间内容为空')
  })

  it('已中止的信号：搬运立刻停下并抛「导入已中止」', async () => {
    await writePlan({ chapters: [{ index: 1, title: '甲', source: TEXT, startLine: 1, endLine: 2 }], design: [] })
    const plan = await readImportPlan(novelPath)
    const controller = new AbortController()
    controller.abort()
    await expect(placeImportPlan({
      novelPath,
      novelId: 'nv-1',
      plan: plan!,
      agentId: 'global',
      taskId: 't1',
      signal: controller.signal,
    })).rejects.toThrow('导入已中止')
  })

  it('副本条目的文本投影不作为源放行（同一份稿只搬一次）', async () => {
    // 同内容 md/txt 两份源会让置备层把其中一份标成副本；副本不进文本台账，取它即拒收
    const dupDir = join(externalDir, '重复稿')
    await mkdir(dupDir, { recursive: true })
    const body = '第一章 起风\n\n陆昭来药铺。\n'
    await writeFile(join(dupDir, 'a.md'), body, 'utf8')
    await writeFile(join(dupDir, 'a.txt'), body, 'utf8')
    const dupNovel = await mkdtemp(join(tmpdir(), 'inkmind-place-dup-'))
    try {
      const collected = await collectSources(dupNovel, 'nv-dup', [dupDir])
      const duplicate = collected.manifest.entries.find(entry => entry.duplicateOf !== null)
      expect(duplicate?.textPath).toBeTruthy()
      const planPath = join(dupNovel, C().dirNames.material, CONFIG.sourceDir, CONFIG.planFile)
      await writeFile(planPath, JSON.stringify({
        chapters: [{ index: 1, title: '起风', source: duplicate!.textPath!, startLine: 1, endLine: 3 }],
        design: [],
      }), 'utf8')
      const plan = await readImportPlan(dupNovel)
      const outcome = await placeImportPlan({ novelPath: dupNovel, novelId: 'nv-dup', plan: plan!, agentId: 'global', taskId: 't1' })
      expect(outcome.chapters).toEqual([])
      expect(outcome.failed[0]!.reason).toContain('源文本不在置备台账内')
    } finally {
      await rmWithRetry(dupNovel)
    }
  })

  it('设计稿行区间越界 / 空区间 / 落盘失败逐条拒收并留原因', async () => {
    await writePlan({
      chapters: [],
      design: [
        { target: '总纲/越界.md', source: TEXT, startLine: 1, endLine: 999 },
        { target: '总纲/空区间.md', source: TEXT, startLine: 2, endLine: 2 },
        { target: '总纲/写入失败.md', source: TEXT, startLine: 1, endLine: 1 },
      ],
    })
    holders.writeAgentFile.mockRejectedValueOnce(new Error('目标被占用'))
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.design).toEqual([])
    expect(outcome.rejections.some(item => item.includes('行区间越界'))).toBe(true)
    expect(outcome.rejections.some(item => item.includes('行区间内容为空'))).toBe(true)
    expect(outcome.rejections.some(item => item.includes('设计稿落盘失败'))).toBe(true)
  })

  it('设计稿源不在台账内单独拒收（与正文同口径）', async () => {
    await writePlan({ chapters: [], design: [{ target: '总纲/00-总纲.md', source: '别的地方/稿.txt', startLine: 1, endLine: 1 }] })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.rejections[0]).toContain('设计稿源不在置备台账内')
  })

  it('设计稿重跑：上次导入落盘且未改动时允许覆盖', async () => {
    const target = '总纲/00-总纲.md'
    await mkdir(join(novelPath, '总纲'), { recursive: true })
    const old = '上次导入落盘的旧稿\n'
    await writeFile(join(novelPath, ...target.split('/')), old, 'utf-8')
    const checksumDir = join(novelPath, C().dirNames.material, CONFIG.sourceDir)
    await mkdir(checksumDir, { recursive: true })
    await writeFile(join(checksumDir, CONFIG.checksumFile), JSON.stringify({
      version: 1,
      chapters: [],
      design: [{ target, sha256: createHash('sha256').update(old).digest('hex') }],
      failed: [],
      holes: [],
      rejections: [],
    }), 'utf8')
    await writePlan({ chapters: [], design: [{ target, source: TEXT, startLine: 1, endLine: 2 }] })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.rejections).toEqual([])
    expect(outcome.design).toHaveLength(1)
    expect(await readFile(join(novelPath, ...target.split('/')), 'utf-8')).not.toBe(old)
  })

  it('设计稿目标已存在且不是本次导入落盘：拒绝覆盖（用户内容原样保留）', async () => {
    const target = '设计/角色设计/陈默.md'
    await mkdir(join(novelPath, '设计', '角色设计'), { recursive: true })
    await writeFile(join(novelPath, ...target.split('/')), '# 用户手写的角色卡\n', 'utf-8')
    await writePlan({ chapters: [], design: [{ target, source: TEXT, startLine: 1, endLine: 2 }] })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.design).toEqual([])
    expect(outcome.rejections[0]).toContain('拒绝覆盖')
    expect(await readFile(join(novelPath, ...target.split('/')), 'utf-8')).toContain('用户手写')
    expect(holders.writeAgentFile).not.toHaveBeenCalled()
  })

  it('置备目录绝对路径由工作空间常量拼装', () => {
    expect(importSourceDirAbs(novelPath)).toBe(join(novelPath, C().dirNames.material, CONFIG.sourceDir))
  })

  it('书名回写时工作空间未就绪按未回写处理（不抛错）', async () => {
    holders.getWorkspaceRoot.mockResolvedValueOnce(null)
    await writePlan({ title: '退役后我还在打排位', chapters: [], design: [] })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.titleApplied).toBeNull()
    expect(holders.updateNovelMeta).not.toHaveBeenCalled()
  })
})

describe('import-place / 设计稿搬运', () => {
  it('设计 / 规划目录内的目标逐字搬运', async () => {
    const textPath = TEXT
    await writePlan({
      chapters: [],
      design: [{ target: '总纲/00-总纲.md', source: textPath, startLine: 1, endLine: 4 }],
    })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.design).toHaveLength(1)
    expect(outcome.design[0]!.target).toBe('总纲/00-总纲.md')
    const written = await readFile(join(novelPath, '总纲', '00-总纲.md'), 'utf8')
    expect(written).toContain('陆昭来药铺。')
    // 换行归一到 LF（模型侧读取面一致），内容逐字保留
    expect(written.includes('\r')).toBe(false)
  })

  it('目标越出设计 / 规划目录即拒收（`..` 上溯、正文目录、任意路径都不放行）', async () => {
    const textPath = TEXT
    await writePlan({
      chapters: [],
      design: [
        { target: '设计/角色设计/../../越权.md', source: textPath, startLine: 1, endLine: 2 },
        { target: `${C().dirNames.mainText}/0001-起风.txt`, source: textPath, startLine: 1, endLine: 2 },
        { target: 'AGENTS.md', source: textPath, startLine: 1, endLine: 2 },
      ],
    })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.design).toEqual([])
    expect(outcome.rejections).toHaveLength(3)
    expect(outcome.rejections.every(item => item.includes('目标越权'))).toBe(true)
  })

  it('同一设计稿目标重复搬运：只写首条，后条如实拒收（大小写变体同判）', async () => {
    await writePlan({
      chapters: [],
      design: [
        { target: '总纲/00-总纲.md', source: TEXT, startLine: 1, endLine: 2 },
        { target: '总纲/00-总纲.MD', source: TEXT, startLine: 5, endLine: 7 },
        { target: '总纲/00-总纲.md', source: TEXT, startLine: 3, endLine: 4 },
      ],
    })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.design).toHaveLength(1)
    expect(outcome.design[0]!.startLine).toBe(1)
    expect(outcome.rejections.filter(item => item.includes('目标重复'))).toHaveLength(2)
    // 后两条从未落盘：磁盘上留的是首条内容，不是它们静默覆盖后的内容
    const written = await readFile(join(novelPath, '总纲', '00-总纲.md'), 'utf8')
    expect(written).toContain('第一章 起风')
    expect(written).not.toContain('雨下了三天')
    expect(written).not.toContain('白玉佩')
  })

  it('首条同目标条目因源非法被拒时，后一条仍可正常搬运', async () => {
    await writePlan({
      chapters: [],
      design: [
        { target: '总纲/00-总纲.md', source: '不存在/稿.txt', startLine: 1, endLine: 2 },
        { target: '总纲/00-总纲.md', source: TEXT, startLine: 5, endLine: 7 },
      ],
    })
    const plan = await readImportPlan(novelPath)
    const outcome = await placeImportPlan({ novelPath, novelId: 'nv-1', plan: plan!, agentId: 'global', taskId: 't1' })
    expect(outcome.design).toHaveLength(1)
    expect(outcome.rejections.some(item => item.includes('源不在置备台账内'))).toBe(true)
    expect(outcome.rejections.some(item => item.includes('目标重复'))).toBe(false)
    const written = await readFile(join(novelPath, '总纲', '00-总纲.md'), 'utf8')
    expect(written).toContain('雨下了三天')
  })
})

describe('import-place / 章号空洞', () => {
  it('连续章号无空洞，断号处逐个列出且不重排', () => {
    expect(findHoles([1, 2, 3])).toEqual([])
    expect(findHoles([1, 3])).toEqual([2])
    expect(findHoles([2, 5])).toEqual([1, 3, 4])
    expect(findHoles([])).toEqual([])
  })
})