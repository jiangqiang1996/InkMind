/**
 * 小说窗口右侧对话「历史会话」E2E（EditorLayout + chat store + components/chat/SessionHistoryList）：
 * 会话轮换把旧对话沉淀为历史条目，历史列表可切回接管实时视图并继续对话，
 * 删除条目同步销毁主进程 dsh 持久会话产物（模型上下文不得经 resume 复活）。
 *
 * 历史来源走「未绑定模型发送 → 错误气泡留痕」路径，不依赖模型链路。
 */
import { test, expect, type Page } from '@playwright/test'
import { join } from 'node:path'
import {
  closeElectronSession,
  e2eResultsRoot,
  launchElectronSession,
  type ElectronSession,
} from './helpers/electron-session'
import { createNovelViaUI, NOVEL_SETUP_TIMEOUT_MS } from './helpers/workspace'

test.describe.configure({ mode: 'serial' })
test.setTimeout(NOVEL_SETUP_TIMEOUT_MS)

const NOVEL_NAME = '对话历史验证小说'
const PROBE = '切回历史探针甲'

let session: ElectronSession
let workspace: Page | undefined

test.beforeAll(async () => {
  session = await launchElectronSession('chat-session-history')
  await createNovelViaUI(session.page, NOVEL_NAME)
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
  if (await workspace.locator('.workspace-panel.open').count() === 0) {
    await workspace.getByRole('button', { name: 'AI 助手' }).click()
  }
  await expect(workspace.locator('.workspace-panel.open')).toBeVisible({ timeout: 10_000 })
  return workspace
}

/** 右栏面板（历史列表态会替换消息区，故统一锚在 .workspace-panel.open） */
function panel(ws: Page) {
  return ws.locator('.workspace-panel.open')
}

function historyList(ws: Page) {
  return panel(ws).locator('[data-testid="chat-history-list"]')
}

/** 未绑定模型发送一句：错误气泡留痕即构成一轮历史，不依赖真实模型 */
async function sendUnboundMessage(ws: Page, text: string): Promise<void> {
  await panel(ws).locator('.chat-textarea textarea').fill(text)
  await panel(ws).locator('.send-btn').click()
  await expect(ws.locator('.chat-message').last().locator('.error-hint')).toBeVisible({ timeout: 60_000 })
}

/** 新建会话：右栏面板的破坏性动作，二次确认框点「新建会话」 */
async function newSession(ws: Page): Promise<void> {
  await panel(ws).locator('.panel-btn[title="新建会话"]').click()
  const dialog = ws.locator('.n-dialog').filter({ hasText: '新建会话' })
  await expect(dialog).toBeVisible({ timeout: 10_000 })
  await dialog.getByRole('button', { name: '新建会话', exact: true }).click()
  await expect(dialog).toBeHidden({ timeout: 10_000 })
  await expect(panel(ws).locator('.chat-empty')).toBeVisible({ timeout: 15_000 })
}

test.describe('小说窗口会话历史', () => {
  test('CH-01: 新建会话把旧对话沉淀为历史条目，可从历史切回接管实时视图', async () => {
    const ws = await openWorkspace()
    await sendUnboundMessage(ws, PROBE)
    await expect(ws.locator('.chat-message.user').last()).toContainText(PROBE)
    // 轮换：旧对话沉淀进历史，本会话从空白起步
    await newSession(ws)
    await expect(ws.locator('.chat-message')).toHaveCount(0)

    // 历史列表：一条旧会话（标题=首条用户消息摘录），无「当前」徽标（当前会话无消息不入索引）
    await panel(ws).locator('[data-testid="chat-history-btn"]').click()
    await expect(historyList(ws)).toBeVisible()
    const items = historyList(ws).locator('.sh-item')
    await expect(items).toHaveCount(1)
    await expect(items.first().locator('.sh-title')).toContainText(PROBE)
    await expect(historyList(ws).locator('.sh-current')).toHaveCount(0)
    // 列表态独占消息区与输入区：底部有可清空历史的页脚
    await expect(panel(ws).locator('.chat-empty')).toHaveCount(0)
    await ws.screenshot({ path: join(e2eResultsRoot, 'chat-session-history', '历史列表.png') })

    // 切回：接管实时视图并回填转录（可继续对话）
    await items.first().getByRole('button', { name: '切回' }).click()
    await expect(historyList(ws)).toHaveCount(0)
    await expect(ws.locator('.chat-message.user').last()).toContainText(PROBE)
    await expect(panel(ws).locator('.chat-textarea textarea')).toBeVisible()
  })

  test('CH-02: 切回后条目带「当前」徽标，刷新后仍在该会话（上下文与转录一并延续）', async () => {
    const ws = await openWorkspace()
    await panel(ws).locator('[data-testid="chat-history-btn"]').click()
    await expect(historyList(ws).locator('.sh-current')).toHaveCount(1)
    await panel(ws).locator('[data-testid="chat-history-close"]').click()
    await expect(historyList(ws)).toHaveCount(0)

    // 重启窗口：当前会话标识经 localStorage 延续，转录按会话分槽回填
    await ws.reload()
    await expect(ws.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
    await expect(ws.locator('.chat-message.user').last()).toContainText(PROBE, { timeout: 15_000 })
    await panel(ws).locator('[data-testid="chat-history-btn"]').click()
    await expect(historyList(ws).locator('.sh-current')).toHaveCount(1)
    await panel(ws).locator('[data-testid="chat-history-close"]').click()
  })

  test('CH-03: 切到新会话后旧条目可删，列表随之收口', async () => {
    const ws = await openWorkspace()
    await newSession(ws)
    // 新会话无消息：当前会话不入索引，列表只剩那一条旧会话（可切回亦可删）
    await panel(ws).locator('[data-testid="chat-history-btn"]').click()
    const items = historyList(ws).locator('.sh-item')
    await expect(items).toHaveCount(1)
    await expect(historyList(ws).locator('.sh-current')).toHaveCount(0)

    await historyList(ws).locator('[data-testid^="chat-history-remove-"]').first().click()
    const popconfirm = ws.locator('.n-popconfirm').filter({ hasText: '删除' })
    await expect(popconfirm).toBeVisible({ timeout: 5_000 })
    await popconfirm.getByRole('button', { name: '确认' }).click()
    await expect(historyList(ws).locator('.sh-item')).toHaveCount(0, { timeout: 10_000 })
    // 无可清空目标：页脚隐藏
    await expect(historyList(ws).locator('[data-testid="chat-history-clear"]')).toHaveCount(0)
    await panel(ws).locator('[data-testid="chat-history-close"]').click()
    await expect(ws.locator('.chat-empty')).toBeVisible({ timeout: 15_000 })
  })
})
