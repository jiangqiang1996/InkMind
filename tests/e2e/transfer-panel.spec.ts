/**
 * 备份与迁移面板（TransferPanel.vue）E2E 交互测试。
 *
 * 覆盖 UI 交互链路（fs/transfer.ts 的 zip 打包/解包正确性由 integration/transfer.spec.ts
 * 在真实文件系统覆盖，本文件钉 UI 契约）：
 *   X1 导出：mock 主进程保存对话框 → 点击导出 → zip 落盘 + 成功消息展示。
 *   X2 导出取消：对话框 canceled → 静默清场（无消息、无错误提示）。
 *   X3 导入确认门：点击导入先弹覆盖确认对话框；取消 → 无文件选择对话框被调用、无消息。
 *   X4 导入：确认后 mock 打开对话框指向 X1 导出包 → 成功消息含写入文件数。
 *   X5 面板渲染：两张卡片（导出/导入）与按钮 testid 齐备、按钮互斥禁用契约可达。
 */
import { test, expect, type Page } from '@playwright/test'
import { launchElectronSession, closeElectronSession, navigateTo, type ElectronSession } from './helpers/electron-session'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../helpers/cleanup'

test.describe.configure({ mode: 'serial' })
test.setTimeout(60_000)

let session: ElectronSession
let settings: Page
let exportDir: string

/** mock 主进程 dialog（smoke.spec 同款模式）：保存/打开对话框返回测试指定路径 */
async function mockDialogs(savePath: string | null, openPaths: string[]): Promise<void> {
  await session.app.evaluate(({ dialog }, args) => {
    const d = dialog as unknown as Record<string, unknown>
    d.__origSave ??= dialog.showSaveDialog
    d.__origOpen ??= dialog.showOpenDialog
    dialog.showSaveDialog = (async () => args.savePath
      ? { canceled: false, filePath: args.savePath }
      : { canceled: true, filePath: '' }) as typeof dialog.showSaveDialog
    dialog.showOpenDialog = (async () => args.openPaths.length
      ? { canceled: false, filePaths: args.openPaths }
      : { canceled: true, filePaths: [] }) as typeof dialog.showOpenDialog
  }, { savePath, openPaths })
}

async function restoreDialogs(): Promise<void> {
  await session.app.evaluate(({ dialog }) => {
    const d = dialog as unknown as Record<string, unknown>
    if (d.__origSave) { dialog.showSaveDialog = d.__origSave as typeof dialog.showSaveDialog; delete d.__origSave }
    if (d.__origOpen) { dialog.showOpenDialog = d.__origOpen as typeof dialog.showOpenDialog; delete d.__origOpen }
  })
}

test.beforeAll(async () => {
  session = await launchElectronSession('transfer-panel')
  exportDir = await mkdtemp(join(tmpdir(), 'inkmind-transfer-e2e-'))
  settings = session.page
  await navigateTo(settings, '#/settings')
  await expect(settings.locator('.settings-layout')).toBeVisible({ timeout: 10_000 })
  await settings.locator('.settings-nav').getByText('备份与迁移', { exact: true }).first().click()
  await expect(settings.locator('.transfer-panel')).toBeVisible({ timeout: 10_000 })
})

test.afterAll(async () => {
  try {
    await restoreDialogs().catch(() => undefined)
    await closeElectronSession(session)
  } finally {
    // 无论会话关闭成败都回收导出临时目录：rmWithRetry 对 Windows EBUSY 退避重试，末次失败仅告警泄漏路径不掩盖用例结果
    if (exportDir) {
      await rmWithRetry(exportDir).catch(err => console.warn('[e2e] 导出临时目录清理失败，路径泄漏待人工清理:', exportDir, err))
    }
  }
})

test('X5: 面板渲染——导出/导入/恢复出厂三卡片与按钮齐备', async () => {
  await expect(settings.locator('.transfer-card')).toHaveCount(3)
  await expect(settings.locator('[data-testid="settings-export-btn"]')).toBeEnabled()
  await expect(settings.locator('[data-testid="settings-import-btn"]')).toBeEnabled()
  await expect(settings.locator('[data-testid="settings-factory-reset-btn"]')).toBeEnabled()
  // 面板说明含关键契约（API Key 不随包迁移；恢复出厂不动小说产物）
  await expect(settings.locator('.transfer-panel')).toContainText('API Key')
  await expect(settings.locator('.transfer-card-danger')).toContainText('小说与全部创作产物不受影响')
})

test('X1: 导出设置——zip 落盘且成功消息展示', async () => {
  const zipPath = join(exportDir, 'settings-export.zip')
  await mockDialogs(zipPath, [])
  await settings.locator('[data-testid="settings-export-btn"]').click()
  const message = settings.locator('.transfer-message')
  await expect(message).toBeVisible({ timeout: 15_000 })
  await expect(message).toHaveClass(/success/)
  await expect(message).toContainText(zipPath)
  expect(existsSync(zipPath), '导出 zip 未落盘').toBe(true)
})

test('X2: 导出取消——静默清场无消息', async () => {
  await mockDialogs(null, [])
  await settings.locator('[data-testid="settings-export-btn"]').click()
  // 取消分支：message 置空后不再写入 → 消息节点整体消失（v-if）
  await expect(settings.locator('.transfer-message')).toHaveCount(0, { timeout: 5_000 })
  // 导出结束后按钮恢复可用（exporting 状态复位）
  await expect(settings.locator('[data-testid="settings-export-btn"]')).toBeEnabled()
})

test('X3: 导入确认门——取消确认不触碰文件对话框', async () => {
  await mockDialogs(null, [])
  await settings.locator('[data-testid="settings-import-btn"]').click()
  const dialog = settings.locator('.n-dialog').filter({ hasText: '确认导入设置' })
  await expect(dialog).toBeVisible({ timeout: 10_000 })
  await expect(dialog).toContainText('覆盖')
  await dialog.getByRole('button', { name: '取消' }).click()
  await expect(dialog).toBeHidden({ timeout: 5_000 })
  // 取消后无消息、无导入进行痕迹
  await expect(settings.locator('.transfer-message')).toHaveCount(0)
  await expect(settings.locator('[data-testid="settings-import-btn"]')).toBeEnabled()
})

test('X4: 导入设置——确认后成功消息含写入文件数', async () => {
  const zipPath = join(exportDir, 'settings-export.zip')
  expect(existsSync(zipPath), '前置：X1 导出包必须存在').toBe(true)
  await mockDialogs(null, [zipPath])
  await settings.locator('[data-testid="settings-import-btn"]').click()
  const dialog = settings.locator('.n-dialog').filter({ hasText: '确认导入设置' })
  await expect(dialog).toBeVisible({ timeout: 10_000 })
  await dialog.getByRole('button', { name: '选择导出包' }).click()
  const message = settings.locator('.transfer-message')
  await expect(message).toBeVisible({ timeout: 20_000 })
  await expect(message).toHaveClass(/success/)
  // 消息含写入文件计数（importSettingsArchive 返回 fileCount > 0：出厂种子 + 配置全量在包内）
  await expect(message).toContainText(/导入完成（写入 \d+ 个文件）/)
})
