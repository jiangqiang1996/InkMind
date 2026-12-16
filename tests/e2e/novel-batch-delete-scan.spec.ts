/**
 * 小说批量删除与工作空间扫描 e2e（列表窗 UI 渲染 + 用户交互）
 *
 * 覆盖本轮改动的可观察契约：
 *   1. 批量删除：卡片勾选 → 工具条「已选 N 本 / 取消选择 / 删除所选」→ 确认对话框列出全部目标 →
 *      确认后卡片消失、目录文件按勾选项保留或真删；单本删除按钮仍走同一对话框；
 *   2. 选择位不抢点击语义：点勾选框只改勾选，不打开小说窗口（卡片空白处仍是「打开」）；
 *   3. 二次确认不再要求键入书名：勾选「同时删除目录文件」后确认按钮直接可点；
 *   4. 扫描工作空间：删本不删文件后卡片确实消失，点扫描重新登记回列表（且再次扫描幂等）；
 *   5. 删除不删文件时重启不复活——删除即从列表消失（显式扫描才是回列表的唯一路径）。
 *
 * 纯列表层交互，不依赖模型链路。
 */
import { test, expect, type Page } from '@playwright/test'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import {
  closeElectronSession,
  e2eResultsRoot,
  launchElectronSession,
  type ElectronSession,
} from './helpers/electron-session'
import { createNovelViaUI, NOVEL_SETUP_TIMEOUT_MS, novelDir } from './helpers/workspace'

// 建书型钩子：冷启 Electron + 经 UI 建书 + 落夹具 + 首帧门控，预算取 helpers 的单一真源
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

const KEEP_FILES_A = '批量删除保留甲'
const KEEP_FILES_B = '批量删除保留乙'
const DROP_FILES = '批量删除删文件'
const RESTART_GUARD = '删本不删文件不复活'
/** 确认对话框离场预算：naive-ui 的 mask/对话框离场过渡走 rAF，后台窗与重负载下可被节流 */
const DIALOG_CLOSE_TIMEOUT = 30_000

let session: ElectronSession

/** 列表窗主区（列表网格）：排除助手抽屉里的同名节点 */
function list(page: Page): Page {
  return page
}
function cards(page: Page) {
  return page.locator('.novel-list-grid .novel-card')
}
function cardOf(page: Page, name: string) {
  return page.locator('.novel-card').filter({ hasText: name })
}

/** 勾选一张卡片（勾选位在卡片头部，点击不冒泡到卡片的打开语义） */
async function checkCard(page: Page, name: string): Promise<void> {
  const card = cardOf(page, name)
  await expect(card).toHaveCount(1)
  const titleTestId = await card.locator('[data-testid^="novel-card-title-"]').getAttribute('data-testid')
  const novelId = titleTestId!.replace('novel-card-title-', '')
  await page.getByTestId(`select-novel-${novelId}`).click()
  await expect(card.locator('.n-checkbox--checked')).toHaveCount(1)
}

/** 删除确认对话框（列表窗） */
function deleteDialog(page: Page) {
  return page.locator('[role="dialog"]').filter({ hasText: '删除确认' })
}

