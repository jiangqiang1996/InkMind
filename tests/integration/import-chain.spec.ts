/**
 * 集成测试：外部小说导入全链（零模型车道）。
 * 真源 src/main/agent/{import-staging,import-collect,import-candidates,import-place}.ts，
 * 规则全文见仓库根 AGENTS.md §3「外部小说导入」段。
 *
 * 覆盖「弹窗 → 一句等价指令 → 三工具链」里除模型裁决以外的全部真实环节：
 * 建匿名书 → 全量逐字节镜像（保留来源目录结构 + 同内容副本标注）→ 章节候选表 → 搬运计划 →
 * 程序逐字搬运（正文装配 + 回读校验）→ 设计稿搬运 → 书名回写 → 导入态收口 → 列表投影可进入。
 * 模型裁决本身由 e2e 的 mock 引擎用例（global-assistant-panel.spec.ts）与真实模型车道覆盖。
 */
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'

const appState = vi.hoisted(() => ({ path: '' }))
vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => appState.path),
    requestSingleInstanceLock: vi.fn(() => true),
  },
}))

import { C } from '../../src/shared/app-config.js'
import { readManifest } from '../../src/main/agent/import-collect.js'
import { buildCandidateTable, candidatesOfText } from '../../src/main/agent/import-candidates.js'
import { placeImportPlan, readImportPlan, importSourceDirAbs } from '../../src/main/agent/import-place.js'
import { finishImport, stageImport } from '../../src/main/agent/import-staging.js'
import { getAppConfigPath, getWorkspaceRoot, initWorkspace } from '../../src/main/fs/workspace-init.js'
import { listNovels } from '../../src/main/fs/novel-ops.js'
import { rmWithRetry } from '../helpers/cleanup'

let userDataDir: string
let workspaceRoot: string
let externalDir: string
let novelId = ''
let novelPath = ''
let textPath = ''
let designPath = ''

const CHAPTER_ONE = ['# 第1章 起风', '', '陆昭推开药铺的门。', '白玉佩不是信物，是钥匙。'].join('\n')
const CHAPTER_TWO = ['## 第2章 落雨', '', '雨下了三天。'].join('\n')

