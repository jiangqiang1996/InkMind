/**
 * 剧本结构模式 e2e：真实 Electron 中打开 剧本/正文/*.script，
 * 验证场景卡片渲染、字段编辑与自动保存、Enter 新增块、结构/源码切换、场次导航。
 * 结构编辑必须与源码编辑共用同一 .script 缓冲与保存车道——磁盘内容才是判定依据。
 */
import { test, expect, type Locator, type Page } from '@playwright/test'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { createNovelViaUI, novelDir, NOVEL_SETUP_TIMEOUT_MS, reopenWorkspace } from './helpers/workspace'

const NOVEL = '剧本结构模式验证'
const SCRIPT_REL = '剧本/正文/0001-夜雨.script'

const SAMPLE = `〔集〕第1集 夜雨

场1 内景 老宅书房 夜
人物：沈砚、管家

> 雨点砸在窗棂上。

沈砚（低声）：把灯点上。
管家：是。

-> 外景 老宅院 夜

场2 外景 老宅院 夜
人物：沈砚

> 沈砚站在雨里。
`

let ctx: ElectronSession
let workspace: Page
let editor: Locator

const SCRIPT_ABS = (...parts: string[]) => join(novelDir(ctx, NOVEL), ...parts)

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

test.beforeAll(async () => {
  ctx = await launchElectronSession('script-structure')
  await createNovelViaUI(ctx.page, NOVEL)
  await mkdir(SCRIPT_ABS('剧本', '正文'), { recursive: true })
  await writeFile(SCRIPT_ABS('剧本', '正文', '0001-夜雨.script'), SAMPLE, 'utf-8')
})

test.afterAll(async () => {
  await closeElectronSession(ctx)
})

test.beforeEach(async () => {
  if (!workspace || workspace.isClosed()) {
    workspace = await reopenWorkspace(ctx.app, ctx.page, NOVEL)
    const tree = workspace.getByRole('tree', { name: '作品文件树' })
    await tree.locator('.file-tree-node[data-tree-path="剧本"]').click()
    await tree.locator('.file-tree-node[data-tree-path="剧本/正文"]').click()
    await tree.locator(`.file-tree-node[data-tree-path="${SCRIPT_REL}"]`).click()
    await expect(workspace.locator('.file-tab.active')).toContainText('0001-夜雨.script')
    editor = workspace.getByTestId('script-block-editor')
    await expect(editor).toBeVisible()
  }
})

test('场景卡片、字段编辑与自动保存走同一 .script 车道', async () => {
  await expect(editor.locator('.sbe-scene')).toHaveCount(2)
  await expect(editor.locator('.sbe-title-input')).toHaveValue('第1集 夜雨')
  await expect(editor.locator('input[aria-label="本场人物"]').first()).toHaveValue('沈砚、管家')

  await editor.locator('input[aria-label="地点"]').first().fill('新书房')
  await expect.poll(async () => readFile(SCRIPT_ABS('剧本', '正文', '0001-夜雨.script'), 'utf-8'), { timeout: 15_000 })
    .toContain('场1 内景 新书房 夜')
  const actions = editor.locator('textarea[aria-label="动作/画面"]')
  await expect(actions).toHaveCount(2)
  await actions.first().press('Enter')
  await expect(actions).toHaveCount(3)
  await actions.nth(1).fill('门轴发出轻响。')
  await expect.poll(async () => readFile(SCRIPT_ABS('剧本', '正文', '0001-夜雨.script'), 'utf-8'), { timeout: 15_000 })
    .toContain('> 门轴发出轻响。')
})

test('结构 / 源码双向切换保留同一缓冲内容', async () => {
  const switchRow = workspace.locator('.script-mode-switch')
  await switchRow.getByRole('button', { name: '源码' }).click()
  await expect(editor).toHaveCount(0)
  const source = workspace.locator('.canvas-codemirror')
  await expect(source).toBeVisible()
  await expect(source).toContainText('场1 内景 新书房 夜')
  await expect(source).toContainText('> 门轴发出轻响。')

  await switchRow.getByRole('button', { name: '结构' }).click()
  await expect(editor).toBeVisible()
  await expect(editor.locator('.sbe-scene')).toHaveCount(2)
  await expect(editor.locator('input[aria-label="地点"]').first()).toHaveValue('新书房')
})

