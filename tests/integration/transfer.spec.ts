/**
 * 集成测试：导出/导入传输（workspace-init 种子 → novel-ops → transfer → 记录注册 → 列表复现）
 * 真实文件系统与真实 transfer 实现；仅 Electron app.getPath 指向临时目录。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

// appState 仅承载被 mock 工厂捕获的可变路径（novel-lifecycle.spec 同款模式）
const appState = vi.hoisted(() => ({ path: '' }))
vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => appState.path), requestSingleInstanceLock: vi.fn(() => true), getVersion: vi.fn(() => '0.1.0') },
}))

import { initWorkspace, writeAppConfig, getAppConfigPath } from '../../src/main/fs/workspace-init.js'
import { createNovel, listNovels, upsertNovelRecord, updateNovelMeta, getNovelRecord } from '../../src/main/fs/novel-ops.js'
import { exportNovelArchive, importNovelArchive, exportSettingsArchive, importSettingsArchive, readArchive, sanitizeFileName } from '../../src/main/fs/transfer.js'
import { VersionRepository } from '../../src/main/agent/version-repository.js'
import { createWorkflow, listWorkflows } from '../../src/main/workflow/definition-store.js'
import { INKMIND_DIR } from '../../src/shared/protocol.js'
import { C } from '../../src/shared/app-config.js'
import { rmWithRetry } from '../helpers/cleanup'

let userData: string
let workspaceTmpRoot: string
let workspaceRoot: string

beforeEach(async () => {
  userData = await mkdtemp(join(tmpdir(), 'inkmind-transfer-int-user-'))
  workspaceTmpRoot = await mkdtemp(join(tmpdir(), 'inkmind-transfer-int-ws-'))
  workspaceRoot = join(workspaceTmpRoot, 'ws')
  appState.path = userData
  await mkdir(workspaceRoot, { recursive: true })
  await writeAppConfig({ workspaceRoot, novels: [], uiPreferences: {} })
  await initWorkspace()
})

afterEach(async () => {
  await rmWithRetry(userData)
  await rmWithRetry(workspaceTmpRoot)
})

describe('小说导出导入全链路', () => {
  it('创建小说写入正文后导出，删除再导入，列表与内容完整复现', async () => {
    const novel = await createNovel(workspaceRoot, { name: '导出书' }, getAppConfigPath())
    // 写入正文（模拟真实创作痕迹）
    await writeFile(join(novel.path, '正文', '第一章.txt'), '第一章内容', 'utf-8')

    const zipPath = join(workspaceTmpRoot, 'book.zip')
    const exported = await exportNovelArchive(novel.path, zipPath, { name: novel.name, createdAt: novel.createdAt }, '0.1.0')
    expect(exported.fileCount).toBeGreaterThan(1)

    // 模拟迁移场景：原目录整体消失（用户在新机器/新工作空间导入）
    await rmWithRetry(novel.path)

    const freshRoot = join(workspaceTmpRoot, 'ws2')
    await mkdir(freshRoot, { recursive: true })
    const imported = await importNovelArchive(zipPath, freshRoot)
    expect(imported.name).toBe('导出书')
    expect(imported.renamedFrom).toBeNull()

    // 注册记录后 listNovels 可见（与 IPC 导入 handler 的注册路径同一函数；书号解耦后 id 取导入回传值）
    await upsertNovelRecord({
      id: imported.id,
      name: imported.name,
      path: imported.novelDir,
      createdAt: imported.manifest.novel?.createdAt ?? new Date().toISOString(),
      lastOpenedAt: null,
      chapterCount: 0
    }, getAppConfigPath())
    const novels = await listNovels(freshRoot, getAppConfigPath())
    expect(novels.some(n => n.id === imported.id)).toBe(true)
    expect(await readFile(join(imported.novelDir, '正文', '第一章.txt'), 'utf-8')).toBe('第一章内容')
    // 版本状态文件随包迁移
    expect(existsSync(join(imported.novelDir, '.inkmind', 'status.json'))).toBe(true)
  }, 30_000)

  it('同工作空间重复导入同名放行（书号解耦：目录=新随机 ID，原小说内容不被触碰）', async () => {
    const novel = await createNovel(workspaceRoot, { name: '重名书' }, getAppConfigPath())
    await writeFile(join(novel.path, '正文', '原稿.txt'), '原始内容', 'utf-8')
    const zipPath = join(workspaceTmpRoot, 'dup.zip')
    await exportNovelArchive(novel.path, zipPath, { name: '重名书', createdAt: null }, '0.1.0')

    const imported = await importNovelArchive(zipPath, workspaceRoot)
    // 合法 manifest 名不再回退/派生：renamedFrom 恒 null，展示名原样保留
    expect(imported.renamedFrom).toBeNull()
    expect(imported.name).toBe('重名书')
    // 目录由新随机 ID 隔离，与原小说目录不同
    expect(imported.id).not.toBe(novel.id)
    expect(imported.novelDir).not.toBe(novel.path)
    // 原目录内容保持原样
    expect(await readFile(join(novel.path, '正文', '原稿.txt'), 'utf-8')).toBe('原始内容')
    expect(await readFile(join(imported.novelDir, '正文', '原稿.txt'), 'utf-8')).toBe('原始内容')
  }, 30_000)

  it('导出→导入往返后私有状态照常可用（导入换新书号不得让版本历史与工作流定义失配）', async () => {
    // 回归：导入的书号是新随机 ID（书号解耦），而版本历史提交元数据与工作流定义曾以「记录里的书号」
    // 裁决归属 → 导入后整条版本历史拒载（历史提交元数据无效），连带保存/AI 写入/正文落盘全部报错，
    // 工作流定义与运行历史整组被忽略。归属判据改为「状态文件所在目录」。
    const novel = await createNovel(workspaceRoot, { name: '历史书' }, getAppConfigPath())
    await writeFile(join(novel.path, '正文', '第一章.txt'), '第一章内容', 'utf-8')
    await mkdir(join(novel.path, '伏笔'), { recursive: true })
    await writeFile(join(novel.path, '伏笔', '伏笔台账.md'), '伏笔原文', 'utf-8')
    // 真实版本历史（git 提交）与工作流定义
    const repository = new VersionRepository(novel.path, novel.id)
    await repository.write({ filePath: '伏笔/伏笔台账.md', content: '伏笔原文', source: 'user' })
    await mkdir(join(workspaceRoot, INKMIND_DIR), { recursive: true })
    await createWorkflow(novel.path, { novelId: novel.id, name: '写章', projectKind: 'novel', agentDir: join(workspaceRoot, INKMIND_DIR) })

    const zipPath = join(workspaceTmpRoot, 'history.zip')
    await exportNovelArchive(novel.path, zipPath, { name: novel.name, createdAt: novel.createdAt }, '0.1.0')

    const freshRoot = join(workspaceTmpRoot, 'ws-history')
    await mkdir(freshRoot, { recursive: true })
    const imported = await importNovelArchive(zipPath, freshRoot)
    expect(imported.id).not.toBe(novel.id)

    // 版本历史照常装载（历史条目随包迁移，不因换书号拒载）
    const importedRepository = new VersionRepository(imported.novelDir, imported.id)
    const versions = await importedRepository.listVersions()
    expect(versions.items.map(item => item.filePath)).toEqual(['伏笔/伏笔台账.md'])
    // 保存车道可用：导入后的书继续写不报错（写入经同一条历史提交链）
    await importedRepository.write({ filePath: '伏笔/伏笔台账.md', content: '伏笔改写', source: 'user' })
    expect((await importedRepository.listVersions()).items).toHaveLength(2)
    expect(await readFile(join(imported.novelDir, '伏笔', '伏笔台账.md'), 'utf-8')).toBe('伏笔改写')

    // 工作流定义照常读出，书号归一为导入后的书号
    const workflows = await listWorkflows(imported.novelDir, imported.id)
    expect(workflows.map(item => item.name)).toEqual(['写章'])
    expect(workflows[0].novelId).toBe(imported.id)
  }, 30_000)

  it('导出包名=展示书名消毒；改名后同根导入：目录=新随机 ID、name/author 按 manifest 落记录、与改名书并存', async () => {
    // 展示名含 Windows 文件名非法字符：包名消毒后落盘，记录与 manifest 原样保留展示名（name 域与路径域分离）
    const novel = await createNovel(workspaceRoot, { name: '甲书:测试*?', author: '作者甲' }, getAppConfigPath())
    await writeFile(join(novel.path, '正文', '第一章.txt'), '第一章内容', 'utf-8')

    // 与 IPC 导出 handler 同口径：包文件名 = sanitizeFileName(展示书名, 回退 id) + archiveExtension
    const zipPath = join(workspaceTmpRoot, `${sanitizeFileName(novel.name, novel.id)}${C().transfer.archiveExtension}`)
    expect(basename(zipPath)).toBe(`甲书测试${C().transfer.archiveExtension}`)
    await exportNovelArchive(novel.path, zipPath, { name: novel.name, createdAt: novel.createdAt, ...(novel.author ? { author: novel.author } : {}) }, '0.1.0')

    // 导出后改名 B：manifest 已定格导出时刻的展示名 A 与作者名
    const renamed = await updateNovelMeta(workspaceRoot, novel.id, { name: '乙书' }, getAppConfigPath())
    expect(renamed.name).toBe('乙书')

    // 同根导入：目录 = 新随机 ID（与改名后的原书目录天然隔离）
    const imported = await importNovelArchive(zipPath, workspaceRoot)
    expect(imported.id).toMatch(/^nv-[0-9a-f]{16}$/)
    expect(imported.id).not.toBe(novel.id)
    expect(basename(imported.novelDir)).toBe(imported.id)
    // 记录 name = manifest 展示名（导出时刻的 A，不受其后改名影响），author 随包透传
    expect(imported.name).toBe('甲书:测试*?')
    expect(imported.renamedFrom).toBeNull()
    expect(imported.manifest.novel?.author).toBe('作者甲')

    // 与 IPC 导入 handler 同口径注册记录：manifest author 透传落记录
    const author = typeof imported.manifest.novel?.author === 'string' ? imported.manifest.novel.author.trim() : ''
    await upsertNovelRecord({
      id: imported.id,
      name: imported.name,
      path: imported.novelDir,
      createdAt: imported.manifest.novel?.createdAt ?? new Date().toISOString(),
      lastOpenedAt: null,
      chapterCount: 0,
      ...(author ? { author } : {})
    }, getAppConfigPath())

    // 与改名后的 B 并存互不覆盖：两条记录、两个目录独立，内容各自完整
    const original = await getNovelRecord(workspaceRoot, novel.id, getAppConfigPath())
    expect(original?.name).toBe('乙书')
    expect(original?.author).toBe('作者甲')
    const importedRecord = await getNovelRecord(workspaceRoot, imported.id, getAppConfigPath())
    expect(importedRecord?.name).toBe('甲书:测试*?')
    expect(importedRecord?.author).toBe('作者甲')
    expect(importedRecord?.path).toBe(imported.novelDir)
    expect(await readFile(join(novel.path, '正文', '第一章.txt'), 'utf-8')).toBe('第一章内容')
    expect(await readFile(join(imported.novelDir, '正文', '第一章.txt'), 'utf-8')).toBe('第一章内容')
  }, 30_000)
})

describe('设置导出导入全链路', () => {
  it('种子后的真实工作空间只迁移界面偏好四件套，导入到新工作空间复现且执行面配置与凭据不落盘', async () => {
    // 设置包白名单收敛为 transfer.settingsExportAllowedRelative（界面偏好四件套）：
    // 供应商端点、凭据、小说记录、代理配置（工具绑定/技能绑定/代理人设）、constants.json 与根 AGENTS.md 均不入包
    expect([...C().transfer.settingsExportAllowedRelative].sort()).toEqual([
      C().paths.modelBindingsFile,
      C().paths.selectionActionsFile,
      C().paths.agentSuggestionsFile,
      C().paths.fontSizesFile,
    ].sort())
    const uiPreferences = Object.fromEntries(
      C().transfer.settingsExportAllowedRelative.map(name => [name, JSON.stringify({ 来源: '设置导出', 文件: name })]))
    await Promise.all(Object.entries(uiPreferences).map(([name, content]) =>
      writeFile(join(workspaceRoot, '.inkmind', name), content, 'utf-8')))
    // 真实种子产生的执行面配置 + 用户态数据（供应商配置、本地凭据、小说记录）
    await writeFile(join(workspaceRoot, '.inkmind', 'models.json'), JSON.stringify({ providers: [{ id: 'p1', name: '测试供应商', baseUrl: 'http://127.0.0.1:9', api: 'openai-completions', models: [] }] }), 'utf-8')
    await mkdir(join(workspaceRoot, '.inkmind', 'local'), { recursive: true })
    await writeFile(join(workspaceRoot, '.inkmind', 'local', 'auth.json'), JSON.stringify({ p1: 'cipher' }), 'utf-8')
    await createNovel(workspaceRoot, { name: '记录书' }, getAppConfigPath())

    const zipPath = join(workspaceTmpRoot, 'settings.zip')
    const exported = await exportSettingsArchive(workspaceRoot, zipPath, { themeVariant: 'dark' }, '0.1.0')
    // 包内容条目 = 白名单四件套（fileCount 含根清单）
    const archive = await readArchive(zipPath, 'settings')
    const inkmindPrefix = `${C().transfer.workspacePrefix}${INKMIND_DIR}/`
    expect([...archive.entries.keys()].sort()).toEqual(
      Object.keys(uiPreferences).map(name => `${inkmindPrefix}${name}`).sort())
    expect(exported.fileCount).toBe(Object.keys(uiPreferences).length + 1)

    // 新工作空间（未初始化 .inkmind）导入
    const target = join(workspaceTmpRoot, 'ws2')
    await mkdir(target, { recursive: true })
    const result = await importSettingsArchive(zipPath, target)
    // constants.json 覆盖层恒不随包迁移：导入不写盘，调用方无需重载协议常量
    expect(result.wroteConstants).toBe(false)
    expect(existsSync(join(target, '.inkmind', 'constants.json'))).toBe(false)
    expect(result.uiPreferences?.themeVariant).toBe('dark')
    expect(result.fileCount).toBe(Object.keys(uiPreferences).length)
    // 界面偏好四件套逐字节复现
    for (const [name, content] of Object.entries(uiPreferences)) {
      expect(await readFile(join(target, '.inkmind', name), 'utf-8')).toBe(content)
    }
    // 供应商端点配置、凭据、小说记录与出厂种子文件（工具绑定/技能绑定/提示词）均不落盘
    expect(existsSync(join(target, '.inkmind', 'models.json'))).toBe(false)
    expect(existsSync(join(target, '.inkmind', 'local', 'auth.json'))).toBe(false)
    expect(existsSync(join(target, '.inkmind', 'novels.json'))).toBe(false)
    expect(existsSync(join(target, '.inkmind', C().paths.toolBindingsFile))).toBe(false)
    expect(existsSync(join(target, '.inkmind', C().paths.skillBindingsFile))).toBe(false)
    expect(existsSync(join(target, '.inkmind', C().paths.agentPresetsFile))).toBe(false)
    // 工作空间根 AGENTS.md 指令不随包迁移
    expect(existsSync(join(target, C().paths.workspaceInstructionsFile))).toBe(false)
  }, 30_000)

  it('导入为非破坏性合并：包外已有文件保持不变，重复导入结果幂等', async () => {
    await writeFile(join(workspaceRoot, '.inkmind', C().paths.modelBindingsFile), JSON.stringify({ defaultModelId: 'p1:m1' }), 'utf-8')
    const zipPath = join(workspaceTmpRoot, 'merge-settings.zip')
    await exportSettingsArchive(workspaceRoot, zipPath, { themeVariant: 'dark' }, '0.1.0')

    const target = join(workspaceTmpRoot, 'ws-merge')
    await mkdir(join(target, '.inkmind'), { recursive: true })
    // 目标侧包外文件与包内同名文件各一份：包外保持不变，包内被覆盖
    await writeFile(join(target, '.inkmind', 'untouched.json'), '{"keep":true}', 'utf-8')
    await writeFile(join(target, '.inkmind', C().paths.modelBindingsFile), '{"defaultModelId":"旧绑定"}', 'utf-8')
    const first = await importSettingsArchive(zipPath, target)
    expect(first.fileCount).toBe(1)
    expect(await readFile(join(target, '.inkmind', C().paths.modelBindingsFile), 'utf-8')).toBe('{"defaultModelId":"p1:m1"}')
    expect(await readFile(join(target, '.inkmind', 'untouched.json'), 'utf-8')).toBe('{"keep":true}')
    const second = await importSettingsArchive(zipPath, target)
    expect(second).toEqual(first)
  }, 30_000)
})
