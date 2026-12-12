/**
 * 托盘设置面板 e2e（离线；不依赖模型与网络）。
 *
 * 覆盖：设置页「通用 → 托盘」面板的开关往返——意图落盘 settings.yaml 托盘段（磁盘为独立信息源），
 * 读回一致；面板文案读出厂真源。托盘图标为 OS 级 UI，Playwright 无法操作系统托盘，
 * 托盘创建/菜单/点击行为由单测（tray-manager.spec）钉住。
 */
import { test, expect, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { closeElectronSession, launchElectronSession, type ElectronSession } from './helpers/electron-session'
import { readFactoryJson } from './fixtures/factory-json'

test.describe.configure({ mode: 'serial' })
test.setTimeout(300_000)

let session: ElectronSession
let settings: Page

async function openSettingsWindow(): Promise<Page> {
  if (settings && !settings.isClosed()) return settings
  const opened = session.app.waitForEvent('window', { timeout: 30_000 })
  await session.page.locator('[data-testid="settings-btn"]').first().click()
  settings = await opened
  await expect(settings.locator('.settings-layout')).toBeVisible({ timeout: 30_000 })
  return settings
}

/** 切面板：先滚进视口再点，目标面板根节点出现为切换完成信号 */
async function gotoPanel(label: string, panelSelector: string): Promise<void> {
  await settings.bringToFront()
  const item = settings.locator('.settings-nav-item').filter({ hasText: label })
  await item.scrollIntoViewIfNeeded()
  await item.click()
  await expect(settings.locator(panelSelector)).toBeVisible({ timeout: 20_000 })
}

/** 读 settings.yaml 托盘段的 enabled（文件缺失/段缺失都视为未配置） */
async function readTrayEnabled(): Promise<boolean | undefined> {
  const factory = await readFactoryJson<{ tray: { settingsNamespace: string } }>('constants.json')
  let doc: Record<string, unknown>
  try {
    doc = parseYaml(await readFile(join(session.workspaceRoot, '.inkmind', 'settings.yaml'), 'utf-8')) as Record<string, unknown>
  } catch {
    return undefined
  }
  const section = doc[factory.tray.settingsNamespace] as { enabled?: unknown } | undefined
  return typeof section?.enabled === 'boolean' ? section.enabled : undefined
}

test.beforeAll(async () => {
  session = await launchElectronSession('settings-tray')
  await openSettingsWindow()
  await gotoPanel('托盘', '.tray-panel')
})

test.afterAll(async () => {
  await closeElectronSession(session)
})

test('T1 打开面板：开关加载工作空间意图（缺省关闭且可用，不留在禁用态）', async () => {
  const panel = settings.locator('.tray-panel')
  const switchLocator = panel.locator('[data-testid="tray-close-switch"]')
  await expect(switchLocator).toBeVisible({ timeout: 15_000 })
  // 意图读取完成前开关禁用（null）；读取完成后可用——缺省关闭
  await expect(switchLocator).not.toBeDisabled({ timeout: 15_000 })
  expect(await readTrayEnabled()).toBeUndefined()
})

test('T2 开启：开关即写 settings.yaml 托盘段（enabled: true）', async () => {
  const switchLocator = settings.locator('[data-testid="tray-close-switch"]')
  await switchLocator.click()
  await expect(switchLocator).toHaveClass(/n-switch--active/, { timeout: 15_000 })
  await expect.poll(readTrayEnabled, { timeout: 15_000 }).toBe(true)
})

test('T3 关闭：回到关闭态且磁盘 enabled: false', async () => {
  const switchLocator = settings.locator('[data-testid="tray-close-switch"]')
  await switchLocator.click()
  await expect(switchLocator).not.toHaveClass(/n-switch--active/, { timeout: 15_000 })
  await expect.poll(readTrayEnabled, { timeout: 15_000 }).toBe(false)
})

test('T4 面板文案读出厂真源（改文案只动 constants）', async () => {
  const trayUi = (await readFactoryJson<{ tray: { ui: Record<string, string> } }>('constants.json')).tray.ui
  const panel = settings.locator('.tray-panel')
  await expect(panel).toContainText(trayUi.closeToTrayLabel)
  await expect(panel).toContainText(trayUi.closeToTrayHint)
})
