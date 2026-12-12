/**
 * 会话直写车道（单一真源 src/main/agent/agent-write.ts）单测。
 *
 * 手法：真实 mkdtemp 临时目录 + 真实落盘 + 真实 isomorphic-git 版本历史（对齐
 * tests/integration/version-history.spec.ts 与 tests/unit/main/agent/version-repository-extra.spec.ts），
 * 只 mock electron（工作空间读盘链路需要 app.getPath('userData')），被测函数本身不 mock。
 *
 * 钉的契约：
 * - 路径形态守卫：relPath 词法非法在读盘前即中文拒绝；写入内容含空字符同样在读盘前拒绝；
 * - 归属重键：列表页全局会话（novelId == constants.globalAssistant.sessionId）写 `<novelDir>/...`
 *   时按首段命中小说记录，cwd/filePath/novelId 三者一起重键进目标书；未命中保持会话自身归属；
 * - baseline 三态：缺省 = 不做漂移判定（无条件覆盖）；null = 期望文件不存在（expectMissing）；
 *   字符串 = 内容 CAS，漂移即拒且磁盘一字不动（错误文案真源 uiMessages.writeConflictDetected）；
 * - 版本车道：写入落盘并产出 fileChange 摘要（含版本标识、增删行数、lineChanges 合计、taskId），
 *   版本历史里可查到该条目；
 * - 非版本管辖路径（.csv 等杂项）：不建历史但仍返回变更摘要（versionId 为空串、行级增删按
 *   实际基线现算），写入走与版本车道同口径的条件原子写；baseline 缺省时以文件当前内容为基线；
 * - isWriteOkHistoryFailed：「文件已落盘、历史提交失败」哨兵的前缀判定。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let userDataDir = ''
vi.mock('electron', () => ({
  app: {
    getPath: vi.fn((name: string) => (name === 'userData' ? userDataDir : tmpdir())),
    getAppPath: () => process.cwd(),
  },
  ipcMain: { handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
}))

import { isWriteOkHistoryFailed, writeAgentFile, WriteOkHistoryFailedError } from '../../../../src/main/agent/agent-write.js'
import { getVersionRepository, releaseVersionRepository } from '../../../../src/main/agent/version-repository.js'
import { evictWorkspaceRealPath } from '../../../../src/main/fs/workspace-path-guard.js'
import { evictStatusStoreCache } from '../../../../src/main/fs/status-store.js'
import { C } from '../../../../src/shared/app-config.js'
import { rmWithRetry } from '../../../helpers/cleanup'

/** 小说目录名即记录 id（书号解耦：目录名 = 随机 ID） */
const NOVEL_ID = `nv-${'c'.repeat(16)}`
/** 版本车道管辖内的目标（Markdown） */
const MD_PATH = '伏笔/第一章伏笔.md'
/** 版本仓库管辖外的目标（CSV 杂项：落盘但不进历史） */
const CSV_PATH = '资料库/数据表.csv'

let cwd: string
let workspace: string
let novelDir: string

beforeEach(async () => {
  userDataDir = await mkdtemp(join(tmpdir(), 'inkmind-agent-write-user-'))
  // cwd 扮演小说目录（版本仓库的 gitdir 建在它下面）
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-agent-write-novel-'))
  // workspace 扮演工作空间根（全局会话的 cwd）
  workspace = await mkdtemp(join(tmpdir(), 'inkmind-agent-write-ws-'))
  novelDir = join(workspace, NOVEL_ID)
  await mkdir(join(novelDir, C().dirNames.mainText), { recursive: true })
  // 应用配置真源 = userData 根目录 config.json（getAppConfigDir 不加 .inkmind 段）
  await writeFile(
    join(userDataDir, 'config.json'),
    JSON.stringify({ workspaceRoot: workspace, novels: [{ id: NOVEL_ID, name: '书甲', path: novelDir }] }),
    'utf-8',
  )
  evictWorkspaceRealPath(cwd)
  evictWorkspaceRealPath(workspace)
  evictWorkspaceRealPath(novelDir)
  evictStatusStoreCache(cwd)
  evictStatusStoreCache(workspace)
  evictStatusStoreCache(novelDir)
})

