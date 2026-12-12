/**
 * 编辑区字号（Ctrl+滚轮）e2e：
 * 1. HUD 只显示数字，无「正文/时间轴」等区域小字（标签是冗余噪音，已移除）；
 * 2. 中栏字号作用于全部内容面：md 源码面与预览面都随缩放变化（修复前只有正文 txt 响应）；
 * 3. 三区域各自命中：左栏（目录树）/ 中栏 / 底栏分别缩放，Ctrl+0 复位回到默认基准。
 */
import { test, expect, type Page } from '@playwright/test'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, seedOutlineFile, seedBodyChapter, NOVEL_SETUP_TIMEOUT_MS } from './helpers/workspace'

test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

const NOVEL_NAME = '字号缩放样书'

let session: ElectronSession
let workspace: Page

/** 打开文件树文档：目录树默认折叠，先按需展开所属目录再点文件（render-performance 同口径） */
async function openTreeFile(page: Page, dirName: string, fileName: string): Promise<void> {
  const sidebar = page.locator('.workspace-sidebar')
  const fileNode = sidebar.locator('.file-tree-name', { hasText: fileName }).first()
  if (await fileNode.isVisible().catch(() => false)) {
    await fileNode.click()
    return
  }
  await sidebar.locator('.file-tree-node.is-directory', { hasText: dirName }).first().click({ timeout: 20_000 })
  await expect(fileNode).toBeVisible({ timeout: 10_000 })
  await fileNode.click()
}

/** 在页面坐标上执行 Ctrl+滚轮（缩放步进由 deltaY 符号决定；按住 Control 期间派发 wheel） */
async function ctrlWheel(page: Page, x: number, y: number, deltaY: number, times = 1): Promise<void> {
  await page.mouse.move(x, y)
  await page.keyboard.down('Control')
  for (let i = 0; i < times; i++) await page.mouse.wheel(0, deltaY)
  await page.keyboard.up('Control')
}

/** 元素计算字号（px） */
async function fontSizeOf(page: Page, selector: string): Promise<number> {
  return page.locator(selector).first().evaluate(el => parseFloat(getComputedStyle(el).fontSize))
}

test.beforeAll(async () => {
  session = await launchElectronSession('font-zoom')
  await createNovelViaUI(session.page, NOVEL_NAME)
  await seedOutlineFile(session, NOVEL_NAME)
  await seedBodyChapter(session, NOVEL_NAME, '0001-开端.txt')
  const opening = session.app.waitForEvent('window')
  await session.page.locator('.novel-card').filter({ hasText: NOVEL_NAME }).getByRole('button', { name: '打开' }).click()
  workspace = await opening
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 20_000 })
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test('HUD 只显示数字：无「正文/时间轴」等区域小字', async () => {
  await openTreeFile(workspace, '总纲', '00-总纲.md')
  const box = (await workspace.locator('.canvas-panes').boundingBox())!
  await ctrlWheel(workspace, box.x + box.width / 2, box.y + box.height / 2, -120)
  const hud = workspace.locator('.font-size-hud')
  await expect(hud).toBeVisible()
  const text = ((await hud.textContent()) ?? '').trim()
  expect(text, 'HUD 只应展示字号数字').toMatch(/^\d+$/)
  await expect(workspace.locator('.font-hud-label')).toHaveCount(0)
  // 复位，避免影响后续用例
  await workspace.keyboard.press('Control+0')
})

test('编辑区全内容随缩放：md 源码面与预览面都变化（修复前只有正文响应）', async () => {
  await openTreeFile(workspace, '总纲', '00-总纲.md')
  // 源码面（编辑模式）：默认 14px（--ink-fs-lg），随缩放等比放大
  await workspace.locator('.editor-toolbar button').filter({ hasText: /^编辑$/ }).click()
  const sourceBefore = await fontSizeOf(workspace, '.surface-markdown .cm-content')
  const box = (await workspace.locator('.canvas-panes').boundingBox())!
  await ctrlWheel(workspace, box.x + box.width / 2, box.y + 120, -120, 2)
  await expect.poll(() => fontSizeOf(workspace, '.surface-markdown .cm-content')).toBeGreaterThan(sourceBefore)

  // 预览面：同源缩放比例
  await workspace.locator('.editor-toolbar button').filter({ hasText: /^预览$/ }).click()
  const previewBefore = await fontSizeOf(workspace, '.markdown-preview')
  await ctrlWheel(workspace, box.x + box.width / 2, box.y + 120, -120, 2)
  await expect.poll(() => fontSizeOf(workspace, '.markdown-preview')).toBeGreaterThan(previewBefore)

  // Ctrl+0 复位：两个面都回到默认基准（14px = --ink-fs-lg）
  await workspace.keyboard.press('Control+0')
  await expect.poll(() => fontSizeOf(workspace, '.markdown-preview')).toBe(14)
  await expect.poll(() => fontSizeOf(workspace, '.surface-markdown .cm-content')).toBe(14)
})

test('正文 txt 面照常响应缩放（回归钉）', async () => {
  await openTreeFile(workspace, '正文', '0001-开端.txt')
  const before = await fontSizeOf(workspace, '.surface-txt .cm-content')
  const box = (await workspace.locator('.canvas-panes').boundingBox())!
  await ctrlWheel(workspace, box.x + box.width / 2, box.y + 120, -120, 2)
  await expect.poll(() => fontSizeOf(workspace, '.surface-txt .cm-content')).toBeGreaterThan(before)
  await workspace.keyboard.press('Control+0')
  await expect.poll(() => fontSizeOf(workspace, '.surface-txt .cm-content')).toBe(before)
})

test('三区域各自命中：左栏（目录树）与底栏分别只缩放自己', async () => {
  // 左栏：目录树节点字号（--ink-fs-base 阶梯随左栏缩放）
  const sidebarBox = (await workspace.locator('.workspace-sidebar').boundingBox())!
  const treeBefore = await fontSizeOf(workspace, '.workspace-sidebar .file-tree-node')
  const centerBefore = await fontSizeOf(workspace, '.surface-txt .cm-content')
  await ctrlWheel(workspace, sidebarBox.x + sidebarBox.width / 2, sidebarBox.y + 200, -120)
  await expect.poll(() => fontSizeOf(workspace, '.workspace-sidebar .file-tree-node')).toBeGreaterThan(treeBefore)
  // 编辑区不受左栏缩放影响（三个区域互不串扰）
  expect(await fontSizeOf(workspace, '.surface-txt .cm-content')).toBe(centerBefore)

  // 底栏：版本历史摘要行字号（--ink-fs-xs 阶梯随底栏缩放）
  const timelineBox = (await workspace.locator('.workspace-timeline').boundingBox())!
  const summaryBefore = await fontSizeOf(workspace, '.timeline-summary')
  await ctrlWheel(workspace, timelineBox.x + timelineBox.width / 2, timelineBox.y + timelineBox.height / 2, -120)
  await expect.poll(() => fontSizeOf(workspace, '.timeline-summary')).toBeGreaterThan(summaryBefore)
  // 键盘轨道（Ctrl+= / Ctrl+- / Ctrl+0）恒作用于编辑区，不覆盖左栏/底栏；
  // 左栏与底栏的调整随工作空间持久化，本用例是该 spec 的末位用例，不会串扰后续断言
})