beforeAll(async () => {
  userDataDir = await mkdtemp(join(tmpdir(), 'inkmind-import-chain-app-'))
  workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-import-chain-ws-'))
  appState.path = userDataDir
  await writeFile(
    join(userDataDir, 'config.json'),
    JSON.stringify({ workspaceRoot, novels: [], uiPreferences: {} }),
    'utf-8',
  )
  await initWorkspace()

  // 外部原稿：任意目录结构（含子目录）+ 同内容 md/txt 双态 + 一份设计稿
  externalDir = await mkdtemp(join(tmpdir(), 'inkmind-import-chain-src-'))
  await mkdir(join(externalDir, '稿', '第一卷'), { recursive: true })
  const body = `${CHAPTER_ONE}\n${CHAPTER_TWO}\n`
  await writeFile(join(externalDir, '稿', '第一卷', '正文.md'), body, 'utf-8')
  await writeFile(join(externalDir, '稿', '第一卷', '正文.txt'), body, 'utf-8')
  await writeFile(join(externalDir, '稿', '设定.md'), '# 设定\n拾荒船是旧时代的残骸。\n', 'utf-8')
  await writeFile(join(externalDir, '稿', '封面.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]), 'utf-8')
}, 120_000)

afterAll(async () => {
  await rmWithRetry(userDataDir)
  await rmWithRetry(workspaceRoot)
  await rmWithRetry(externalDir)
})

describe('导入全链（零模型）：置备 → 候选 → 搬运 → 收口', () => {
  it('置备：建匿名书，外部源逐字节镜像并保留来源目录结构，同内容副本被标注', async () => {
    const staged = await stageImport([join(externalDir, '稿')], { ownerTaskId: 'task-import-chain' })
    novelId = staged.novelId
    novelPath = join(workspaceRoot, novelId)

    expect(staged.novelDir).toBe(novelId)
    expect(staged.duplicateCount).toBe(1)
    expect(staged.archiveOnlyCount).toBe(1)
    const manifest = await readManifest(novelPath)
    expect(manifest).not.toBeNull()
    const root = '稿'
    // 原件保留来源目录结构：子目录整体镜像进来
    expect(existsSync(join(novelPath, '资料库', '导入原稿', '原件', root, '第一卷', '正文.md'))).toBe(true)
    expect(existsSync(join(novelPath, '资料库', '导入原稿', '原件', root, '第一卷', '正文.txt'))).toBe(true)
    // 原件与源逐字节相同（保真：搬运面之外原件永不被改写）
    const original = await readFile(join(novelPath, '资料库', '导入原稿', '原件', root, '第一卷', '正文.md'))
    expect(original.equals(await readFile(join(externalDir, '稿', '第一卷', '正文.md')))).toBe(true)
    // 二进制（png）只留原件，不进文本投影
    const pngEntry = manifest!.entries.find(entry => entry.sourcePath.endsWith('封面.png'))
    expect(pngEntry?.textPath).toBeNull()
    // 同内容副本：md 与 txt 内容一致，后者标注为副本且不进可读文本面
    const duplicate = manifest!.entries.find(entry => entry.duplicateOf !== null)
    expect(duplicate?.sourcePath.endsWith('.txt')).toBe(true)
    expect(duplicate?.duplicateOf?.endsWith('.md')).toBe(true)
    textPath = manifest!.entries.find(entry => entry.duplicateOf === null && entry.sourcePath.endsWith('正文.md'))!.textPath!
    designPath = manifest!.entries.find(entry => entry.sourcePath.endsWith('设定.md'))!.textPath!
  })

  it('候选表：标题行候选带稳定 id，副本与二进制源都不在候选面', async () => {
    const candidates = buildCandidateTable(
      (await readManifest(novelPath))!.entries
        .filter(entry => entry.textPath !== null && entry.duplicateOf === null)
        .map(entry => ({
          relPath: entry.textPath!,
          sourcePath: entry.sourcePath,
          sourceRoot: entry.sourceRoot,
          text: '',
          encoding: entry.encoding ?? 'utf-8',
          lineCount: entry.lineCount,
        })),
    )
    expect(candidates.files.map(file => file.text)).toEqual(
      expect.arrayContaining([textPath, designPath]),
    )
    // 副本（同内容 txt 投影）与二进制留档都不在候选面
    const duplicateText = (await readManifest(novelPath))!.entries.find(entry => entry.duplicateOf !== null)!.textPath!
    expect(candidates.files.some(file => file.text === duplicateText)).toBe(false)
    expect(candidates.files.every(file => file.text.endsWith('.txt'))).toBe(true)

    // 候选行号与真实文本一致（搬运计划直接引用这些 id）
    const bodyText = await readFile(join(importSourceDirAbs(novelPath), '文本', ...textPath.split('/')), 'utf-8')
    const scanned = candidatesOfText(bodyText)
    expect(scanned.strongTitleHit).toBe(true)
    expect(scanned.candidates.map(item => item.text)).toEqual(['起风', '落雨'])
    expect(scanned.candidates[0]!.line).toBe(1)
  })

  it('搬运：计划里的行区间逐字落进正文（按本软件格式装配），设计稿逐字落进规划目录', async () => {
    const planPath = join(importSourceDirAbs(novelPath), C().novelImport.planFile)
    await writeFile(planPath, JSON.stringify({
      version: 1,
      title: '退役后我还在打排位',
      chapters: [
        { index: 1, title: '起风', source: textPath, startLine: 1, endLine: 4 },
        { index: 2, title: '落雨', volume: '第一卷', source: textPath, startLine: 5, endLine: 7 },
      ],
      design: [{ target: '设计/世界观/舞台/舞台.md', source: designPath, startLine: 1, endLine: 2 }],
    }, null, 2), 'utf-8')

    const plan = await readImportPlan(novelPath)
    expect(plan?.chapters).toHaveLength(2)
    const outcome = await placeImportPlan({
      novelPath,
      novelId,
      plan: plan!,
      agentId: C().globalAssistant.agentId,
      taskId: 'import-chain-task',
    })

    expect(outcome.failed).toEqual([])
    expect(outcome.rejections).toEqual([])
    expect(outcome.holes).toEqual([])
    expect(outcome.titleApplied).toBe('退役后我还在打排位')

    // 正文第 1 行由宿主装配（第N章 标题），段落带全角缩进；卷名进子目录
    const chapterOne = await readFile(join(novelPath, '正文', '0001-起风.txt'), 'utf-8')
    expect(chapterOne.split('\n')[0]).toBe('第1章 起风')
    expect(chapterOne).toContain('陆昭推开药铺的门。')
    expect(chapterOne).toContain('白玉佩不是信物，是钥匙。')
    expect(chapterOne).not.toContain('雨下了三天')
    const chapterTwo = await readFile(join(novelPath, '正文', '第一卷', '0002-落雨.txt'), 'utf-8')
    expect(chapterTwo.split('\n')[0]).toBe('第2章 落雨')
    // 设计稿逐字搬运（原文一 word 不改）
    expect(await readFile(join(novelPath, '设计', '世界观', '舞台', '舞台.md'), 'utf-8')).toContain('拾荒船是旧时代的残骸。')
    // 搬运校验台账落盘（逐章 sha256 与来源行区间）
    const checksum = JSON.parse(await readFile(join(importSourceDirAbs(novelPath), C().novelImport.checksumFile), 'utf-8')) as {
      chapters: Array<{ index: number; sha256: string }>
    }
    expect(checksum.chapters.map(item => item.index)).toEqual([1, 2])
    expect(checksum.chapters.every(item => item.sha256.length === 64)).toBe(true)
    // 正文目录只放正文文件（导入不为缺省层补占位）
    expect((await readdir(join(novelPath, '正文'))).sort()).toEqual(['0001-起风.txt', '第一卷'])
  })

  it('收口：done 清除导入态，列表可正常进入；书名已回写', async () => {
    // 收口前：记录处于导入态且列表如实透传（渲染层据此置灰）
    const before = (await listNovels(workspaceRoot, getAppConfigPath())).find(novel => novel.id === novelId)
    expect(before?.importState).toBe('importing')
    expect(before?.name).toBe('退役后我还在打排位')

    await finishImport(novelId, 'done')

    const after = (await listNovels(workspaceRoot, getAppConfigPath())).find(novel => novel.id === novelId)
    expect(after).toBeDefined()
    expect(after?.importState).toBeUndefined()
    expect(after?.chapterCount).toBe(2)
  })

  it('unfinished 收口：标记未完成（书仍可进入查看已落盘内容）', async () => {
    const staged = await stageImport([join(externalDir, '稿', '设定.md')], { ownerTaskId: 'task-import-unfinished' })
    try {
      await finishImport(staged.novelId, 'unfinished', '模型中断')
      const record = (await listNovels(workspaceRoot, getAppConfigPath())).find(novel => novel.id === staged.novelId)
      expect(record?.importState).toBe('unfinished')
    } finally {
      await rm(join(workspaceRoot, staged.novelId), { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it('单源缺失按零可读文本宽容处理：不留悬空记录，目录与记录一一对应', async () => {
    const before = (await listNovels(workspaceRoot, getAppConfigPath())).length
    const staged = await stageImport([join(externalDir, '不存在的目录')], { ownerTaskId: 'task-import-missing' })
    expect(staged.usableTextCount).toBe(0)
    // 宽容建书：书与目录都在（零文本的判据交给模型与台账，不销毁用户已交付的东西）
    const after = await listNovels(workspaceRoot, getAppConfigPath())
    expect(after.length).toBe(before + 1)
    for (const novel of after) expect(existsSync(novel.path)).toBe(true)
    await finishImport(staged.novelId, 'unfinished')
  })

  it('工作空间未就绪时不落任何建书副作用', async () => {
    const cached = appState.path
    appState.path = join(userDataDir, '空目录-未初始化')
    await mkdir(appState.path, { recursive: true })
    try {
      expect(await getWorkspaceRoot()).toBeNull()
      await expect(stageImport([join(externalDir, '稿', '设定.md')], { ownerTaskId: 'task-import-no-ws' })).rejects.toThrow(C().uiMessages.workspaceNotReady)
    } finally {
      appState.path = cached
      await rm(join(userDataDir, '空目录-未初始化'), { recursive: true, force: true }).catch(() => undefined)
    }
  })
})
