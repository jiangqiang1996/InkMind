import type { Page } from '@playwright/test'

/**
 * 切换代理二次确认框处理（EditorLayout handleSwitchAgent：有历史/在途任务时弹
 * naive-ui 确认框「切换代理」，positiveText 同为「切换代理」）。
 * 无框时零等待开销（waitFor 短超时兜底），供各 spec 自有 selectAgent 复用。
 */
export async function dismissAgentSwitchConfirm(ws: Page, timeoutMs = 1500): Promise<boolean> {
  const dialog = ws.locator('.n-dialog').filter({ hasText: '切换代理' })
  try {
    await dialog.waitFor({ state: 'visible', timeout: timeoutMs })
  } catch {
    return false
  }
  await dialog.getByRole('button', { name: '切换代理', exact: true }).click()
  await dialog.waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => undefined)
  return true
}
