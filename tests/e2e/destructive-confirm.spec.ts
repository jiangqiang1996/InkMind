/**
 * 破坏性操作分级确认 E2E（§一-30 目录删除连带计数 / 小说删除二次确认 /
 * §一-26 全局替换阈值摘要）。
 *
 * 覆盖 EditorLayout.vue:2935-2953（confirmDelete 分级文案）、
 * DeleteConfirmDialog.vue（删文件勾选 + 二次确认直接放行）、
 * GlobalSearchPanel.vue:468-482（超阈值摘要确认）。
 * 纯文件操作与 UI 门控，不依赖模型链路。
 */
import { test, expect, type Locator, type Page } from '@playwright/test'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  closeElectronSession,
  e2eResultsRoot,
  launchElectronSession,
  type ElectronSession,
} from './helpers/electron-session'
import { createNovelViaUI, NOVEL_SETUP_TIMEOUT_MS, novelDir } from './helpers/workspace'

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

const NOVEL_NAME = '分级确认验证小说'
const GATE_NOVEL = '二次确认小说'
const KEEP_NOVEL = '仅移除列表小说'
// defaults/constants.json ui.replaceConfirmFileThreshold = 5：目标文件数 > 5 才弹摘要
const REPLACE_FILE_COUNT = 6
/** 确认对话框离场预算：naive-ui 的 mask/对话框离场过渡走 rAF，后台窗与重负载下可被 Chromium 节流，
 *  过渡是观感层，状态早已切换，5s 会在过渡滞留时误报为「对话框没关」 */
const DIALOG_CLOSE_TIMEOUT = 15_000
const QUERY = '替换阈值探针'
const REPLACEMENT = '替换后文本'

let session: ElectronSession
let workspace: Page | undefined