afterEach(async () => {
  releaseVersionRepository(cwd, NOVEL_ID)
  releaseVersionRepository(cwd, C().globalAssistant.sessionId)
  releaseVersionRepository(novelDir, NOVEL_ID)
  releaseVersionRepository(workspace, C().globalAssistant.sessionId)
  evictWorkspaceRealPath(cwd)
  evictWorkspaceRealPath(workspace)
  evictWorkspaceRealPath(novelDir)
  evictStatusStoreCache(cwd)
  evictStatusStoreCache(workspace)
  evictStatusStoreCache(novelDir)
  await rmWithRetry(cwd)
  await rmWithRetry(workspace)
  await rmWithRetry(userDataDir)
  vi.restoreAllMocks()
})

/** 写入参数基线：只覆盖目标与内容，其余走与生产调用方同形的默认值 */
function writeParams(overrides: Partial<Parameters<typeof writeAgentFile>[0]> = {}) {
  return {
    cwd,
    novelId: NOVEL_ID,
    relPath: MD_PATH,
    content: '第一版内容\n',
    agentId: 'outline-main',
    taskId: 'task-1',
    ...overrides,
  }
}

describe('路径与内容入参守卫', () => {
  it('relPath 词法非法（越界/绝对/含 NUL/空串）：读盘前即中文拒绝，会话目录零新增文件', async () => {
    for (const relPath of ['../越界.md', join(tmpdir(), 'abs.md'), '伏笔/坏\0.md', '']) {
      await expect(writeAgentFile(writeParams({ relPath }))).rejects.toThrow('写入目标路径无效')
    }
    // 守卫在任何读盘/写盘之前返回：会话目录里不会凭空长出 伏笔/ 或任何目标文件
    expect(await readdir(cwd)).toEqual([])
  })

  it('写入内容含空字符：读盘前即中文拒绝，磁盘内容保持原样', async () => {
    await mkdir(join(cwd, '伏笔'), { recursive: true })
    await writeFile(join(cwd, MD_PATH), '原有内容\n', 'utf-8')
    await expect(writeAgentFile(writeParams({ content: '坏内容\0尾' }))).rejects.toThrow('写入内容不能包含空字符')
    expect(await readFile(join(cwd, MD_PATH), 'utf-8')).toBe('原有内容\n')
    // 守卫失败不落版本节点
    expect((await getVersionRepository(cwd, NOVEL_ID).listVersions()).items).toEqual([])
  })

  it('目标不是普通文件（同名目录占位）：读基线的 IO 故障原样上抛，不被降级成「文件不存在」', async () => {
    // readExistingContent 只把 ENOENT 视作「不存在」，EISDIR 等真实 IO 故障必须原样上抛，
    // 否则会把「目标不是普通文件」静默降级成首写
    await mkdir(join(cwd, '资料库', '数据表.csv'), { recursive: true })
    await expect(writeAgentFile(writeParams({ relPath: CSV_PATH, content: '覆盖表\n', baseline: '原表\n' })))
      .rejects.toThrow(/EISDIR/)
  })
})

