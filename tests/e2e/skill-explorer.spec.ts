/**
 * 技能设置页「目录弹窗」e2e（离线；不依赖模型与网络）。
 *
 * 覆盖用户点名的形态：技能面板本体不再内嵌目录区，各技能行右侧「目录」按钮打开弹窗，
 * 弹窗内左侧是**该技能的实时目录树**（手放进技能目录的技能包即装即见，无需任何注册步骤），
 * 点选文件后右侧只读编辑器展示包内文本内容；非文本文件不提供预览。
 *
 * 隔离：独立临时工作空间 + 会话独立 userData；技能包由用例直接写入磁盘（模拟用户手放）。
 */
import { test, expect, type Page } from '@playwright/test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeElectronSession, e2eResultsRoot, launchElectronSession, type ElectronSession } from './helpers/electron-session'

test.describe.configure({ mode: 'serial' })
test.setTimeout(300_000)

let session: ElectronSession
let workspaceRoot = ''

/** 手放一个标准技能包（模拟用户在文件管理器里操作） */
async function seedSkillPackage(): Promise<void> {
  const dir = join(workspaceRoot, '.inkmind', 'skills', 'manual-skill')
  await mkdir(join(dir, 'references'), { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), '---\nname: manual-skill\ndescription: 手放技能\n---\n\n# 手放技能\n\n正文内容。', 'utf-8')
  await writeFile(join(dir, 'skill.json'), JSON.stringify({ id: 'manual-skill', name: '手放技能', description: '手放技能', version: '0.1.0' }), 'utf-8')
  await writeFile(join(dir, 'references', 'notes.md'), '# 参考资料\n\n这是包内参考。', 'utf-8')
  await writeFile(join(dir, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
}

test.beforeAll(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-skill-tree-'))
  await mkdir(join(workspaceRoot, '.inkmind', 'skills'), { recursive: true })
  await seedSkillPackage()
  session = await launchElectronSession('skill-explorer', { workspaceRoot })
})

test.afterAll(async () => {
  if (session) await closeElectronSession(session)
  if (workspaceRoot) await rm(workspaceRoot, { recursive: true, force: true }).catch(() => undefined)
})

async function openSkillsPanel(): Promise<Page> {
  const existing = session.app.windows().find(page => page.url().includes('/settings'))
  const settings = existing ?? await (async () => {
    const opened = session.app.waitForEvent('window', { timeout: 30_000 })
    await session.page.bringToFront()
    await session.page.locator('[data-testid="settings-btn"]').first().click()
    return await opened
  })()
  await expect(settings.locator('.settings-layout')).toBeVisible({ timeout: 30_000 })
  await settings.locator('[data-testid="settings-nav-skills"]').click()
  await expect(settings.locator('[data-testid="skill-row-manual-skill"]')).toBeVisible({ timeout: 20_000 })
  // 目录已收进弹窗：面板本体不再有内嵌目录区
  await expect(settings.locator('[data-testid="skill-explorer"]')).toHaveCount(0)
  return settings
}

/** 从技能行右侧「目录」按钮打开该技能的目录弹窗，返回弹窗内的目录树 */
async function openBrowser(page: Page, skillId: string) {
  await page.locator(`[data-testid="skill-browser-${skillId}"]`).click()
  await expect(page.locator('[data-testid="skill-explorer"]')).toBeVisible({ timeout: 20_000 })
  const tree = page.locator('[data-testid="skill-tree"]')
  await expect(tree).toBeVisible({ timeout: 15_000 })
  return tree
}

/** 关闭目录弹窗（Esc），等弹窗体从 DOM 卸载后再继续下一段操作 */
async function closeBrowser(page: Page): Promise<void> {
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-testid="skill-explorer"]')).toHaveCount(0, { timeout: 10_000 })
}

test('T1 手放的技能包即装即见：行内「目录」按钮弹窗展示该技能的树（含子目录，且只有它）', async () => {
  const settings = await openSkillsPanel()
  const tree = await openBrowser(settings, 'manual-skill')
  // 技能根节点与包内文件都出现在树上（目录枚举，无注册步骤）
  await expect(tree).toContainText('manual-skill')
  await expect(tree).toContainText('SKILL.md')
  await expect(tree).toContainText('references')
  // 弹窗只装当前技能：出厂技能（工作空间首建即送达）不出现在这个弹窗的树里
  await expect(tree.locator('.skill-tree-skill-name')).toHaveCount(1)
  await mkdir(e2eResultsRoot, { recursive: true })
  await settings.screenshot({ path: join(e2eResultsRoot, 'skill-explorer-tree.png') })
  await closeBrowser(settings)
})

test('T2 点选文本文件：右侧只读编辑器展示全文（且只读）', async () => {
  const settings = await openSkillsPanel()
  const tree = await openBrowser(settings, 'manual-skill')
  await tree.locator('[data-key="manual-skill/references"]').click()
  await tree.locator('[data-key="manual-skill/references/notes.md"]').click()
  const content = settings.locator('[data-testid="skill-file-content"] textarea')
  await expect(content).toHaveValue(/这是包内参考/, { timeout: 15_000 })
  await expect(content).toHaveAttribute('readonly', '')
  await closeBrowser(settings)
})

test('T3 非文本文件不提供预览（点选后编辑器保持空态）', async () => {
  const settings = await openSkillsPanel()
  const tree = await openBrowser(settings, 'manual-skill')
  const png = tree.locator('[data-key="manual-skill/logo.png"]')
  await expect(png).toBeVisible({ timeout: 15_000 })
  await png.click()
  // 编辑器不展示内容（只提示非文本）
  await expect(settings.locator('[data-testid="skill-file-content"]')).toHaveCount(0)
  await closeBrowser(settings)
})

test('T4 刷新按钮重读磁盘：新增文件后树上即见', async () => {
  const settings = await openSkillsPanel()
  await openBrowser(settings, 'manual-skill')
  const dir = join(workspaceRoot, '.inkmind', 'skills', 'manual-skill')
  await writeFile(join(dir, 'extra.md'), '# 后加的文件', 'utf-8')
  await settings.locator('[data-testid="skill-tree-refresh"]').click()
  await expect(settings.locator('[data-testid="skill-tree"]').locator('[data-key="manual-skill/extra.md"]')).toHaveCount(1, { timeout: 15_000 })
  expect(existsSync(join(dir, 'extra.md'))).toBe(true)
  await closeBrowser(settings)
})