test.beforeAll(async () => {
  session = await launchElectronSession('destructive-confirm')
  await createNovelViaUI(session.page, NOVEL_NAME)
  // 目录删除计数夹具：3 个文件（含一层嵌套）
  const base = join(novelDir(session, NOVEL_NAME), '资料库', '删除目标')
  await mkdir(join(base, '嵌套'), { recursive: true })
  await writeFile(join(base, '甲.txt'), '甲', 'utf-8')
  await writeFile(join(base, '乙.txt'), '乙', 'utf-8')
  await writeFile(join(base, '嵌套', '丙.txt'), '丙', 'utf-8')
  await mkdir(join(novelDir(session, NOVEL_NAME), '资料库', '空目录目标'), { recursive: true })
  // 全局替换阈值夹具：6 个含探针词的正文文件
  const body = join(novelDir(session, NOVEL_NAME), '正文')
  for (let i = 1; i <= REPLACE_FILE_COUNT; i++) {
    await writeFile(join(body, `阈值章${i}.txt`), `${QUERY}：第${i}章内容。\n`, 'utf-8')
  }
  await createNovelViaUI(session.page, GATE_NOVEL)
  await createNovelViaUI(session.page, KEEP_NOVEL)
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

async function openWorkspace(): Promise<Page> {
  if (workspace && !workspace.isClosed()) return workspace
  const opened = session.app.waitForEvent('window', { timeout: 15_000 }).catch((error: unknown) => {
    throw new Error(`工作台窗口事件未触发: ${error instanceof Error ? error.message : String(error)}`)
  })
  await session.page.locator('.novel-card').filter({ hasText: NOVEL_NAME }).getByRole('button', { name: '打开' }).click()
  workspace = await opened
  await expect(workspace.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
  return workspace
}

async function openMenuOn(ws: Page, path: string): Promise<Locator> {
  await ws.mouse.click(1, 1)
  await ws.locator('.tree-context-menu').waitFor({ state: 'hidden', timeout: 5_000 }).catch(() => undefined)
  await ws.locator(`.file-tree-node[data-tree-path="${path}"]`).click({ button: 'right' })
  const menu = ws.locator('.tree-context-menu')
  await expect(menu).toBeVisible()
  return menu
}

test.describe('破坏性操作分级确认', () => {
  test('DC-01: 删除目录 → 连带文件数分级文案，取消不落盘', async () => {
    const ws = await openWorkspace()
    await ws.locator('.section-btn').filter({ hasText: '资料' }).click()
    const menu = await openMenuOn(ws, '资料库/删除目标')
    await menu.getByRole('menuitem', { name: '删除' }).click()
    const dialog = ws.locator('.n-dialog').filter({ hasText: '确认删除目录' })
    await expect(dialog).toBeVisible({ timeout: 10_000 })
    await expect(dialog).toContainText('将同时删除其中 3 个文件，且不可恢复')
    await dialog.screenshot({ path: join(e2eResultsRoot, 'destructive-confirm', '目录删除连带计数.png') })
    await dialog.getByRole('button', { name: '取消' }).click()
    await expect(dialog).toBeHidden({ timeout: DIALOG_CLOSE_TIMEOUT })
    expect(existsSync(join(novelDir(session, NOVEL_NAME), '资料库', '删除目标', '甲.txt'))).toBe(true)

    // 空目录走另一档文案
    const emptyMenu = await openMenuOn(ws, '资料库/空目录目标')
    await emptyMenu.getByRole('menuitem', { name: '删除' }).click()
    const emptyDialog = ws.locator('.n-dialog').filter({ hasText: '确认删除目录' })
    await expect(emptyDialog).toBeVisible({ timeout: 10_000 })
    await expect(emptyDialog).toContainText('确定删除空目录')
    await emptyDialog.getByRole('button', { name: '取消' }).click()
    await expect(emptyDialog).toBeHidden({ timeout: DIALOG_CLOSE_TIMEOUT })
  })

  test('DC-02: 全局替换超阈值 → 摘要确认，取消零改写', async () => {
    const ws = await openWorkspace()
    await ws.locator('.workspace-center').click()
    await ws.keyboard.press('Control+Shift+r')
    const panel = ws.locator('.global-search-panel')
    await expect(panel).toBeVisible({ timeout: 10_000 })
    await panel.locator('input[aria-label="查找内容"]').fill(QUERY)
    await expect(panel.locator('.gsp-primary')).toContainText(`全部替换 (${REPLACE_FILE_COUNT})`, { timeout: 15_000 })
    await panel.locator('input[aria-label="替换内容"]').fill(REPLACEMENT)
    await panel.locator('.gsp-primary').click()

    const dialog = ws.locator('.n-dialog').filter({ hasText: '确认全部替换' })
    await expect(dialog).toBeVisible({ timeout: 10_000 })
    await expect(dialog).toContainText(`${REPLACE_FILE_COUNT} 个文件`)
    await expect(dialog).toContainText(QUERY)
    await dialog.getByRole('button', { name: '取消' }).click()
    await expect(dialog).toBeHidden({ timeout: DIALOG_CLOSE_TIMEOUT })
    const untouched = await readFile(join(novelDir(session, NOVEL_NAME), '正文', '阈值章1.txt'), 'utf-8')
    expect(untouched).toContain(QUERY)
    expect(untouched).not.toContain(REPLACEMENT)
  })

  test('DC-03: 全局替换低于阈值 → 不弹摘要直接执行', async () => {
    const ws = await openWorkspace()
    // 删一个目标文件使目标数降到阈值内（5），搜索按磁盘现态收敛
    await rm(join(novelDir(session, NOVEL_NAME), '正文', '阈值章6.txt'))
    const panel = ws.locator('.global-search-panel')
    await expect(panel).toBeVisible()
    // 同值重填不触发重搜：先以零命中哨兵词收敛结果集，再填回探针词按磁盘现态重搜
    await panel.locator('input[aria-label="查找内容"]').fill('不存在的哨兵词')
    await expect(panel.locator('.gsp-primary')).toContainText('全部替换 (0)', { timeout: 15_000 })
    await panel.locator('input[aria-label="查找内容"]').fill(QUERY)
    await expect(panel.locator('.gsp-primary')).toContainText('全部替换 (5)', { timeout: 15_000 })
    await panel.locator('.gsp-primary').click()
    // 阈值内无摘要：替换直接飞行，落盘可观察
    await expect
      .poll(() => readFile(join(novelDir(session, NOVEL_NAME), '正文', '阈值章1.txt'), 'utf-8'), { timeout: 15_000 })
      .toContain(REPLACEMENT)
    await expect(ws.locator('.n-dialog').filter({ hasText: '确认全部替换' })).toBeHidden()
  })

  test('DC-04: 小说删除勾选删文件 → 二次确认直接放行（不再键入书名）', async () => {
    const list = session.page
    const target = novelDir(session, GATE_NOVEL)
    await list.locator('.novel-card').filter({ hasText: GATE_NOVEL }).getByRole('button', { name: '删除', exact: true }).click()
    const dialog = list.locator('[role="dialog"]').filter({ hasText: '删除确认' })
    await expect(dialog).toBeVisible({ timeout: 10_000 })
    const confirmBtn = dialog.getByRole('button', { name: '确认删除' })

    // 二次确认无键名门控：对话框内不存在书名输入框，勾选删文件后确认按钮即刻可点
    await expect(dialog.locator('.delete-confirm-input')).toHaveCount(0)
    await dialog.locator('.n-checkbox').filter({ hasText: '同时删除工作空间目录文件' }).click()
    await expect(dialog).toContainText('勾选：连同目录文件一并删除，无法恢复')
    await expect(confirmBtn).toBeEnabled()
    await dialog.screenshot({ path: join(e2eResultsRoot, 'destructive-confirm', '删除二次确认.png') })
    await confirmBtn.click()
    await expect(dialog).toBeHidden({ timeout: 15_000 })
    await expect(list.locator('.novel-card').filter({ hasText: GATE_NOVEL })).toHaveCount(0)
    await expect.poll(() => existsSync(target), { timeout: 15_000 }).toBe(false)
  })

  test('DC-05: 小说删除不勾选 → 仅移除列表，工作空间文件保留', async () => {
    const list = session.page
    const target = novelDir(session, KEEP_NOVEL)
    await list.locator('.novel-card').filter({ hasText: KEEP_NOVEL }).getByRole('button', { name: '删除', exact: true }).click()
    const dialog = list.locator('[role="dialog"]').filter({ hasText: '删除确认' })
    await expect(dialog).toBeVisible({ timeout: 10_000 })
    await dialog.getByRole('button', { name: '确认删除' }).click()
    await expect(dialog).toBeHidden({ timeout: 15_000 })
    await expect(list.locator('.novel-card').filter({ hasText: KEEP_NOVEL })).toHaveCount(0)
    expect(existsSync(target)).toBe(true)
  })
})
