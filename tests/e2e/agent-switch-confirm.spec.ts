/**
 * 代理切换 / 新建会话二次确认（EditorLayout handleSwitchAgent/handleNewSession）E2E。
 *
 * 有历史或在途任务时切换/新建须二次确认，无历史时直接执行。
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
import { createNovelViaUI } from './helpers/workspace'
import { readFactoryAgentLabels, type FactoryAgentLabels } from './fixtures/factory-json'

test.describe.configure({ mode: 'serial' })

const NOVEL_NAME = '切换确认验证小说'

let AGENT: FactoryAgentLabels
let session: ElectronSession
let workspace: Page | undefined

test.beforeAll(async () => {
  AGENT = await readFactoryAgentLabels()

  session = await launchElectronSession('agent-switch-confirm')
  await createNovelViaUI(session.page, NOVEL_NAME)
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

async function openWorkspace(): Promise<Page> {
  let active = workspace
  if (!active || active.isClosed()) {
    const opened = session.app.waitForEvent('window', { timeout: 15_000 }).catch((error: unknown) => {
      throw new Error(`工作台窗口事件未触发: ${error instanceof Error ? error.message : String(error)}`)
    })
    await session.page.locator('.novel-card').filter({ hasText: NOVEL_NAME }).getByRole('button', { name: '打开' }).click()
    active = await opened
    await expect(active.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
  }
  workspace = active
  // 每个用例都从「无历史」起点开始：清掉会话转录持久化并刷新，避免前一条用例留下的消息
  // 让「无历史时切换不弹确认框」的前提失效（SW-03 的观测点）
  await active.evaluate(() => {
    for (const key of Object.keys(localStorage)) {
      if (key.includes('session') || key.includes('transcript') || key.includes('chat')) localStorage.removeItem(key)
    }
  })
  await active.reload()
  await expect(active.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
  if (await active.locator('.workspace-panel.open').count() === 0) {
    await active.getByRole('button', { name: 'AI 助手' }).click()
  }
  await expect(active.locator('.workspace-panel.open')).toBeVisible({ timeout: 10_000 })
  return active
}

/** 打开代理下拉并选择指定代理（real-chat-panel 同款：n-select 焦点残留 + 虚拟滚动步进）。
 *  确认框由各用例显式处理，本函数不代点。 */
async function selectAgent(ws: Page, agentLabel: string): Promise<void> {
  const select = ws.locator('.workspace-panel.open .agent-select')
  const option = ws.locator('.n-base-select-option').filter({ hasText: agentLabel }).first()
  for (let attempt = 0; attempt < 3; attempt++) {
    await select.click()
    await ws.waitForTimeout(300)
    await ws.evaluate(() => {
      const el = document.querySelector('.n-base-select-menu .v-vl') as HTMLElement | null
      if (el) el.scrollTop = 0
    })
    await ws.waitForTimeout(120)
    for (let step = 0; step < 16; step++) {
      if (await option.isVisible().catch(() => false)) break
      const scrolled = await ws.evaluate(() => {
        const menu = document.querySelector('.n-base-select-menu')
        if (!menu) return false
        const el = (menu.querySelector('.v-vl') ?? menu) as HTMLElement
        if (el.scrollHeight <= el.clientHeight) return false
        const before = el.scrollTop
        el.scrollBy(0, 100)
        return el.scrollTop !== before
      })
      if (!scrolled) break
      await ws.waitForTimeout(120)
    }
    if (await option.isVisible().catch(() => false)) {
      if (await option.click({ timeout: 5_000 }).then(() => true).catch(() => false)) return
    }
    await ws.keyboard.press('Escape')
    await ws.waitForTimeout(200)
  }
  throw new Error(`代理下拉中未找到选项「${agentLabel}」（虚拟滚动 16 步 × 3 轮未命中）`)
}

/** 未绑定模型发送一句：错误气泡留痕即构成“有历史”，不依赖真实模型。 */
async function sendUnboundMessage(ws: Page, text: string): Promise<number> {
  const panel = ws.locator('.workspace-panel.open')
  await panel.locator('.chat-textarea textarea').fill(text)
  await panel.locator('.send-btn').click()
  await expect(ws.locator('.chat-message').last().locator('.error-hint')).toBeVisible({ timeout: 60_000 })
  return ws.locator('.chat-message').count()
}