test('侧栏场次导航在结构模式下定位场景卡片', async () => {
  const sceneItems = workspace.locator('.script-scene-item')
  await expect(sceneItems).toHaveCount(2)
  await sceneItems.nth(1).click()
  const focusedField = await workspace.evaluate(() => document.activeElement?.getAttribute('data-script-field'))
  expect(focusedField).toBe('b-1-0-text')
})

test('场次下移写回磁盘并保持场号可重排', async () => {
  await editor.getByRole('button', { name: '下移本场' }).first().click()
  await expect.poll(async () => readFile(SCRIPT_ABS('剧本', '正文', '0001-夜雨.script'), 'utf-8'), { timeout: 15_000 })
    .toMatch(/场2 [^\n]*老宅院[\s\S]*场1 [^\n]*新书房/)

  await editor.getByRole('button', { name: '重排场号' }).click()
  await expect.poll(async () => readFile(SCRIPT_ABS('剧本', '正文', '0001-夜雨.script'), 'utf-8'), { timeout: 15_000 })
    .toMatch(/场1 [^\n]*老宅院[\s\S]*场2 [^\n]*新书房/)
})

test('资料库中的参考 .script 只显示源码面，不暴露受管剧本的结构切换与规范化栏', async () => {
  const refRel = '资料库/参考/0001-参考.script'
  await mkdir(SCRIPT_ABS('资料库', '参考'), { recursive: true })
  await writeFile(SCRIPT_ABS('资料库', '参考', '0001-参考.script'), '〔集〕第1集 参考\n\n场1 内景 夜\n> 参考内容。\n', 'utf-8')
  const search = workspace.locator('.sidebar-search input')
  await search.fill('0001-参考.script')
  const leaf = workspace.locator(`.file-tree-node[data-tree-path="${refRel}"]`)
  await expect(leaf).toBeVisible({ timeout: 20_000 })
  await leaf.click()
  await search.fill('')
  await expect(workspace.locator('.file-tab.active')).toContainText('0001-参考.script')
  await expect(workspace.locator('.canvas-codemirror .cm-content')).toContainText('参考内容')
  await expect(workspace.locator('.script-view-switch')).toHaveCount(0)
  await expect(workspace.locator('[data-testid="script-source-bar"]')).toHaveCount(0)
  await expect(workspace.locator('.script-scene-panel')).toHaveCount(0)
})

test('新建剧本项目使用独立剧本目录，工作台不提供小说/剧本形态互换', async () => {
  const pureName = '纯剧本目录验证'
  await ctx.page.bringToFront()
  await ctx.page.locator('[data-testid="list-kind-tab-screenplay"]').click()
  await ctx.page.locator('.app-header').getByRole('button', { name: '新建剧本' }).click()
  const dialog = ctx.page.locator('[role="dialog"]').filter({ hasText: '创建新作品' }).first()
  await expect(dialog).toBeVisible()
  await dialog.locator('.n-radio__label').filter({ hasText: /^剧本$/ }).click()
  await dialog.getByPlaceholder('可选，留空稍后在工作台命名').fill(pureName)
  await dialog.getByRole('button', { name: '创建' }).click()
  await expect(ctx.page.locator('.novel-card').filter({ hasText: pureName })).toBeVisible({ timeout: 30_000 })

  const dir = novelDir(ctx, pureName)
  expect(existsSync(join(dir, '剧本', '正文'))).toBe(true)
  expect(existsSync(join(dir, '剧本', '大纲'))).toBe(true)
  expect(existsSync(join(dir, '剧本', '视觉资产', '角色'))).toBe(true)
  expect(existsSync(join(dir, '资料库'))).toBe(true)
  for (const legacy of ['设计', '总纲', '卷纲', '章纲', '正文', '伏笔']) {
    expect(existsSync(join(dir, legacy)), legacy).toBe(false)
  }

  const pureWorkspace = await reopenWorkspace(ctx.app, ctx.page, pureName)
  // 类型创建时固化：工作台顶栏不再提供小说/剧本形态切换入口（旧 .track-switch 组已移除）
  await expect(pureWorkspace.locator('.track-switch')).toHaveCount(0)
  await expect(pureWorkspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
  await expect.poll(() => existsSync(join(dir, '正文')), { timeout: 5_000 }).toBe(false)
})
