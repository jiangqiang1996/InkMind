/**
 * 全局助手（列表页对话窗）交互辅助（e2e 专用）：
 *
 * 单一真源：开面板、发消息、应答问答卡、等目标行、确认卡确认/放弃、等回合收口。
 * 多个真实模型 spec 共用同一套交互口径（不各写一套判定，避免同一交互在不同用例里
 * 表现不一致而误判产品缺陷）。
 *
 * 无人值守约定：真实模型回合可能弹问答卡征询参数，按「第一项=推荐项」自动应答；
 * 自由输入题填「按推荐方案执行」；模型额外调用需人工审批的工具（如 pwsh）时，
 * 在等回合收口期间按「允许本次」闭环，避免把审批等待误判成模型回合卡死。
 */
import { expect, type Locator, type Page } from '@playwright/test'
import { waitForWithRateLimitRetry } from './real-model.js'
import { expandChatProcess } from './chat-process'

/** 打开全局助手面板（列表页右下角 fab；已开即幂等） */
export async function openGlobalPanel(page: Page): Promise<Locator> {
  const panel = page.locator('.ga-panel')
  if (!(await panel.isVisible().catch(() => false))) {
    await page.locator('.ga-fab').click()
  }
  await expect(panel).toBeVisible({ timeout: 20_000 })
  return panel
}

/** 面板内发送一条消息 */
export async function sendMessage(panel: Locator, text: string): Promise<void> {
  const textarea = panel.locator('.chat-textarea textarea')
  await expect(textarea).toBeVisible({ timeout: 20_000 })
  await textarea.fill(text)
  await panel.getByRole('button', { name: '发送' }).click()
}

/**
 * 真实模型回合可能用问答卡征询（创建参数、执行方式等）。e2e 是无人值守，
 * 按「第一项=推荐项」自动作答；自由输入题填「按推荐方案执行」。
 * 返回本轮作答的卡数（0 = 当前没有卡）。
 */
export async function answerQuestionCardsIfAny(page: Page): Promise<number> {
  let answered = 0
  for (let round = 0; round < 12; round += 1) {
    const card = page.locator('[data-testid="question-card"]').first()
    if (!(await card.isVisible().catch(() => false))) break
    const item = card.locator('.qcard-item').first()
    const option = item.locator('.qcard-option').first()
    if (await option.count()) {
      const input = option.locator('input')
      if (!(await input.isChecked().catch(() => false))) {
        await option.click({ timeout: 10_000 }).catch(() => undefined)
      }
    } else {
      await item.locator('.qcard-field-input').fill('按推荐方案执行')
    }
    const submit = card.locator('[data-testid="question-submit"]')
    if (await submit.isEnabled().catch(() => false)) {
      await submit.click({ timeout: 10_000 }).catch(() => undefined)
      await card.waitFor({ state: 'detached', timeout: 500 }).catch(() => undefined)
    }
    if (await card.count() === 0) {
      answered += 1
      continue
    }
    await page.waitForTimeout(50)
  }
  return answered
}

/** 等目标行出现（期间持续应答问答卡；真实模型限流由 waitForWithRateLimitRetry 兜底重试） */
export async function waitForRowWithQuestions(target: Locator, panel: Locator, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await answerQuestionCardsIfAny(panel.page())
    if (await target.first().isVisible().catch(() => false)) return
    // Harness 标准模式：过程组正文初始收起，整轮完成后过程折叠；等待工具行期间自动展开
    await expandChatProcess(panel)
    if (await target.first().isVisible().catch(() => false)) return
    const hint = panel.locator('.error-hint').last()
    if (await hint.count() > 0) {
      await waitForWithRateLimitRetry(target, panel, { timeoutMs: deadline - Date.now() })
      return
    }
    await panel.page().waitForTimeout(1_000)
  }
  throw new Error(`等待目标行超时（${timeoutMs}ms）：${await target.count()} 个匹配`
    + `｜面板最近回复：${((await panel.locator('.chat-message.assistant').last().innerText().catch(() => '')) ?? '').slice(0, 300)}`)
}

/** 等整轮收口：处理待作答问答卡与工具审批卡，直到 abort 钮消失 */
export async function waitTurnIdle(panel: Locator, timeoutMs = 300_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await answerQuestionCardsIfAny(panel.page())
    const approval = panel.page().locator('[data-testid="approval-card"]').first()
    if (await approval.isVisible().catch(() => false)) {
      await approval.getByTestId('approval-allow').click().catch(() => undefined)
      await approval.waitFor({ state: 'detached', timeout: 30_000 }).catch(() => undefined)
      continue
    }
    if (await panel.locator('.abort-btn').count() === 0) return
    await panel.page().waitForTimeout(500)
  }
  throw new Error('模型回合在预算内未收口（abort 钮仍在）')
}

/**
 * 确认一张全局变更卡并等它落到终态。
 *
 * 终态口径 = 状态徽标为「已完成」或「失败」（「已放弃」是用户主动放弃，不算执行完成）。
 * 执行器是异步的（建书后置任务、工作流运行都可能长耗时），故这里等到终态徽标出现为止。
 *
 * 定位口径：按卡片的 action id 定位（`data-action-id`）——终态卡收成单行回执后预览行不再
 * 渲染，按文案定位会失效（文案在展开后才可见）。
 */
export async function confirmActionCard(card: Locator, timeoutMs = 600_000): Promise<Locator> {
  const actionId = await card.getAttribute('data-action-id')
  await expect(card.getByRole('button', { name: '确认执行' })).toBeEnabled({ timeout: 30_000 })
  await card.getByRole('button', { name: '确认执行' }).click()
  const settled = actionId
    ? card.page().locator(`[data-action-id="${actionId}"]`)
    : card
  await expect(settled.locator('.action-card-status')).toHaveText(/已完成|失败/, { timeout: timeoutMs })
  return settled
}

/**
 * 展开终态卡（收成单行回执后预览与结果都在展开体里）：返回结果文本。
 *
 * 终态卡的单行只给一句摘要，回执全文与预览清单在展开体——断言执行结果要读的是全文。
 */
export async function readSettledResult(settled: Locator): Promise<string> {
  const body = settled.locator('.settled-body')
  if (!(await body.isVisible().catch(() => false))) {
    await settled.locator('.settled-row').click()
    await expect(body).toBeVisible({ timeout: 10_000 })
  }
  return ((await settled.locator('.action-card-result').textContent().catch(() => '')) ?? '').trim()
}

/** 展开技能树目录节点（n-tree expand-on-click；展开动作在重渲染竞态下可能丢一次，最多重试三次） */
export async function expandTreeDir(tree: Locator, dirKey: string, childKey: string): Promise<void> {
  const dir = tree.locator(`[data-key="${dirKey}"]`)
  const child = tree.locator(`[data-key="${childKey}"]`)
  await expect(dir).toBeVisible({ timeout: 20_000 })
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (await child.isVisible().catch(() => false)) return
    await dir.click()
    await tree.page().waitForTimeout(300)
  }
  await expect(child).toBeVisible({ timeout: 20_000 })
}
