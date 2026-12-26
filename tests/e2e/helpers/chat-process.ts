/**
 * DeepSeek Harness ui-chat 过程披露测试辅助：
 * 桌面端 standard 策略下，运行中过程组正文初始收起；整轮正常完成后过程折叠进
 * 顶部「已完成 / 已完成，用时 X」控件。需要断言工具行/思考行可见的用例先展开这两层。
 */
import { expect, type Locator } from '@playwright/test'

/** 展开作用域内所有已收起的整轮过程控件与过程组（幂等；点击失败静默跳过）。 */
export async function expandChatProcess(scope: Locator): Promise<void> {
  for (let guard = 0; guard < 50; guard++) {
    const turn = scope.locator('.turn-process[aria-expanded="false"]:not([disabled])').last()
    if ((await turn.count().catch(() => 0)) === 0) break
    const clicked = await turn.click({ timeout: 2_000 }).then(() => true).catch(() => false)
    if (!clicked) break
    // 点击后等 Vue 把 aria-expanded 落回 DOM，避免下一轮 count 仍命中旧状态而再次点击把过程收起
    await expect(turn).toHaveAttribute('aria-expanded', 'true', { timeout: 2_000 }).catch(() => undefined)
  }
  for (let guard = 0; guard < 200; guard++) {
    const group = scope.locator('.process-group-header[aria-expanded="false"]').last()
    if ((await group.count().catch(() => 0)) === 0) break
    const clicked = await group.click({ timeout: 2_000 }).then(() => true).catch(() => false)
    if (!clicked) break
    await expect(group).toHaveAttribute('aria-expanded', 'true', { timeout: 2_000 }).catch(() => undefined)
  }
}

/** 轮询展开过程披露直到目标行可见（用于流式过程中稍后才出现的工具/思考行）。 */
export async function waitForProcessRowVisible(target: Locator, scope: Locator, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await target.first().isVisible().catch(() => false)) return
    await expandChatProcess(scope)
    if (await target.first().isVisible().catch(() => false)) return
    await new Promise(resolve => setTimeout(resolve, 300))
  }
  await expandChatProcess(scope)
  await expect(target.first()).toBeVisible({ timeout: 2_000 })
}