test.describe('切换代理与新建会话二次确认', () => {
  test('SW-01: 有历史时切换代理 → 确认框出现，取消则保持原代理与消息', async () => {
    const ws = await openWorkspace()
    const before = await sendUnboundMessage(ws, '切换确认探针甲')
    expect(before).toBeGreaterThan(0)

    await selectAgent(ws, AGENT['novel-writer'])
    const dialog = ws.locator('.n-dialog').filter({ hasText: '切换代理' })
    await expect(dialog).toBeVisible({ timeout: 10_000 })
    await expect(dialog).toContainText(AGENT['novel-writer'])
    await ws.screenshot({ path: join(e2eResultsRoot, 'agent-switch-confirm', '切换确认框.png') })

    await dialog.getByRole('button', { name: '取消' }).click()
    await expect(dialog).toBeHidden({ timeout: 10_000 })
    await expect(ws.locator('.workspace-panel.open .agent-select')).toContainText('小说通用代理')
    expect(await ws.locator('.chat-message').count()).toBe(before)
  })

  test('SW-02: 确认切换 → 消息流保留（跨代理上下文接力）、转录不回填', async () => {
    const ws = await openWorkspace()
    const before = await sendUnboundMessage(ws, '切换保留探针甲')
    expect(before).toBeGreaterThan(0)
    await selectAgent(ws, AGENT['novel-writer'])
    const dialog = ws.locator('.n-dialog').filter({ hasText: '切换代理' })
    await expect(dialog).toBeVisible({ timeout: 10_000 })
    await dialog.getByRole('button', { name: '切换代理', exact: true }).click()
    await expect(dialog).toBeHidden({ timeout: 10_000 })
    await expect(ws.locator('.workspace-panel.open .agent-select')).toContainText(AGENT['novel-writer'])
    // 切换不再清消息：会话标识延续、消息流原样保留，上一身份的可见对话被压成 handoff
    // 注入新身份首轮（旧工具调用块直接 resume 到新工具面会让 anthropic-messages 400）
    expect(await ws.locator('.chat-message').count()).toBe(before)
    await expect(ws.locator('.chat-empty')).toHaveCount(0)

    // 会话延续：刷新后历史仍回填（转录未被轮换）
    await ws.reload()
    await expect(ws.locator('.workspace-shell')).toBeVisible({ timeout: 15_000 })
    await expect.poll(() => ws.locator('.chat-message').count(), { timeout: 15_000 }).toBeGreaterThan(0)
    await expect(ws.locator('.workspace-panel.open .chat-empty')).toHaveCount(0)
  })

  test('SW-03: 无历史时切换代理 → 不弹确认框直接切换', async () => {
    const ws = await openWorkspace()
    await selectAgent(ws, AGENT['novel-outline'])
    // 缺席证明：等待一帧确认框可能出现的窗口后断言仍隐藏，且代理已切换
    await ws.waitForTimeout(2000)
    await expect(ws.locator('.n-dialog').filter({ hasText: '切换代理' })).toBeHidden()
    await expect(ws.locator('.workspace-panel.open .agent-select')).toContainText(AGENT['novel-outline'])
  })

  test('SW-04: 有历史时新建会话 → 取消保留消息，确认清空', async () => {
    const ws = await openWorkspace()
    const before = await sendUnboundMessage(ws, '切换确认探针乙')
    expect(before).toBeGreaterThan(0)

    const newSessionBtn = ws.locator('.workspace-panel.open .panel-btn[title="新建会话"]')
    await newSessionBtn.click()
    const dialog = ws.locator('.n-dialog').filter({ hasText: '新建会话' })
    await expect(dialog).toBeVisible({ timeout: 10_000 })
    await dialog.getByRole('button', { name: '取消' }).click()
    await expect(dialog).toBeHidden({ timeout: 10_000 })
    expect(await ws.locator('.chat-message').count()).toBe(before)

    await newSessionBtn.click()
    const dialog2 = ws.locator('.n-dialog').filter({ hasText: '新建会话' })
    await expect(dialog2).toBeVisible({ timeout: 10_000 })
    await dialog2.getByRole('button', { name: '新建会话', exact: true }).click()
    await expect(dialog2).toBeHidden({ timeout: 10_000 })
    await expect(ws.locator('.workspace-panel.open .chat-empty')).toBeVisible({ timeout: 15_000 })
  })
})
