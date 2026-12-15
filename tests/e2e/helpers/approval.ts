/**
 * E2E 审批卡帮助器：默认 workspace-write 档下，manualToolNames（run_skill_script 等）
 * 会先弹一次性审批卡。真实模型用例若只等工具行终态，会把「等用户批准」误判成工具卡死。
 * 这里在限定时间内等卡出现并点「允许本次」；未出现（例如用例已切到全权限档）返回 false。
 */
import { expect, type Locator } from '@playwright/test'

export async function allowApprovalIfAsked(scope: Locator, timeout = 180_000): Promise<boolean> {
  const card = scope.locator('[data-testid="approval-card"]').first()
  const appeared = await card
    .waitFor({ state: 'visible', timeout })
    .then(() => true)
    .catch(() => false)
  if (!appeared) return false
  await card.getByTestId('approval-allow').click()
  // 点击后卡片应由审批应答回执移除；超时说明审批链路没有闭环，交给用例失败暴露
  await expect(card).toHaveCount(0, { timeout: 30_000 })
  return true
}