describe('版本车道：baseline 三态与变更摘要', () => {
  it('baseline 缺省：不做漂移判定，连续两次写入都无条件覆盖并各留一个版本', async () => {
    const first = await writeAgentFile(writeParams({ content: '第一版\n' }))
    expect(first.filePath).toBe(MD_PATH)
    expect(first.novelId).toBe(NOVEL_ID)
    expect(first.cwd).toBe(cwd)
    // 版本标识来自真实 git 提交；增删行数与 lineChanges 合计自洽
    expect(first.fileChange.versionId).toMatch(/^[0-9a-f]{40}$/)
    expect(first.fileChange).toMatchObject({ filePath: MD_PATH, operation: 'replace', taskId: 'task-1' })
    expect(first.fileChange.addedLines).toBe(1)
    expect(first.fileChange.removedLines).toBe(0)
    expect(first.fileChange.lineChanges).toBe(first.fileChange.addedLines + first.fileChange.removedLines)
    expect(await readFile(join(cwd, MD_PATH), 'utf-8')).toBe('第一版\n')

    const second = await writeAgentFile(writeParams({ content: '第二版内容\n' }))
    expect(second.fileChange).toMatchObject({ addedLines: 1, removedLines: 1 })
    expect(await readFile(join(cwd, MD_PATH), 'utf-8')).toBe('第二版内容\n')
    const items = (await getVersionRepository(cwd, NOVEL_ID).listVersions({ filePath: MD_PATH })).items
    expect(items.map(item => item.versionId)).toEqual([second.fileChange.versionId, first.fileChange.versionId])
  })

  it('baseline=null：文件不存在时按 expectMissing 放行（首写）', async () => {
    const result = await writeAgentFile(writeParams({ content: '首写内容\n', baseline: null }))
    expect(result.fileChange.versionId).toMatch(/^[0-9a-f]{40}$/)
    expect(await readFile(join(cwd, MD_PATH), 'utf-8')).toBe('首写内容\n')
  })

  it('baseline=null：文件已存在时按「本轮未观察到」拒绝，磁盘内容与历史均不动', async () => {
    await mkdir(join(cwd, '伏笔'), { recursive: true })
    await writeFile(join(cwd, MD_PATH), '用户原稿\n', 'utf-8')
    // 基线为 null = 本轮从未观察到该文件（官方 FS_NOT_OBSERVED 同口径）：文案与「观察后被改动」分流
    await expect(writeAgentFile(writeParams({ content: 'AI 覆盖稿\n', baseline: null })))
      .rejects.toThrow(C().uiMessages.writeTargetNotObserved)
    expect(await readFile(join(cwd, MD_PATH), 'utf-8')).toBe('用户原稿\n')
    expect((await getVersionRepository(cwd, NOVEL_ID).listVersions()).items).toEqual([])
  })

  it('baseline 为内容且与磁盘一致：CAS 放行并留版本', async () => {
    await mkdir(join(cwd, '伏笔'), { recursive: true })
    await writeFile(join(cwd, MD_PATH), '任务开始时的基线\n', 'utf-8')
    const result = await writeAgentFile(writeParams({ content: '基线之上的改写\n', baseline: '任务开始时的基线\n' }))
    expect(result.fileChange.versionId).toMatch(/^[0-9a-f]{40}$/)
    expect(await readFile(join(cwd, MD_PATH), 'utf-8')).toBe('基线之上的改写\n')
  })

  it('baseline 为内容但磁盘已被外部改动：按漂移拒绝，磁盘一字不动', async () => {
    await mkdir(join(cwd, '伏笔'), { recursive: true })
    await writeFile(join(cwd, MD_PATH), '用户又手改了一遍\n', 'utf-8')
    await expect(writeAgentFile(writeParams({ content: 'AI 覆盖稿\n', baseline: '任务开始时的基线\n' })))
      .rejects.toThrow(C().uiMessages.writeConflictDetected)
    expect(await readFile(join(cwd, MD_PATH), 'utf-8')).toBe('用户又手改了一遍\n')
  })

  it('正文路径由装配器收口：标题行/空行/全角缩进/尾随换行在落盘 chokepoint 统一施加', async () => {
    const result = await writeAgentFile(writeParams({
      relPath: `${C().dirNames.mainText}/第1章.txt`,
      content: '第1章 起\n段一。\n\n段二。',
    }))
    expect(result.filePath).toBe(`${C().dirNames.mainText}/第1章.txt`)
    expect(await readFile(join(cwd, C().dirNames.mainText, '第1章.txt'), 'utf-8')).toBe('第1章 起\n\n　　段一。\n　　段二。\n')
  })
})

