/**
 * 编辑器会话态 E2E 回归（切换标签不丢撤销历史与滚动位置）：
 * 此前编辑器以 :key=tabId 整实例重建 CodeMirror，切走再切回时 EditorState 销毁——
 * 撤销历史清零（Ctrl+Z 无从回退此前的编辑）、滚动位置回顶端。修复后 EditorView
 * 直挂 + 会话态按标签归档（utils/editor-view-session.ts），setState 原样带回。
 *
 * 契约：
 * 1. 打开 A、输入内容，切到 B 再切回 A，Ctrl+Z 能撤销切换前的编辑（修复前撤销栈为空、内容不变）；
 * 2. 滚动 A 到文档底部，切走再切回，滚动位置仍在底部（修复后回设，修复前回顶端）。
 */
import { test, expect, type Page } from '@playwright/test'
import {
  closeElectronSession,
  launchElectronSession,
  type ElectronSession,
} from './helpers/electron-session'
import { createNovelViaUI, novelDir, seedBodyChapter } from './helpers/workspace'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

test.describe.configure({ mode: 'serial' })
test.setTimeout(120_000)

const NOVEL_NAME = '编辑器会话态验证'
const FILE_A = '会话甲.txt'
const FILE_B = '会话乙.txt'
const BASE_A = '甲章基准段落，用于撤销历史回归。'
const APPENDED = '切换前追加的撤销目标。'
/** 足以产生滚动条的长文档（约 220 行） */
const LONG_BODY = Array.from({ length: 220 }, (_, i) => `第${i + 1}行：滚动锚点验证用段落，行内容保持稳定不重复增长。`).join('\n')

let session: ElectronSession
let workspace: Page | undefined

test.beforeAll(async () => {
  session = await launchElectronSession('editor-session-state')
  await createNovelViaUI(session.page, NOVEL_NAME)
  await seedBodyChapter(session, NOVEL_NAME, FILE_A, BASE_A)
  await seedBodyChapter(session, NOVEL_NAME, FILE_B, '乙章占位内容。')
  await seedBodyChapter(session, NOVEL_NAME, '滚动长章.txt', LONG_BODY)
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

async function openWorkspace(): Promise<Page> {
  if (workspace && !workspace.isClosed()) return workspace
  const opened = session.app.waitForEvent('window').catch(() => null)
  await session.page.locator('.novel-card').filter({ hasText: NOVEL_NAME }).getByRole('button', { name: '打开' }).click()
  workspace = (await opened) ?? session.app.windows().find(w => w.locator('.workspace-shell').isVisible().catch(() => false))!
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
  return workspace
}

async function openFile(name: string): Promise<void> {
  const ws = await openWorkspace()
  await ws.locator('.section-btn').filter({ hasText: '正文' }).click()
  await ws.getByRole('tree', { name: '小说文件树' }).locator(`.file-tree-node[data-tree-path="正文/${name}"]`).click()
  await expect(ws.locator('.file-tab.active')).toContainText(name)
}

function cmContent(ws: Page) {
  return ws.locator('.canvas-codemirror .cm-content[contenteditable="true"]')
}

async function switchTab(name: string): Promise<void> {
  const ws = await openWorkspace()
  await ws.locator('.file-tab').filter({ hasText: name }).click()
  await expect(ws.locator('.file-tab.active')).toContainText(name)
}

test('切换标签后撤销历史保留：Ctrl+Z 撤销切换前的输入', async () => {
  const ws = await openWorkspace()
  await openFile(FILE_A)
  const editor = cmContent(ws)
  await expect(editor).toBeVisible()
  await editor.fill(BASE_A)
  // 追加编辑（连续键入合并为一个撤销组）
  await editor.pressSequentially(APPENDED, { delay: 5 })
  await expect(editor).toContainText(APPENDED)
  // 打开乙章并切过去再切回：修复前此处重建实例、撤销栈清零
  await openFile(FILE_B)
  await switchTab(FILE_A)
  await expect(cmContent(ws)).toBeVisible()
  await switchTab(FILE_A)
  await expect(cmContent(ws)).toBeVisible()
  await cmContent(ws).click()
  await ws.keyboard.press('Control+z')
  // 撤销命中：切换前追加的内容被回退（磁盘随后经自动保存同步，回归锚点以编辑器内容为准）
  await expect(cmContent(ws)).not.toContainText(APPENDED, { timeout: 5_000 })
  await expect(cmContent(ws)).toContainText(BASE_A)
  // 撤销后的内容经自动保存落盘（回环不因会话态恢复而断）
  // 撤销后的内容经自动保存落盘（回环不因会话态恢复而断）
  await expect.poll(() => readFile(join(novelDir(session, NOVEL_NAME), '正文', FILE_A), 'utf-8')).not.toContain(APPENDED)
})

test('切换标签后滚动位置保留：切回仍在文档底部', async () => {
  const ws = await openWorkspace()
  await openFile('滚动长章.txt')
  const scroller = ws.locator('.canvas-codemirror .cm-scroller')
  await expect(scroller).toBeVisible()
  // 滚到文档底部（虚拟视口下经 scrollTo 语义等效用户滚轮到底）
  await scroller.evaluate((el: HTMLElement) => { el.scrollTop = el.scrollHeight })
  await expect.poll(async () => {
    return scroller.evaluate((el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight)
  }).toBeLessThanOrEqual(4)
  // 切到乙章再切回
  await switchTab(FILE_B)
  await expect(cmContent(ws)).toBeVisible()
  await switchTab('滚动长章.txt')
  await expect(ws.locator('.canvas-codemirror .cm-scroller')).toBeVisible()
  await expect.poll(async () => {
    return ws.locator('.canvas-codemirror .cm-scroller').evaluate((el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight)
  }, { timeout: 5_000 }).toBeLessThanOrEqual(8)
})
