/**
 * 单元测试：导入置备桥（建匿名书 + 全量镜像 + 候选表落盘 + 导入态收口 + 源路径校验）。
 * 真源 src/main/agent/import-staging.ts，规则全文见仓库根 AGENTS.md §3「外部小说导入」段。
 * 置备后的逐文件落盘由 tests/unit/agent/import-collect-extra.spec.ts 覆盖，
 * 按计划的逐字搬运由 tests/unit/agent/import-place.spec.ts 覆盖。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const holders = vi.hoisted(() => ({
  workspaceRoot: null as string | null,
  createNovel: vi.fn(),
  deleteNovel: vi.fn(async () => undefined),
  updateNovelImportState: vi.fn(async () => undefined),
  listNovels: vi.fn(async (): Promise<Array<{ id: string; name: string; path: string }>> => []),
  novelRecordPath: null as string | null,
  getAppConfigPath: vi.fn(() => 'C:/fake/config.json'),
  collectSources: vi.fn(),
  broadcastNovelsChanged: vi.fn(),
}))

const mockWriteLog = vi.hoisted(() => vi.fn())

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/fake/userData'), requestSingleInstanceLock: vi.fn(() => true) },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}))

vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: vi.fn(async () => holders.workspaceRoot),
  getAppConfigPath: holders.getAppConfigPath,
}))

vi.mock('../../../src/main/fs/novel-ops.js', () => ({
  createNovel: holders.createNovel,
  deleteNovel: holders.deleteNovel,
  updateNovelImportState: holders.updateNovelImportState,
  // 收口闸门按记录取小说目录读搬运校验台账：记录由 holders.novelRecordPath 控制
  getNovelRecord: vi.fn(async (_root: string, novelId: string) =>
    holders.novelRecordPath ? { id: novelId, name: '匿名小说', path: holders.novelRecordPath } : null),
  listNovels: holders.listNovels,
}))

vi.mock('../../../src/main/agent/import-collect.js', async importOriginal => {
  const mod = await importOriginal<typeof import('../../../src/main/agent/import-collect.js')>()
  return { ...mod, collectSources: holders.collectSources }
})

vi.mock('../../../src/main/logger.js', () => ({ writeLog: mockWriteLog }))

import {
  attachImportStagingWindowManager,
  assertActiveImport,
  finishImport,
  isImportRunning,
  abandonStagedImport,
  resolveImportSources,
  settleStagedImportsForTask,
  stageImport,
} from '../../../src/main/agent/import-staging.js'
import { IMPORT_CHAPTER_INDEX_LIMIT } from '../../../src/main/agent/import-place.js'
import { getWorkspaceRoot } from '../../../src/main/fs/workspace-init.js'
import { C } from '../../../src/shared/app-config.js'
import { rmWithRetry } from '../../helpers/cleanup'

const CONFIG = C().novelImport

let novelRoot: string

beforeEach(async () => {
  holders.workspaceRoot = 'C:/ws'
  // 窗口管理器是模块级注入（真实应用在 IPC 注册时挂一次），测试里逐例挂上以便断言广播
  attachImportStagingWindowManager({ broadcastNovelsChanged: holders.broadcastNovelsChanged } as never)
  novelRoot = await mkdtemp(join(tmpdir(), 'inkmind-staging-'))
  holders.createNovel.mockReset().mockResolvedValue({ id: 'nv-abc', path: join(novelRoot, 'nv-abc') })
  holders.deleteNovel.mockClear()
  holders.updateNovelImportState.mockClear().mockResolvedValue(undefined)
  holders.collectSources.mockReset().mockResolvedValue({
    manifest: {
      version: 2,
      novelDirName: 'nv-abc',
      entries: [
        { textPath: '整本稿/a.txt', duplicateOf: null, textPathKind: undefined },
      ],
      skipped: [],
      rejected: [],
    },
    sourceDirRel: `${C().dirNames.material}/${CONFIG.sourceDir}`,
    texts: [{ relPath: '整本稿/a.txt', sourcePath: 'a.txt', sourceRoot: '整本稿', text: '第一章 起风\n正文。\n', encoding: 'utf-8', lineCount: 2 }],
    usableTextCount: 1,
  })
  holders.broadcastNovelsChanged.mockClear()
  mockWriteLog.mockClear()
  // 记录默认查不到（收口闸门按记录取小说目录；各用例按需用 makeNovelWithLedger 造现场）
  holders.novelRecordPath = null
  holders.listNovels.mockReset().mockImplementation(async () =>
    holders.novelRecordPath ? [{ id: 'nv-abc', name: '匿名小说', path: holders.novelRecordPath }] : [],
  )
})

describe('import-staging / 源路径校验', () => {
  it('非数组 / 空数组报「无原稿」', async () => {
    await expect(resolveImportSources(undefined)).rejects.toThrow(C().uiMessages.importExternalNoSources)
    await expect(resolveImportSources([])).rejects.toThrow(C().uiMessages.importExternalNoSources)
    await expect(resolveImportSources('C:/a.txt')).rejects.toThrow(C().uiMessages.importExternalNoSources)
  })

  it('非字符串与纯空白条目逐项拒绝（不做静默过滤）', async () => {
    await expect(resolveImportSources([42])).rejects.toThrow(C().uiMessages.importExternalInvalidPath)
    await expect(resolveImportSources(['   '])).rejects.toThrow(C().uiMessages.importExternalInvalidPath)
    await expect(resolveImportSources(['C:/a.txt', ''])).rejects.toThrow(C().uiMessages.importExternalInvalidPath)
  })

  it('相对路径逐项拒绝（不以宿主进程 cwd 解析）', async () => {
    await expect(resolveImportSources(['稿/a.txt'])).rejects.toThrow(C().uiMessages.importExternalInvalidPath)
  })

  it('路径数超限拒绝', async () => {
    const many = Array.from({ length: C().limits.externalPickMaxFileCount + 1 }, (_item, index) => `C:/原稿${index}.txt`)
    await expect(resolveImportSources(many)).rejects.toThrow(C().uiMessages.importExternalSourcesExceeded)
  })

  it('合法路径去首尾空白后原样返回（格式判定在置备层，不在此处）', async () => {
    const paths = [resolve('a.txt'), resolve('b.pdf')]
    await expect(resolveImportSources(paths.map(path => '  ' + path + '  '))).resolves.toEqual(paths)
  })
})

describe('import-staging / 置备', () => {
  it('建匿名书 + 全量镜像 + 候选表落盘，置导入态并在途登记', async () => {
    const result = await stageImport(['C:/稿'], { ownerTaskId: 'task-staging' })

    expect(holders.createNovel).toHaveBeenCalledWith('C:/ws', { name: CONFIG.placeholderName }, 'C:/fake/config.json')
    expect(holders.collectSources).toHaveBeenCalledWith(join(novelRoot, 'nv-abc'), 'nv-abc', ['C:/稿'], undefined)
    expect(result.novelId).toBe('nv-abc')
    expect(result.sourceDirRel).toBe(`${C().dirNames.material}/${CONFIG.sourceDir}`)
    expect(result.candidateFileRel).toBe(`${C().dirNames.material}/${CONFIG.sourceDir}/${CONFIG.candidateFile}`)
    expect(result.manifestFileRel).toBe(`${C().dirNames.material}/${CONFIG.sourceDir}/${CONFIG.manifestFile}`)
    // 候选表随回执给出（模型不必再读盘）：标题行候选带稳定 id
    expect(result.candidates.files).toHaveLength(1)
    expect(result.candidates.files[0]!.candidates[0]).toMatchObject({ id: 'f0c0', line: 1, title: '起风' })
    // 候选表落盘在资料库/导入原稿/ 下
    const saved = JSON.parse(
      await readFile(join(novelRoot, 'nv-abc', C().dirNames.material, CONFIG.sourceDir, CONFIG.candidateFile), 'utf8'),
    ) as { files: unknown[] }
    expect(saved.files).toHaveLength(1)
  })

  it('置备成功后记录进入导入态、在途登记生效并广播列表', async () => {
    await stageImport(['C:/稿'], { ownerTaskId: 'task-staging' })
    expect(holders.updateNovelImportState).toHaveBeenCalledWith('C:/ws', 'nv-abc', 'importing', 'C:/fake/config.json')
    expect(isImportRunning('nv-abc')).toBe(true)
    expect(holders.broadcastNovelsChanged).toHaveBeenCalled()
  })

  it('调用方主动回滚（占位书已删除）时摘除在途登记，不残留阻塞打开', async () => {
    await stageImport(['C:/稿'], { ownerTaskId: 'task-staging' })
    expect(isImportRunning('nv-abc')).toBe(true)
    abandonStagedImport('nv-abc')
    expect(isImportRunning('nv-abc')).toBe(false)
  })

  it('isImportBusy：本进程在途登记为忙；无登记且记录非 importing/工作空间缺失为不忙', async () => {
    const { isImportBusy } = await import('../../../src/main/agent/import-staging.js')
    await stageImport(['C:/稿'], { ownerTaskId: 'task-staging' })
    expect(await isImportBusy('nv-abc')).toBe(true)
    abandonStagedImport('nv-abc')
    expect(await isImportBusy('nv-abc')).toBe(false)
    holders.workspaceRoot = null
    expect(await isImportBusy('nv-abc')).toBe(false)
  })

  it('置备失败：占位书连同已镜像的原件整体清理，不留空壳书', async () => {
    holders.collectSources.mockRejectedValueOnce(new Error('磁盘炸了'))
    await expect(stageImport(['C:/稿'], { ownerTaskId: 'task-staging' })).rejects.toThrow('磁盘炸了')
    expect(holders.deleteNovel).toHaveBeenCalledWith('C:/ws', 'nv-abc', true, 'C:/fake/config.json')
    // 建书即置导入态（镜像大目录期间不能被打开/删除），随后置备失败才回滚清理
    expect(holders.updateNovelImportState).toHaveBeenCalledWith('C:/ws', 'nv-abc', 'importing', 'C:/fake/config.json')
    expect(holders.updateNovelImportState.mock.invocationCallOrder[0])
      .toBeLessThan(holders.collectSources.mock.invocationCallOrder[0]!)
    expect(isImportRunning('nv-abc')).toBe(false)
  })

  it('登记段失败同样整体回滚：置导入态落盘失败时占位书清理、在途登记摘除', async () => {
    // 登记段（置导入态/广播）在回滚临界区内：任一失败走 deleteNovel + 摘登记，
    // 否则占位书残留列表、在途登记泄漏、模型重试再建第二本占位书
    holders.updateNovelImportState.mockRejectedValueOnce(new Error('导入态写盘失败'))
    await expect(stageImport(['C:/稿'], { ownerTaskId: 'task-staging' })).rejects.toThrow('导入态写盘失败')
    expect(holders.deleteNovel).toHaveBeenCalledWith('C:/ws', 'nv-abc', true, 'C:/fake/config.json')
    expect(isImportRunning('nv-abc')).toBe(false)
    expect(holders.collectSources).not.toHaveBeenCalled()
  })

  it('置备失败且清理也失败：只留 warn 痕，原错误照常上抛', async () => {
    holders.collectSources.mockRejectedValueOnce(new Error('磁盘炸了'))
    holders.deleteNovel.mockRejectedValueOnce(new Error('占位书被占用'))
    await expect(stageImport(['C:/稿'], { ownerTaskId: 'task-staging' })).rejects.toThrow('磁盘炸了')
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'main', expect.stringContaining('置备失败清理未竟'))
    expect(isImportRunning('nv-abc')).toBe(false)
  })

  it('零可读文本仍置备（全量镜像优先）：warn 留痕，书与导入态照常落地', async () => {
    holders.collectSources.mockResolvedValueOnce({
      manifest: { version: 2, novelDirName: 'nv-abc', entries: [{ textPath: null, duplicateOf: null }], skipped: [], rejected: [{ sourcePath: 'a.pdf', reason: 'pdf_unsupported' }] },
      sourceDirRel: `${C().dirNames.material}/${CONFIG.sourceDir}`,
      texts: [],
      usableTextCount: 0,
    })
    const result = await stageImport(['C:/稿'], { ownerTaskId: 'task-staging' })
    expect(result.usableTextCount).toBe(0)
    expect(result.archiveOnlyCount).toBe(1)
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'main', expect.stringContaining('未获得可读文本'))
    expect(holders.updateNovelImportState).toHaveBeenCalledWith('C:/ws', 'nv-abc', 'importing', 'C:/fake/config.json')
  })

  it('工作空间未就绪时置备直接拒绝（不建书）', async () => {
    holders.workspaceRoot = null
    await expect(stageImport(['C:/稿'], { ownerTaskId: 'task-staging' })).rejects.toThrow(C().uiMessages.workspaceNotReady)
    expect(holders.createNovel).not.toHaveBeenCalled()
  })
})

describe('import-staging / 收口', () => {
  /** 收口闸门夹具：造小说目录并写入搬运校验台账（ledger 传 undefined = 不写台账），记录指向它 */
  async function makeNovelWithLedger(ledger?: unknown, dirName = 'nv-abc', materialize = true): Promise<string> {
    const dir = join(novelRoot, dirName)
    const importDir = join(dir, C().dirNames.material, CONFIG.sourceDir)
    await mkdir(importDir, { recursive: true })
    if (ledger !== undefined) {
      let payload: unknown = ledger
      // 台账核验会回读每个登记文件并比对 sha：夹具按登记内容真实落盘并回填摘要
      if (materialize && typeof ledger !== 'string' && ledger && typeof ledger === 'object') {
        const materialized = structuredClone(ledger) as {
          chapters?: Array<{ index?: number; bodyPath?: string; sha256?: string }>
          design?: Array<{ target?: string; sha256?: string }>
        }
        payload = materialized
        for (const entry of materialized.chapters ?? []) {
          if (typeof entry.bodyPath !== 'string') continue
          const content = `第${entry.index ?? 1}章 夹具正文\n\n　　内容。\n`
          await mkdir(join(dir, entry.bodyPath, '..'), { recursive: true })
          await writeFile(join(dir, ...entry.bodyPath.split('/')), content, 'utf-8')
          entry.sha256 = createHash('sha256').update(content).digest('hex')
        }
        for (const entry of materialized.design ?? []) {
          if (typeof entry.target !== 'string') continue
          const content = `# 设计稿\n`
          await mkdir(join(dir, entry.target, '..'), { recursive: true })
          await writeFile(join(dir, ...entry.target.split('/')), content, 'utf-8')
          entry.sha256 = createHash('sha256').update(content).digest('hex')
        }
      }
      await writeFile(join(importDir, CONFIG.checksumFile), typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf-8')
    }
    holders.novelRecordPath = dir
    return dir
  }

  /** 已落盘一章的台账（done 收口的合法基线：0 章与章号空洞都不许「完成」） */
  const LEDGER_WITH_ONE_CHAPTER = {
    version: 1,
    chapters: [{ index: 1, bodyPath: '正文/0001-开端.md', source: '稿/a.txt', startLine: 1, endLine: 20, sha256: 'a'.repeat(64), bytes: 128 }],
    design: [],
    failed: [],
    holes: [],
    rejections: [],
  }

  beforeEach(async () => {
    await makeNovelWithLedger(LEDGER_WITH_ONE_CHAPTER)
  })

  afterEach(() => {
    abandonStagedImport('nv-abc')
  })

  it('done：清除导入态、摘在途登记、广播列表', async () => {
    await stageImport(['C:/稿'], { ownerTaskId: 'task-staging' })
    holders.broadcastNovelsChanged.mockClear()

    await finishImport('nv-abc', 'done', '正文 3 章，设计层已归纳')

    expect(holders.updateNovelImportState).toHaveBeenCalledWith('C:/ws', 'nv-abc', undefined, 'C:/fake/config.json')
    expect(isImportRunning('nv-abc')).toBe(false)
    expect(holders.broadcastNovelsChanged).toHaveBeenCalled()
  })

  it('unfinished：标记未完成（书仍可进入查看已落盘内容）', async () => {
    await stageImport(['C:/稿'], { ownerTaskId: 'task-staging' })
    await finishImport('nv-abc', 'unfinished', '模型中断')
    expect(holders.updateNovelImportState).toHaveBeenCalledWith('C:/ws', 'nv-abc', 'unfinished', 'C:/fake/config.json')
    expect(isImportRunning('nv-abc')).toBe(false)
  })

  it('工作空间未就绪时 done 拒绝收口（fail-closed：无从核对就不放书进列表）', async () => {
    await stageImport(['C:/稿'], { ownerTaskId: 'task-staging' })
    holders.updateNovelImportState.mockClear()
    holders.workspaceRoot = null
    await expect(finishImport('nv-abc', 'done')).rejects.toThrow(/工作空间不可用/)
    expect(holders.updateNovelImportState).not.toHaveBeenCalled()
    expect(isImportRunning('nv-abc')).toBe(true)
  })

  it('工作空间未就绪时 unfinished 照常收口（未完成不受台账约束）', async () => {
    await stageImport(['C:/稿'], { ownerTaskId: 'task-staging' })
    holders.workspaceRoot = null
    await expect(finishImport('nv-abc', 'unfinished')).resolves.toBeUndefined()
    expect(isImportRunning('nv-abc')).toBe(false)
  })

  it('窗口管理器尚未注入时收口不炸（模块不依赖装配顺序）', async () => {
    await stageImport(['C:/稿'], { ownerTaskId: 'task-staging' })
    holders.updateNovelImportState.mockClear()
    attachImportStagingWindowManager(null as never)
    await expect(finishImport('nv-abc', 'done')).resolves.toBeUndefined()
    expect(holders.updateNovelImportState).toHaveBeenCalledWith('C:/ws', 'nv-abc', undefined, 'C:/fake/config.json')
  })

  it('未发起或已收口的导入拒绝再次收口（归属校验先于写盘）', async () => {
    holders.updateNovelImportState.mockClear()
    await expect(finishImport('nv-abc', 'done')).rejects.toThrow(/没有进行中的导入/)
    await expect(finishImport('nv-abc', 'unfinished')).rejects.toThrow(/没有进行中的导入/)
    expect(holders.updateNovelImportState).not.toHaveBeenCalled()
  })

  it('他任务不能收口本任务发起的导入', async () => {
    await stageImport(['C:/稿'], { ownerTaskId: 'task-owner' })
    holders.updateNovelImportState.mockClear()
    await expect(finishImport('nv-abc', 'unfinished', undefined, 'task-other')).rejects.toThrow(/无权操作其它任务/)
    expect(holders.updateNovelImportState).not.toHaveBeenCalled()
    expect(isImportRunning('nv-abc')).toBe(true)
  })

  it('收口写态失败：拒绝并向模型报错，在途登记保留以便重试（不谎报成功）', async () => {
    await stageImport(['C:/稿'], { ownerTaskId: 'task-staging' })
    holders.updateNovelImportState.mockRejectedValueOnce(new Error('配置写盘失败'))
    await expect(finishImport('nv-abc', 'done')).rejects.toThrow('配置写盘失败')
    expect(isImportRunning('nv-abc')).toBe(true)
  })

  it('done 且台账有未成功条目：拒绝收口（导入态不动、在途登记不摘）', async () => {
    await stageImport(['C:/稿'], { ownerTaskId: 'task-staging' })
    holders.updateNovelImportState.mockClear()
    await makeNovelWithLedger({
      ...LEDGER_WITH_ONE_CHAPTER,
      failed: [{ index: 2, reason: '源文本不在置备台账内: 稿/b.txt' }, { reason: undefined }],
      rejections: ['设计稿目标越权（只允许设计 / 规划目录）: ../x.md'],
    })
    await expect(finishImport('nv-abc', 'done')).rejects.toThrow(/仍有 3 项未搬运成功/)
    expect(holders.updateNovelImportState).not.toHaveBeenCalled()
    expect(isImportRunning('nv-abc')).toBe(true)
  })

  it('done 且台账 0 章：拒绝收口（不放「0 章完成」的书进列表）', async () => {
    await stageImport(['C:/稿'], { ownerTaskId: 'task-staging' })
    holders.updateNovelImportState.mockClear()
    await makeNovelWithLedger({ ...LEDGER_WITH_ONE_CHAPTER, chapters: [] })
    await expect(finishImport('nv-abc', 'done')).rejects.toThrow(/没有任何已落盘章节/)
    expect(holders.updateNovelImportState).not.toHaveBeenCalled()
    expect(isImportRunning('nv-abc')).toBe(true)
  })

  it('done 且台账登记的文件被删：拒绝收口（台账不能替代磁盘事实）', async () => {
    await stageImport(['C:/稿'], { ownerTaskId: 'task-staging' })
    holders.updateNovelImportState.mockClear()
    const dir = await makeNovelWithLedger(LEDGER_WITH_ONE_CHAPTER)
    await rm(join(dir, ...LEDGER_WITH_ONE_CHAPTER.chapters[0]!.bodyPath.split('/')))
    await expect(finishImport('nv-abc', 'done')).rejects.toThrow(/文件不存在/)
    expect(holders.updateNovelImportState).not.toHaveBeenCalled()
    expect(isImportRunning('nv-abc')).toBe(true)
  })

  it('done 且台账登记的摘要与磁盘不一致（被改写）：拒绝收口', async () => {
    await stageImport(['C:/稿'], { ownerTaskId: 'task-staging' })
    holders.updateNovelImportState.mockClear()
    const dir = await makeNovelWithLedger(LEDGER_WITH_ONE_CHAPTER)
    await writeFile(join(dir, ...LEDGER_WITH_ONE_CHAPTER.chapters[0]!.bodyPath.split('/')), '被篡改的内容', 'utf-8')
    await expect(finishImport('nv-abc', 'done')).rejects.toThrow(/内容与搬运台账不一致/)
    expect(holders.updateNovelImportState).not.toHaveBeenCalled()
  })

  it('台账路径越权 / 空文件 / 记录损坏 / 重复章号 / 实际空洞 / 设计稿损坏：逐项拒绝 done', async () => {
    const cases: Array<{ ledger: unknown; pattern: RegExp; materialize?: boolean }> = [
      { ledger: { chapters: [{ index: 1, bodyPath: '../越权.md', sha256: 'f'.repeat(64) }], design: [], failed: [], holes: [], rejections: [] }, pattern: /台账路径非法/ },
      { ledger: { chapters: [{ index: 1, bodyPath: '正文/空.md', sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' }], design: [], failed: [], holes: [], rejections: [] }, pattern: /文件为空/ },
      { ledger: { chapters: [{ index: 1 }], design: [], failed: [], holes: [], rejections: [] }, pattern: /记录损坏/ },
      { ledger: { chapters: [{ index: 1, bodyPath: '正文/重复.md', sha256: 'a'.repeat(64) }, { index: 1, bodyPath: '正文/重复2.md', sha256: 'b'.repeat(64) }], design: [], failed: [], holes: [], rejections: [] }, pattern: /重复章号/, materialize: true },
      { ledger: { chapters: [{ index: 1, bodyPath: '正文/一.md', sha256: 'a'.repeat(64) }, { index: 3, bodyPath: '正文/三.md', sha256: 'c'.repeat(64) }], design: [], failed: [], holes: [], rejections: [] }, pattern: /章号有空洞/, materialize: true },
      { ledger: { chapters: [{ index: 1, bodyPath: '正文/一.md', sha256: 'a'.repeat(64) }], design: [{ target: '设计/角色.md' }], failed: [], holes: [], rejections: [] }, pattern: /设计稿记录损坏/, materialize: true },
      { ledger: { chapters: [{ index: 1, bodyPath: '正文/一.md', sha256: 'a'.repeat(64) }], design: [{ target: '设计/角色.md', sha256: 'a'.repeat(64) }], failed: [], holes: [], rejections: [] }, pattern: /内容与搬运台账不一致/, materialize: true },
      { ledger: { chapters: [{ index: IMPORT_CHAPTER_INDEX_LIMIT + 1, bodyPath: '正文/超限.md', sha256: 'a'.repeat(64) }], design: [], failed: [], holes: [], rejections: [] }, pattern: /章号超出上限/, materialize: true },
    ]
    for (const [position, item] of cases.entries()) {
      const dirName = `nv-case-${position}`
      const dir = await makeNovelWithLedger(item.ledger, dirName, item.materialize === true)
      // 为「空文件」用例真实落一个空文件；其余路径不落盘，命中路径/损坏优先判定
      if (position === 1) {
        await mkdir(join(dir, '正文'), { recursive: true })
        await writeFile(join(dir, '正文', '空.md'), '', 'utf-8')
      }
      // 设计稿记录损坏用例需要合法章记录先过闸，再把设计条目的摘要字段删掉
      if (position === 5) {
        const ledgerPath = join(dir, C().dirNames.material, CONFIG.sourceDir, CONFIG.checksumFile)
        const ledger = JSON.parse(await readFile(ledgerPath, 'utf-8')) as { design: Array<Record<string, unknown>> }
        delete ledger.design[0]!.sha256
        await writeFile(ledgerPath, JSON.stringify(ledger), 'utf-8')
      }
      // 摘要与磁盘不一致用例：materialize 已按正确摘要落盘，再把设计稿内容改掉
      if (position === 6) {
        await writeFile(join(dir, '设计', '角色.md'), '被篡改的设计稿', 'utf-8')
      }
      holders.novelRecordPath = dir
      abandonStagedImport('nv-abc')
      await stageImport(['C:/稿'], { ownerTaskId: 'task-staging' })
      holders.updateNovelImportState.mockClear()
      await expect(finishImport('nv-abc', 'done')).rejects.toThrow(item.pattern)
      expect(holders.updateNovelImportState).not.toHaveBeenCalled()
    }
  })

  it('done 且台账有章号空洞：拒绝收口', async () => {
    await stageImport(['C:/稿'], { ownerTaskId: 'task-staging' })
    holders.updateNovelImportState.mockClear()
    await makeNovelWithLedger({ ...LEDGER_WITH_ONE_CHAPTER, holes: [2, 3] })
    await expect(finishImport('nv-abc', 'done')).rejects.toThrow(/章号有空洞/)
    expect(holders.updateNovelImportState).not.toHaveBeenCalled()
  })

  it('done 且台账缺失：拒绝收口（先搬运，或改 unfinished）', async () => {
    await stageImport(['C:/稿'], { ownerTaskId: 'task-staging' })
    holders.updateNovelImportState.mockClear()
    await makeNovelWithLedger(undefined, 'nv-empty')
    await expect(finishImport('nv-abc', 'done')).rejects.toThrow(/未找到搬运校验台账/)
    expect(holders.updateNovelImportState).not.toHaveBeenCalled()
  })

  it('done 且台账损坏：拒绝收口', async () => {
    await stageImport(['C:/稿'], { ownerTaskId: 'task-staging' })
    holders.updateNovelImportState.mockClear()
    await makeNovelWithLedger('{ 坏 JSON')
    await expect(finishImport('nv-abc', 'done')).rejects.toThrow(/搬运校验台账损坏/)
    expect(holders.updateNovelImportState).not.toHaveBeenCalled()
  })

  it('小说记录查不到：拒绝收口并报小说不存在', async () => {
    await stageImport(['C:/稿'], { ownerTaskId: 'task-staging' })
    holders.updateNovelImportState.mockClear()
    holders.novelRecordPath = null
    await expect(finishImport('nv-abc', 'done')).rejects.toThrow(/小说不存在/)
    expect(holders.updateNovelImportState).not.toHaveBeenCalled()
  })

  it('unfinished 不受台账约束：有失败条目也能收口', async () => {
    await stageImport(['C:/稿'], { ownerTaskId: 'task-staging' })
    await makeNovelWithLedger({ version: 1, failed: [{ index: 1, reason: '落盘失败: x' }], rejections: [] })
    await expect(finishImport('nv-abc', 'unfinished', '两条没搬进去')).resolves.toBeUndefined()
    expect(holders.updateNovelImportState).toHaveBeenCalledWith('C:/ws', 'nv-abc', 'unfinished', 'C:/fake/config.json')
  })
})

describe('import-staging / 任务收尾归一', () => {
  it('发起任务结束仍未收口：摘在途登记、释放后台租约、记录归一为 unfinished 并广播', async () => {
    await stageImport(['C:/稿'], { ownerTaskId: 'task-owner' })
    expect(isImportRunning('nv-abc')).toBe(true)
    const leasePath = join(novelRoot, 'nv-abc', '.inkmind', 'background-tasks', 'import-task-owner.json')
    expect(existsSync(leasePath)).toBe(true)
    holders.updateNovelImportState.mockClear()
    holders.broadcastNovelsChanged.mockClear()

    await settleStagedImportsForTask('task-owner')

    expect(isImportRunning('nv-abc')).toBe(false)
    expect(existsSync(leasePath)).toBe(false)
    expect(holders.updateNovelImportState).toHaveBeenCalledWith('C:/ws', 'nv-abc', 'unfinished', 'C:/fake/config.json')
    expect(holders.broadcastNovelsChanged).toHaveBeenCalled()
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'main', expect.stringContaining('已标记未完成'))
  })

  it('其它任务结束不影响在途导入', async () => {
    await stageImport(['C:/稿'], { ownerTaskId: 'task-owner' })
    holders.updateNovelImportState.mockClear()

    await settleStagedImportsForTask('task-other')

    expect(isImportRunning('nv-abc')).toBe(true)
    expect(holders.updateNovelImportState).not.toHaveBeenCalled()
  })

  it('已正常收口的导入不再被任务收尾二次改动', async () => {
    await stageImport(['C:/稿'], { ownerTaskId: 'task-owner' })
    await finishImport('nv-abc', 'unfinished', '模型已收口')
    holders.updateNovelImportState.mockClear()

    await settleStagedImportsForTask('task-owner')

    expect(holders.updateNovelImportState).not.toHaveBeenCalled()
  })

  it('任务结束时工作空间不可得：摘登记但不写记录（启动自愈下次兜底）', async () => {
    await stageImport(['C:/稿'], { ownerTaskId: 'task-owner' })
    holders.workspaceRoot = null
    holders.updateNovelImportState.mockClear()

    await settleStagedImportsForTask('task-owner')

    expect(isImportRunning('nv-abc')).toBe(false)
    expect(holders.updateNovelImportState).not.toHaveBeenCalled()
  })

  it('归一记录写盘失败只留痕，不影响在途登记摘除', async () => {
    await stageImport(['C:/稿'], { ownerTaskId: 'task-owner' })
    holders.updateNovelImportState.mockRejectedValueOnce(new Error('写盘失败'))

    await settleStagedImportsForTask('task-owner')

    expect(isImportRunning('nv-abc')).toBe(false)
    expect(mockWriteLog).toHaveBeenCalledWith('warn', 'main', expect.stringContaining('归一失败'))
  })

  it('导入租约超时：摘登记、归一出厂未完成并广播留痕', async () => {
    const callbacks: Array<() => void> = []
    const realSetTimeout = globalThis.setTimeout
    const timerSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...args: unknown[]) => void, _ms?: number, ...args: unknown[]) => {
      callbacks.push(() => fn(...args))
      const timer = realSetTimeout(() => undefined, 60_000)
      timer.unref?.()
      return timer
    }) as typeof setTimeout)
    try {
      await stageImport(['C:/稿'], { ownerTaskId: 'task-expire' })
      expect(callbacks).toHaveLength(1)
      holders.updateNovelImportState.mockClear()
      holders.broadcastNovelsChanged.mockClear()
      mockWriteLog.mockClear()
      callbacks[0]!()
      await vi.waitFor(() => expect(isImportRunning('nv-abc')).toBe(false))
      await vi.waitFor(() => expect(mockWriteLog).toHaveBeenCalledWith(
        'warn',
        'main',
        expect.stringContaining('导入租约超时未收口'),
      ))
      expect(holders.updateNovelImportState).toHaveBeenCalledWith('C:/ws', 'nv-abc', 'unfinished', 'C:/fake/config.json')
      expect(holders.broadcastNovelsChanged).toHaveBeenCalled()
    } finally {
      timerSpy.mockRestore()
    }
  })

  it('合法活动为导入租约续期：断言在途归属后重挂超时器', async () => {
    const callbacks: Array<() => void> = []
    const realSetTimeout = globalThis.setTimeout
    const timerSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...args: unknown[]) => void, _ms?: number, ...args: unknown[]) => {
      callbacks.push(() => fn(...args))
      const timer = realSetTimeout(() => undefined, 60_000)
      timer.unref?.()
      return timer
    }) as typeof setTimeout)
    try {
      await stageImport(['C:/稿'], { ownerTaskId: 'task-renew' })
      expect(callbacks).toHaveLength(1)
      // 每次合法活动（import_place / import_finish 前的归属校验）都续期：长导入不被固定窗口误杀
      assertActiveImport('nv-abc', 'task-renew')
      expect(callbacks).toHaveLength(2)
      expect(isImportRunning('nv-abc')).toBe(true)
    } finally {
      timerSpy.mockRestore()
      abandonStagedImport('nv-abc')
    }
  })

  it('过期回调按 ownerTaskId 归属校验：旧任务的迟到租约不摘新任务登记', async () => {
    const callbacks: Array<() => void> = []
    const realSetTimeout = globalThis.setTimeout
    const timerSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...args: unknown[]) => void, _ms?: number, ...args: unknown[]) => {
      callbacks.push(() => fn(...args))
      const timer = realSetTimeout(() => undefined, 60_000)
      timer.unref?.()
      return timer
    }) as typeof setTimeout)
    try {
      await stageImport(['C:/稿'], { ownerTaskId: 'task-old' })
      abandonStagedImport('nv-abc')
      await stageImport(['C:/稿'], { ownerTaskId: 'task-new' })
      expect(callbacks).toHaveLength(2)
      holders.updateNovelImportState.mockClear()
      callbacks[0]!()
      await Promise.resolve()
      await Promise.resolve()
      expect(isImportRunning('nv-abc')).toBe(true)
      expect(holders.updateNovelImportState).not.toHaveBeenCalled()
    } finally {
      timerSpy.mockRestore()
    }
  })

  it('租约超时收口故障：空间读取抛错与写盘失败均只留痕，不阻断登记摘除与广播', async () => {
    const callbacks: Array<() => void> = []
    const realSetTimeout = globalThis.setTimeout
    const timerSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...args: unknown[]) => void, _ms?: number, ...args: unknown[]) => {
      callbacks.push(() => fn(...args))
      const timer = realSetTimeout(() => undefined, 60_000)
      timer.unref?.()
      return timer
    }) as typeof setTimeout)
    try {
      await stageImport(['C:/稿'], { ownerTaskId: 'task-fail' })
      holders.broadcastNovelsChanged.mockClear()
      mockWriteLog.mockClear()
      vi.mocked(getWorkspaceRoot).mockRejectedValueOnce(new Error('工作空间读取失败'))
      callbacks[0]!()
      await vi.waitFor(() => expect(isImportRunning('nv-abc')).toBe(false))
      await vi.waitFor(() => expect(mockWriteLog).toHaveBeenCalledWith(
        'warn',
        'main',
        expect.stringContaining('导入租约超时未收口'),
      ))
      expect(holders.broadcastNovelsChanged).toHaveBeenCalled()

      await stageImport(['C:/稿'], { ownerTaskId: 'task-fail2' })
      holders.updateNovelImportState.mockRejectedValueOnce(new Error('写盘失败'))
      callbacks[1]!()
      await vi.waitFor(() => expect(mockWriteLog).toHaveBeenCalledWith(
        'warn',
        'main',
        expect.stringContaining('导入租约超时归一失败'),
      ))
      expect(isImportRunning('nv-abc')).toBe(false)
    } finally {
      timerSpy.mockRestore()
    }
  })
})

afterEach(async () => {
  await rmWithRetry(novelRoot)
})