describe('章纲标题唯一性写入闸门', () => {
  it('不同章号但标题同名：拒绝写入，既有文件与目标文件均保持磁盘原样', async () => {
    const existing = `${C().dirNames.chapterOutline}/第一卷/0001-起风.md`
    const target = `${C().dirNames.chapterOutline}/第二卷/0012-第十二章 起风.tl`
    await mkdir(join(cwd, C().dirNames.chapterOutline, '第一卷'), { recursive: true })
    await writeFile(join(cwd, existing), '既有章纲\n', 'utf-8')

    await expect(writeAgentFile(writeParams({ relPath: target, content: '新章纲\n', baseline: null })))
      .rejects.toThrow('章节标题「起风」已存在')
    expect(await readFile(join(cwd, existing), 'utf-8')).toBe('既有章纲\n')
    await expect(readFile(join(cwd, target), 'utf-8')).rejects.toThrow()
    expect((await getVersionRepository(cwd, NOVEL_ID).listVersions()).items).toEqual([])
  })

  it('同文件自身编辑不算重复，连续写入均留版本', async () => {
    const path = `${C().dirNames.chapterOutline}/第一卷/0001-起风.md`
    const first = await writeAgentFile(writeParams({ relPath: path, content: '第一版\n', baseline: null }))
    const second = await writeAgentFile(writeParams({ relPath: path, content: '第二版\n', baseline: '第一版\n' }))
    expect(second.fileChange.versionId).not.toBe(first.fileChange.versionId)
    expect(await readFile(join(cwd, path), 'utf-8')).toBe('第二版\n')
  })

  it('skipVersion 旁路同样拒绝重复章纲标题，磁盘不变', async () => {
    const existing = `${C().dirNames.chapterOutline}/0001-同名.md`
    const target = `${C().dirNames.chapterOutline}/0002-同名.mind`
    await mkdir(join(cwd, C().dirNames.chapterOutline), { recursive: true })
    await writeFile(join(cwd, existing), '既有章纲\n', 'utf-8')

    await expect(writeAgentFile(writeParams({ relPath: target, content: '重复章纲\n', baseline: null, skipVersion: true })))
      .rejects.toThrow('章节标题「同名」已存在')
    await expect(readFile(join(cwd, target), 'utf-8')).rejects.toThrow()
    expect(await readFile(join(cwd, existing), 'utf-8')).toBe('既有章纲\n')
  })

  it('正文或设计目录里的同名文件不参与章纲写入拦截', async () => {
    const bodyPath = `${C().dirNames.mainText}/0001-同名.txt`
    const target = `${C().dirNames.chapterOutline}/0002-同名.md`
    await mkdir(join(cwd, C().dirNames.mainText), { recursive: true })
    await writeFile(join(cwd, bodyPath), '正文\n', 'utf-8')
    const result = await writeAgentFile(writeParams({ relPath: target, content: '章纲\n', baseline: null }))
    expect(result.filePath).toBe(target)
    expect(await readFile(join(cwd, target), 'utf-8')).toBe('章纲\n')
  })
})