test.beforeAll(async () => {
  session = await launchElectronSession('novel-batch-delete-scan')
  await createNovelViaUI(session.page, KEEP_FILES_A)
  await createNovelViaUI(session.page, KEEP_FILES_B)
  await createNovelViaUI(session.page, DROP_FILES)
  await createNovelViaUI(session.page, RESTART_GUARD)
  // 目录内容断言需要真实文件：给两本「保留文件」的书各落一个正文章节
  for (const name of [KEEP_FILES_A, KEEP_FILES_B, RESTART_GUARD]) {
    const dir = novelDir(session, name)
    await writeFile(join(dir, '正文', '第一章.txt'), '第一章正文。\n', 'utf-8')
  }
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test.describe('批量删除的界面与交互', () => {
  test('BD-01: 勾选两部 → 工具条报「已选 2 部」→ 对话框逐部列出 → 确认后卡片消失而目录保留', async () => {
    const page = list(session.page)
    await page.bringToFront()
    const dirA = novelDir(session, KEEP_FILES_A)
    const dirB = novelDir(session, KEEP_FILES_B)

    await checkCard(page, KEEP_FILES_A)
    await checkCard(page, KEEP_FILES_B)

    const selectedCount = page.getByTestId('novel-list-selected-count')
    await expect(selectedCount).toHaveText('已选 2 部')
    await page.screenshot({ path: join(e2eResultsRoot, 'novel-batch-delete-scan', '已选两本.png') })

    await page.getByTestId('novel-list-delete-selected').click()
    const dialog = deleteDialog(page)
    await expect(dialog).toBeVisible({ timeout: 10_000 })
    // 批量文案带条数，且待删清单逐本列出（同名书靠目录区分）
    await expect(dialog).toContainText('确认删除选中的 2 部作品')
    await expect(dialog.locator('.delete-confirm-list-item')).toHaveCount(2)
    await dialog.getByRole('button', { name: '确认删除' }).click()
    await expect(dialog).toBeHidden({ timeout: DIALOG_CLOSE_TIMEOUT })

    await expect(cardOf(page, KEEP_FILES_A)).toHaveCount(0)
    await expect(cardOf(page, KEEP_FILES_B)).toHaveCount(0)
    // 默认不删文件：目录与正文都还在（扫描入口据此找回）
    expect(existsSync(join(dirA, '正文', '第一章.txt'))).toBe(true)
    expect(existsSync(join(dirB, '正文', '第一章.txt'))).toBe(true)
    // 删除成功后选择集随之清零，批量操作段收起
    await expect(page.getByTestId('novel-list-selected-count')).toHaveCount(0)
  })

  test('BD-02: 勾选位不抢点击语义——点勾选框只改勾选，不打开工作台窗口', async () => {
    const page = list(session.page)
    const before = await session.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
    await checkCard(page, RESTART_GUARD)
    // 勾选后卡片进入选中态（边框/底色由 novel-card-selected 承载）
    await expect(cardOf(page, RESTART_GUARD)).toHaveClass(/novel-card-selected/)
    await page.waitForTimeout(1_500)
    expect(await session.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(before)

    // 取消选择后选中态消失，窗口数仍不变
    await page.getByTestId('novel-list-clear-selection').click()
    await expect(page.getByTestId('novel-list-selected-count')).toHaveCount(0)
    await expect(cardOf(page, RESTART_GUARD)).not.toHaveClass(/novel-card-selected/)
  })

  test('BD-03: 全选作用于当前筛选结果，清空搜索后只全选筛出项', async () => {
    const page = list(session.page)
    await page.getByTestId('novel-list-select-all').click()
    await expect(page.getByTestId('novel-list-selected-count')).toHaveText(`已选 ${await cards(page).count()} 部`)
    // 复查：复选框已选中，再点一次取消全选（此前声明的 prop 与 v-model 名不一致，永远点不掉）
    await expect(page.getByTestId('novel-list-select-all')).toHaveClass(/n-checkbox--checked/)
    await page.getByTestId('novel-list-select-all').click()
    await expect(page.getByTestId('novel-list-selected-count')).toHaveCount(0)

    await page.locator('[data-testid="novel-list-search"] input').fill(DROP_FILES)
    await expect(cards(page)).toHaveCount(1)
    await page.getByTestId('novel-list-select-all').click()
    await expect(page.getByTestId('novel-list-selected-count')).toHaveText('已选 1 部')
    await page.getByTestId('novel-list-clear-selection').click()
    await page.locator('[data-testid="novel-list-search"] input').fill('')
  })

  test('BD-04: 批量删除勾选「同时删除目录文件」→ 二次确认直接放行（不再键入书名）', async () => {
    const page = list(session.page)
    await page.bringToFront()
    const target = novelDir(session, DROP_FILES)

    await checkCard(page, DROP_FILES)
    await page.getByTestId('novel-list-delete-selected').click()
    const dialog = deleteDialog(page)
    await expect(dialog).toBeVisible({ timeout: 10_000 })
    // 二次确认不再要求输入书名：对话框内不存在书名输入框，勾选删文件后确认按钮即刻可点
    await expect(dialog.locator('.delete-confirm-input')).toHaveCount(0)
    const confirmBtn = dialog.getByRole('button', { name: '确认删除' })
    await dialog.locator('.n-checkbox').filter({ hasText: '同时删除工作空间目录文件' }).click()
    await expect(dialog).toContainText('勾选：连同目录文件一并删除，无法恢复')
    await expect(confirmBtn).toBeEnabled()
    await dialog.screenshot({ path: join(e2eResultsRoot, 'novel-batch-delete-scan', '批量删除二次确认.png') })
    await confirmBtn.click()
    await expect(dialog).toBeHidden({ timeout: DIALOG_CLOSE_TIMEOUT })

    await expect(cardOf(page, DROP_FILES)).toHaveCount(0)
    await expect.poll(() => existsSync(target), { timeout: 15_000 }).toBe(false)
  })

  test('BD-05: 单本删除按钮走同一对话框，不删文件时目录保留', async () => {
    const page = list(session.page)
    await page.bringToFront()
    const survivor = '单本删除保留'
    await createNovelViaUI(page, survivor)
    const target = novelDir(session, survivor)
    await writeFile(join(target, '正文', '第一章.txt'), '第一章正文。\n', 'utf-8')

    await cardOf(page, survivor).getByRole('button', { name: '删除', exact: true }).click()
    const dialog = deleteDialog(page)
    await expect(dialog).toBeVisible({ timeout: 10_000 })
    await expect(dialog).toContainText(`确认删除作品《${survivor}》`)
    await expect(dialog).toContainText('不勾选：仅从列表移除')
    await expect(dialog.locator('.delete-confirm-list')).toHaveCount(0)
    await dialog.getByRole('button', { name: '确认删除' }).click()
    await expect(dialog).toBeHidden({ timeout: DIALOG_CLOSE_TIMEOUT })

    await expect(cardOf(page, survivor)).toHaveCount(0)
    expect(existsSync(join(target, '正文', '第一章.txt'))).toBe(true)
  })
})

test.describe('扫描工作空间：把删掉（未删文件）的书找回列表', () => {
  test('WS-01: 扫描按钮把未登记目录重新登记回列表，重复扫描幂等', async () => {
    const page = list(session.page)
    await page.bringToFront()
    // 前置用例在磁盘上留了若干「已从列表移除但目录保留」的书（BD-01/BD-05 的产物）：
    // 先扫一次把它们全部入库，让本用例「重新加入 N 本」的条数可预期（否则扫描把历史遗留一并收回，
    // 条数随用例顺序漂移）。这一步本身也验证扫描是「把工作空间里所有未登记目录收齐」的语义。
    await page.getByTestId('novel-list-scan').click()
    await expect(page.locator('.n-message').filter({ hasText: '重新加入' })).toBeVisible({ timeout: 15_000 })
    await page.waitForTimeout(3_500)

    const stranded = '扫描找回的书'
    await createNovelViaUI(page, stranded)
    const dir = novelDir(session, stranded)
    await writeFile(join(dir, '正文', '第一章.txt'), '第一章正文。\n', 'utf-8')

    // 先从列表移除（不删文件）：目录留在工作空间根下，记录消失
    await cardOf(page, stranded).getByRole('button', { name: '删除', exact: true }).click()
    const dialog = deleteDialog(page)
    await expect(dialog).toBeVisible({ timeout: 10_000 })
    await dialog.getByRole('button', { name: '确认删除' }).click()
    await expect(dialog).toBeHidden({ timeout: DIALOG_CLOSE_TIMEOUT })
    await expect(cardOf(page, stranded)).toHaveCount(0)
    expect(existsSync(dir)).toBe(true)

    // 启动路径不再自动收编：不重启也要由用户显式扫描才回到列表
    await page.waitForTimeout(1_000)
    await expect(cardOf(page, stranded)).toHaveCount(0)

    await page.getByTestId('novel-list-scan').click()
    // toast 观感期约 3s：轮询窗口内把出现过的文案全部收集起来（既做断言也留取证，
    // 固定 locator 等不到就无从区分「文案不符」与「压根没弹」）
    const seen: string[] = []
    for (let i = 0; i < 8; i++) {
      await page.waitForTimeout(250)
      seen.push(...(await page.locator('.n-message').allTextContents()))
    }
    console.log('[WS-01] 扫描后出现的 toast：', JSON.stringify(seen))
    expect(seen.join(' | ')).toContain('重新加入 1 部作品')
    await expect(cardOf(page, stranded)).toHaveCount(1)

    // 幂等：再扫一次不产生重复条目（零新增的 toast 文案随之换成「没有发现未登记的小说」）
    await page.getByTestId('novel-list-scan').click()
    const seenAgain: string[] = []
    for (let i = 0; i < 8; i++) {
      await page.waitForTimeout(250)
      seenAgain.push(...(await page.locator('.n-message').allTextContents()))
    }
    console.log('[WS-01] 二次扫描后出现的 toast：', JSON.stringify(seenAgain))
    expect(seenAgain.join(' | ')).toContain('没有发现未登记的作品')
    await expect(cardOf(page, stranded)).toHaveCount(1)
    // 磁盘内容自始至终未被触碰
    expect(existsSync(join(dir, '正文', '第一章.txt'))).toBe(true)
  })

  test('WS-02: 删除并保留文件 → 重启软件不得再识别该小说（删除即从列表消失）', async () => {
    const page = list(session.page)
    const target = novelDir(session, RESTART_GUARD)
    expect(existsSync(target)).toBe(true)
    // 从列表移除（勾「不删文件」= 目录与正文保留，配置记录摘除）
    await cardOf(page, RESTART_GUARD).getByRole('button', { name: '删除', exact: true }).click()
    const dialog = deleteDialog(page)
    await expect(dialog).toBeVisible({ timeout: 10_000 })
    await dialog.getByRole('button', { name: '确认删除' }).click()
    await expect(dialog).toBeHidden({ timeout: DIALOG_CLOSE_TIMEOUT })
    await expect(cardOf(page, RESTART_GUARD)).toHaveCount(0)
    // 删除后立刻读配置台账：记录确实已摘除（磁盘目录仍在）
    const afterDelete = JSON.parse(await readFile(session.configFile, 'utf-8')) as { novels: Array<{ id: string }> }
    expect(afterDelete.novels.map(novel => novel.id)).not.toContain(basename(target))
    expect(existsSync(join(target, '正文', '第一章.txt'))).toBe(true)

    // 真重启：复用同一 userData 与工作空间起新进程（启动路径即 initWorkspace）
    const reuse = { configBase: join(session.configDir, '..'), workspaceRoot: session.workspaceRoot }
    await closeElectronSession({ ...session, keepOnClose: true })
    session = await launchElectronSession('novel-batch-delete-scan-restart', {}, {}, { reuse, keepOnClose: true })

    // 重启后：目录在磁盘上，但既不在卡片列表、也不在配置台账里——启动不自动收编
    await expect(session.page.locator('.novel-card').filter({ hasText: RESTART_GUARD })).toHaveCount(0)
    const afterRestart = JSON.parse(await readFile(session.configFile, 'utf-8')) as { novels: Array<{ id: string }> }
    expect(afterRestart.novels.map(novel => novel.id)).not.toContain(basename(target))
    const listedAfterRestart = await session.page.evaluate(async () => await window.inkmind.workspace.listNovels())
    expect(listedAfterRestart.novels.map(novel => novel.path)).not.toContain(target)
    expect(existsSync(join(target, '正文', '第一章.txt'))).toBe(true)

    // 只有用户显式点扫描才重新登记
    await session.page.getByTestId('novel-list-scan').click()
    await expect(session.page.locator('.novel-card').filter({ hasText: RESTART_GUARD })).toHaveCount(1)
  })

  test('WS-03: 列表清空后空态常驻扫描入口，空列表也能找回磁盘上的书', async () => {
    const page = list(session.page)
    await page.bringToFront()
    // 记录当前列表里的书名，随后逐本从列表移除（不删文件）直到空态
    const names = (await cards(page).locator('[data-testid^="novel-card-title-"]').allTextContents()).map(text => text.trim())
    expect(names.length).toBeGreaterThan(0)
    for (const name of names) {
      await cardOf(page, name).getByRole('button', { name: '删除', exact: true }).click()
      const dialog = deleteDialog(page)
      await expect(dialog).toBeVisible({ timeout: 10_000 })
      await dialog.getByRole('button', { name: '确认删除' }).click()
      await expect(dialog).toBeHidden({ timeout: DIALOG_CLOSE_TIMEOUT })
    }
    await expect(cards(page)).toHaveCount(0)
    // 空态常驻扫描入口（列表空时工具条不渲染，找回路径不能随之消失）
    const emptyScan = page.getByTestId('novel-empty-scan')
    await expect(emptyScan).toBeVisible()

    await emptyScan.click()
    await expect(cards(page)).toHaveCount(names.length)
    for (const name of names) await expect(cardOf(page, name)).toHaveCount(1)
  })
})