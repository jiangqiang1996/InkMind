/**
 * Workspace initialization and first-boot regression coverage.
 *
 * R7/PAGE-001: a first boot has no workspace. The user must choose one;
 * InkMind must not create or select ~/InkMind automatically.
 */

import { test, expect } from '@playwright/test'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'

/** 测试读取的应用配置字段（完整结构见 src/main/fs/workspace-init.ts 的 InkMindConfig） */
interface AppConfigFile {
  workspaceRoot: string | null
  uiPreferences?: unknown
}

async function readConfig(configFile: string): Promise<AppConfigFile> {
  return JSON.parse(await readFile(configFile, 'utf-8')) as AppConfigFile
}

async function createNovel(page: ElectronSession['page'], name: string) {
  return await page.evaluate(async ({ name }) => {
    // window.inkmind 由 preload 注入；全局类型声明来自 src/inkmind-api.d.ts（declare global）
    return await window.inkmind.workspace.createNovel({ name })
  }, { name })
}

test.describe('R7/PAGE-001: 首次启动必须选择工作空间', () => {
  let session: ElectronSession

  test.beforeAll(async () => {
    session = await launchElectronSession('workspace-init-first-boot', { workspaceRoot: null })
  })

  test.afterAll(async () => {
    await closeElectronSession(session)
  })

  test('FIX-001: 首次启动强制落在欢迎导航页并保留未配置状态', async () => {
    // 首次使用门禁（router beforeEach）：未配置工作空间时所有路由重定向 #/welcome，
    // 列表页/设置入口/全局助手均不可达
    await expect(session.page.locator('.welcome-view')).toBeVisible()
    await expect(session.page).toHaveURL(/#\/welcome$/)
    await expect(session.page.locator('.novel-list-view')).toHaveCount(0)
    const config = await readConfig(session.configFile)
    expect(config.workspaceRoot).toBeNull()
    await expect.poll(async () => (await session.page.evaluate(async () => {
      return await window.inkmind.workspace.getPath()
    })).path).toBeNull()
  })

  test('FIX-002: 首次启动不自动创建默认 ~/InkMind 工作空间', async () => {
    expect((await readConfig(session.configFile)).workspaceRoot).toBeNull()
    expect(existsSync(join(session.workspaceRoot, '.inkmind'))).toBe(false)
  })

  test('FIX-003: 欢迎导航显示目录选择入口', async () => {
    await expect(session.page.locator('.welcome-view')).toContainText('欢迎使用')
    await expect(session.page.getByRole('button', { name: '选择工作空间目录' })).toBeVisible()
  })

  test('FIX-004: 未选择目录时任何路由导航都被门禁拦回欢迎页', async () => {
    // 前置状态自包含：确认仍处于欢迎导航页（FIX-003 之后的预期状态）
    await expect(session.page.locator('.welcome-view')).toBeVisible()
    // 强制 hash 导航到列表页：门禁守卫重新拦截并重定向回 #/welcome
    await session.page.evaluate(() => { window.location.hash = '#/' })
    await expect.poll(async () => session.page.evaluate(() => window.location.hash)).toBe('#/welcome')
    await expect(session.page.locator('.novel-list-view')).toHaveCount(0)
    await expect(session.page.locator('.app-header')).toHaveCount(0)
    expect((await readConfig(session.configFile)).workspaceRoot).toBeNull()
  })

  test('FIX-010: 选择目录完成首次导航后进入小说列表', async () => {
    // mock 系统目录选择器返回会话临时工作区（口径同 smoke.spec：保存原始实现，finally 恢复防桩泄漏）；
    // 首次设置走 settings.workspaceMigrate（旧根 null → 初始设置 + 种子工作空间结构）
    const target = session.workspaceRoot
    await session.app.evaluate(({ dialog }, picked) => {
      ;(dialog as unknown as Record<string, unknown>).__originalShowOpenDialog = dialog.showOpenDialog
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [picked] })
    }, target)
    try {
      await session.page.getByRole('button', { name: '选择工作空间目录' }).click()
      // 门禁放行：进入小说列表页（空列表态）
      await expect(session.page.locator('.novel-list-view')).toBeVisible({ timeout: 30_000 })
      await expect(session.page.locator('.novel-empty-state')).toBeVisible({ timeout: 10_000 })
    } finally {
      await session.app.evaluate(({ dialog }) => {
        const d = dialog as unknown as Record<string, unknown>
        const original = d.__originalShowOpenDialog
        if (original) {
          dialog.showOpenDialog = original as typeof dialog.showOpenDialog
          delete d.__originalShowOpenDialog
        }
      })
    }
    // 落盘与种子：workspaceRoot 持久化，工作空间出厂结构就位
    expect((await readConfig(session.configFile)).workspaceRoot).toBe(target)
    expect(existsSync(join(target, '.inkmind'))).toBe(true)
    // 门禁缓存已就绪：再次导航 #/welcome 会被弹回列表页
    await session.page.evaluate(() => { window.location.hash = '#/welcome' })
    await expect.poll(async () => session.page.evaluate(() => window.location.hash)).toBe('#/')
  })
})