describe('非版本管辖路径：不建历史但返回变更摘要', () => {
  it('baseline 缺省 + 文件已存在：以文件当前内容为基线覆盖，摘要按实际基线现算行级增删', async () => {
    await mkdir(join(cwd, '资料库'), { recursive: true })
    await writeFile(join(cwd, CSV_PATH), '旧一行\n旧二行\n', 'utf-8')
    const result = await writeAgentFile(writeParams({ relPath: CSV_PATH, content: '新一行\n' }))
    expect(result).toMatchObject({ filePath: CSV_PATH, novelId: NOVEL_ID, cwd })
    // 无历史提交：版本标识为空串；行级增删相对「文件当前内容」计算
    expect(result.fileChange).toMatchObject({ versionId: '', operation: 'replace', taskId: 'task-1' })
    expect(result.fileChange).toMatchObject({ addedLines: 1, removedLines: 2, lineChanges: 3 })
    expect(await readFile(join(cwd, CSV_PATH), 'utf-8')).toBe('新一行\n')
    expect((await getVersionRepository(cwd, NOVEL_ID).listVersions()).items).toEqual([])
  })

  it('baseline 缺省 + 文件不存在：按「当前内容为空基线」创建，摘要从零行算起', async () => {
    const result = await writeAgentFile(writeParams({ relPath: CSV_PATH, content: '甲,乙,丙\n丁,戊,己\n' }))
    expect(result.fileChange).toMatchObject({ versionId: '', addedLines: 2, removedLines: 0, lineChanges: 2 })
    expect(await readFile(join(cwd, CSV_PATH), 'utf-8')).toBe('甲,乙,丙\n丁,戊,己\n')
  })

  it('baseline=null + 文件不存在：条件原子写走 no-replace 创建语义', async () => {
    const result = await writeAgentFile(writeParams({ relPath: CSV_PATH, content: '全新表\n', baseline: null }))
    expect(result.fileChange).toMatchObject({ versionId: '', addedLines: 1, removedLines: 0 })
    expect(await readFile(join(cwd, CSV_PATH), 'utf-8')).toBe('全新表\n')
  })

  it('baseline 为内容 + 内容漂移：按漂移拒绝，磁盘保持外部写入的现状', async () => {
    await mkdir(join(cwd, '资料库'), { recursive: true })
    await writeFile(join(cwd, CSV_PATH), '用户现写的表\n', 'utf-8')
    await expect(writeAgentFile(writeParams({ relPath: CSV_PATH, content: 'AI 覆盖表\n', baseline: '任务开始时的表\n' })))
      .rejects.toThrow(C().uiMessages.writeConflictDetected)
    expect(await readFile(join(cwd, CSV_PATH), 'utf-8')).toBe('用户现写的表\n')
  })
})

describe('全局会话的小说归属重键', () => {
  it('写 <novelDir>/... 形态路径：cwd/filePath/novelId 三者一起重键进目标书，落点与历史都在该书', async () => {
    const result = await writeAgentFile({
      cwd: workspace,
      novelId: C().globalAssistant.sessionId,
      relPath: `${NOVEL_ID}/伏笔/全局写的伏笔.md`,
      content: '全局助手写入的伏笔\n',
      agentId: C().globalAssistant.agentId,
      taskId: 'task-global',
      baseline: null,
    })
    expect(result).toMatchObject({ cwd: novelDir, novelId: NOVEL_ID, filePath: '伏笔/全局写的伏笔.md' })
    expect(result.fileChange.versionId).toMatch(/^[0-9a-f]{40}$/)
    expect(await readFile(join(novelDir, '伏笔', '全局写的伏笔.md'), 'utf-8')).toBe('全局助手写入的伏笔\n')
    // 工作空间根下不再出现 <novelDir>/... 这一层
    await expect(readFile(join(workspace, NOVEL_ID, NOVEL_ID, '伏笔', '全局写的伏笔.md'), 'utf-8')).rejects.toThrow()
    // 历史落在目标书（按 novelDir + 目标书 id 查得到）
    const items = (await getVersionRepository(novelDir, NOVEL_ID).listVersions({ filePath: '伏笔/全局写的伏笔.md' })).items
    expect(items).toHaveLength(1)
  })

  it('全局会话重键进小说后同样执行章纲标题查重', async () => {
    const existing = `${C().dirNames.chapterOutline}/第一卷/0001-同名.md`
    await mkdir(join(novelDir, C().dirNames.chapterOutline, '第一卷'), { recursive: true })
    await writeFile(join(novelDir, existing), '既有章纲\n', 'utf-8')

    await expect(writeAgentFile({
      cwd: workspace,
      novelId: C().globalAssistant.sessionId,
      relPath: `${NOVEL_ID}/${C().dirNames.chapterOutline}/第二卷/0012-第十二章 同名.tl`,
      content: '重复章纲\n',
      agentId: C().globalAssistant.agentId,
      taskId: 'task-global-title',
      baseline: null,
    })).rejects.toThrow('章节标题「同名」已存在')
    await expect(readFile(join(novelDir, C().dirNames.chapterOutline, '第二卷', '0012-第十二章 同名.tl'), 'utf-8')).rejects.toThrow()
  })

  it('首段不是小说目录：未命中即保持全局会话自身归属，落点仍在会话 cwd 内', async () => {
    const result = await writeAgentFile({
      cwd: workspace,
      novelId: C().globalAssistant.sessionId,
      relPath: '临时/草稿.md',
      content: '临时草稿\n',
      agentId: C().globalAssistant.agentId,
      taskId: 'task-global-2',
      baseline: null,
    })
    expect(result).toMatchObject({ cwd: workspace, novelId: C().globalAssistant.sessionId, filePath: '临时/草稿.md' })
    expect(await readFile(join(workspace, '临时', '草稿.md'), 'utf-8')).toBe('临时草稿\n')
  })
})