test.describe('已配置工作空间回归', () => {
  let session: ElectronSession

  test.beforeAll(async () => {
    session = await launchElectronSession('workspace-init-configured')
  })

  test.afterAll(async () => {
    await closeElectronSession(session)
  })

  test('REG-001: 已有 workspaceRoot 时保持不变', async () => {
    const config = await readConfig(session.configFile)
    expect(config.workspaceRoot).toBe(session.workspaceRoot)
    // 显式收窄 string | null：上一行断言已保证等于 session.workspaceRoot（string），集中一处使用
    const root = config.workspaceRoot as string
    expect(existsSync(root)).toBe(true)
  })

  test('REG-002: 已有 workspace 的 .inkmind 出厂种子结构完整', async () => {
    const configRoot = (await readConfig(session.configFile)).workspaceRoot
    // 显式收窄 string | null：已配置会话中 workspaceRoot 必为 string（REG-001 已断言）
    const root = configRoot as string
    // 权威来源：src/main/fs/workspace-init.ts（ensureWorkspaceStructure）+ src/main/fs/workspace-seed.ts。
    // 新架构：选择工作空间时出厂初始数据一次性种子进工作空间（工作空间副本即运行时真源），
    // .seed-marker.json 保证只种子一次、用户删除的内容重启不复活；AGENTS.md 种子到工作空间根。
    for (const sub of ['agents', 'skills', 'local']) {
      expect(existsSync(join(root, '.inkmind', sub))).toBe(true)
    }
    for (const file of [
      'agent-presets.yml',
      'pipeline-templates.json',
      'models.json',
      '.seed-marker.json',
      join('agents', 'tool-bindings.json'),
      join('agents', 'skill-bindings.json'),
      join('agents', 'directory-mapping.json'),
    ]) {
      expect(existsSync(join(root, '.inkmind', file)), `种子文件缺失: .inkmind/${file}`).toBe(true)
    }
    expect(existsSync(join(root, 'AGENTS.md'))).toBe(true)
    // 出厂技能种子进 .inkmind/skills/（普通 workspace 技能，可卸载/覆盖安装）
    expect(existsSync(join(root, '.inkmind', 'skills', 'write-body', 'SKILL.md'))).toBe(true)
  })

  test('FIX-005: 创建小说后目录结构完整', async () => {
    const created = await createNovel(session.page, '修复验证小说')
    // 书号解耦：目录名=随机 ID，初始目录结构断言以创建结果回传路径为准
    const novelDir = created.novel.path
    expect(existsSync(novelDir)).toBe(true)
    // 权威来源：src/main/fs/novel-ops.ts createNovel（getTemplateDirectoryPaths 初始目录）+ defaults/constants.json（dirNames.mainText 等）
    for (const dir of ['设计', '总纲', '卷纲', '章纲', '正文', '资料库']) {
      expect(existsSync(join(novelDir, dir))).toBe(true)
    }
    expect(existsSync(join(novelDir, 'AGENTS.md'))).toBe(true)
    // 新契约：不再写 meta.json（篇幅类型已整体退役）；初始目录仅空目录、无种子文件
    expect(existsSync(join(novelDir, '.inkmind', 'meta.json'))).toBe(false)
    expect(existsSync(join(novelDir, '.inkmind', 'status.json'))).toBe(true)
    expect(existsSync(join(novelDir, '总纲', '00-总纲.md'))).toBe(false)
  })

  test('FIX-006: 连续创建多本小说不报错', async () => {
    for (const name of ['连续创建1', '连续创建2', '连续创建3']) await createNovel(session.page, name)
    const result = await session.page.evaluate(async () => await window.inkmind.workspace.listNovels())
    // 只断言本用例自己创建的 3 本小说；'修复验证小说' 的存在性由 FIX-005 保证
    expect(result.novels.map(novel => novel.name)).toEqual(expect.arrayContaining([
      '连续创建1', '连续创建2', '连续创建3'
    ]))
  })

  test('FIX-007: getWorkspaceRoot IPC 返回有效路径', async () => {
    const result = await session.page.evaluate(async () => await window.inkmind.workspace.getPath())
    expect(result.path).toBe(session.workspaceRoot)
  })

  test('FIX-008: 工作空间根目录可读取小说列表', async () => {
    const result = await session.page.evaluate(async () => await window.inkmind.workspace.listNovels())
    // 下界来源：FIX-006 创建的 3 本小说（不依赖 FIX-005 的 '修复验证小说'）
    expect(result.novels.length).toBeGreaterThanOrEqual(3)
    expect(result.novels.map(novel => novel.name)).toEqual(expect.arrayContaining([
      '连续创建1', '连续创建2', '连续创建3'
    ]))
  })

  test('FIX-009: 删除小说不报错', async () => {
    // 自包含：本用例自行创建待删除小说，不依赖 FIX-006 的创建结果
    await createNovel(session.page, '待删除小说')
    const before = await session.page.evaluate(async () => await window.inkmind.workspace.listNovels())
    const target = before.novels.find(novel => novel.name === '待删除小说')
    expect(target).toBeDefined()
    const result = await session.page.evaluate(async (id) => {
      return await window.inkmind.workspace.deleteNovels({ novelIds: [id], deleteFiles: true })
    }, target!.id)
    expect(result.deleted).toEqual([target!.id])
    expect(result.failed).toEqual([])
    expect(existsSync(target!.path)).toBe(false)
  })

  test('REG-003: 创建小说后 config.json 保持有效', async () => {
    const config = await readConfig(session.configFile)
    expect(config.workspaceRoot).toBe(session.workspaceRoot)
    expect(config.uiPreferences).toBeDefined()
  })
})