describe('isWriteOkHistoryFailed 哨兵', () => {
  it('仅认「写入成功但版本历史更新失败」前缀：Error 命中，其余形态一律否', () => {
    const prefix = C().uiMessages.writeOkHistoryFailed
    expect(isWriteOkHistoryFailed(new Error(`${prefix}：对象写入失败`))).toBe(true)
    expect(isWriteOkHistoryFailed(new Error('普通的写入失败'))).toBe(false)
    // 非 Error 形态与缺前缀的字符串都不得被误判为「部分成功」
    expect(isWriteOkHistoryFailed(`${prefix}：字符串`)).toBe(false)
    expect(isWriteOkHistoryFailed(null)).toBe(false)
  })

  it('历史提交失败：抛携带落盘摘要的部分成功错误（摘要按磁盘实际内容与基线算差）', async () => {
    await mkdir(join(cwd, '伏笔'), { recursive: true })
    await writeFile(join(cwd, MD_PATH), '旧内容\n', 'utf-8')
    const repository = getVersionRepository(cwd, NOVEL_ID)
    // 版本仓库的真实语义是「先写盘、后提交历史」：桩内先落盘再抛哨兵
    const spy = vi.spyOn(repository, 'write').mockImplementationOnce(async input => {
      await writeFile(join(cwd, input.filePath), input.content, 'utf-8')
      throw new Error(`${C().uiMessages.writeOkHistoryFailed}：历史提交失败`)
    })
    const error = await writeAgentFile(writeParams({ content: '新内容\n', baseline: '旧内容\n' })).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(WriteOkHistoryFailedError)
    expect((error as Error).message).toContain(C().uiMessages.writeOkHistoryFailed)
    expect(isWriteOkHistoryFailed(error)).toBe(true)
    const partial = error as WriteOkHistoryFailedError
    expect(partial.fileChange).toMatchObject({
      versionId: '',
      filePath: MD_PATH,
      operation: 'replace',
      taskId: 'task-1',
      addedLines: 1,
      removedLines: 1,
      lineChanges: 2,
    })
    expect(partial.cwd).toBe(cwd)
    spy.mockRestore()
  })

  it('历史提交失败且回读落盘内容失败：摘要按请求内容估算，仍抛部分成功错误', async () => {
    await mkdir(join(cwd, '伏笔'), { recursive: true })
    await writeFile(join(cwd, MD_PATH), '旧内容\n', 'utf-8')
    const repository = getVersionRepository(cwd, NOVEL_ID)
    // 模拟「写盘成功但随后回读失败」：把目标替换成同名目录 → readFile 抛 EISDIR。
    // 回读只是为摘要取实际内容，失败不得把部分成功降级成普通异常（调用方仍需按落盘事实记账）。
    const spy = vi.spyOn(repository, 'write').mockImplementationOnce(async input => {
      await rm(join(cwd, input.filePath), { force: true })
      await mkdir(join(cwd, input.filePath), { recursive: true })
      throw new Error(`${C().uiMessages.writeOkHistoryFailed}：历史提交失败`)
    })
    const error = await writeAgentFile(writeParams({ content: '新内容\n', baseline: '旧内容\n' })).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(WriteOkHistoryFailedError)
    const partial = error as WriteOkHistoryFailedError
    // 回读失败 → 退回请求内容估算（1 行换 1 行）
    expect(partial.fileChange).toMatchObject({ addedLines: 1, removedLines: 1, lineChanges: 2 })
    expect(partial.cwd).toBe(cwd)
    spy.mockRestore()
  })
})
