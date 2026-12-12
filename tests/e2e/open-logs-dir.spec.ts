/**
 * open-logs-dir E2E 测试 - 设置页「打开日志目录」闭环契约
 *
 * 覆盖：
 * - settings:open-logs-dir 频道已注册且 window.inkmind.settings.openLogsDir 可用
 * - 目录解析与 logger 写入口径同源：打开的目录 = 工作空间根/logs
 * - UI 按钮点击触发 shell.openPath（主进程桩捕获目标路径，避免真开资源管理器）
 * - openPath 失败软返回：面板 message 区展示错误文案，无 rejection/console error
 *
 * 桩口径同 smoke.spec/list-load-states.spec：app.evaluate 替换 shell.openPath，
 * 原始实现暂存主进程 globalThis，finally 恢复防桩泄漏。
 */
import { test, expect, type Page } from '@playwright/test'
import {
  closeElectronSession,
  getIpcChannels,
  launchElectronSession,
  navigateTo,
  type ElectronSession,
} from './helpers/electron-session'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

test.describe.configure({ mode: 'serial' })
test.setTimeout(120_000)

/** 原始 shell.openPath 在主进程 globalThis 上的暂存键（跨 app.evaluate 调用共享） */
const ORIGINAL_KEY = '__e2eOriginalShellOpenPath'
/** 桩捕获的最近一次 openPath 目标路径（跨 app.evaluate 调用共享） */
const CAPTURED_KEY = '__e2eCapturedOpenPath'

let session: ElectronSession
let settings: Page

/** preload 注入面收窄（本文件只消费 openLogsDir） */
type SettingsWindow = {
  inkmind: {
    settings: {
      openLogsDir(): Promise<{ success: boolean; reason?: string; path?: string }>
    }
  }
}

/** 装桩：捕获目标路径并返回指定结果（'' = 成功；非空串 = 系统错误文案） */
async function stubShellOpenPath(result: string): Promise<void> {
  await session.app.evaluate(({ shell }, { key, capturedKey, res }) => {
    const g = globalThis as unknown as Record<string, unknown>
    // 首装捕获原始实现（??=：重复装桩不覆盖已暂存的原始引用）
    g[key] ??= shell.openPath
    g[capturedKey] = null
    shell.openPath = async (target: string) => {
      g[capturedKey] = target
      return res
    }
  }, { key: ORIGINAL_KEY, capturedKey: CAPTURED_KEY, res: result })
}

/** 恢复原始实现（finally 口径同 smoke.spec：桩泄漏会让后续套件误开真实资源管理器） */
async function restoreShellOpenPath(): Promise<void> {
  await session.app.evaluate(({ shell }, key) => {
    const g = globalThis as unknown as Record<string, unknown>
    const original = g[key]
    if (typeof original === 'function') {
      shell.openPath = original as typeof shell.openPath
      delete g[key]
    }
  }, ORIGINAL_KEY)
}

/** 桩捕获的最近一次 openPath 目标（未捕获为 null） */
async function capturedOpenPath(): Promise<string | null> {
  return session.app.evaluate((_electron, capturedKey) => {
    return ((globalThis as unknown as Record<string, unknown>)[capturedKey] ?? null) as string | null
  }, CAPTURED_KEY)
}

/** 打开设置页（列表窗口内 hash 路由，同 07-settings 口径） */
async function openSettingsPanel(): Promise<void> {
  await navigateTo(session.page, '#/settings')
  await expect(session.page.locator('.settings-view, .settings-layout').first()).toBeVisible({ timeout: 15_000 })
  // workspace 面板是缺省激活面板；显式等待面板根挂载完成
  await expect(session.page.locator('.workspace-panel')).toBeVisible({ timeout: 15_000 })
  settings = session.page
}

test.beforeAll(async () => {
  session = await launchElectronSession('open-logs-dir')
})

test.afterAll(async () => {
  await restoreShellOpenPath().catch(() => undefined)
  await closeElectronSession(session)
})

test('频道已注册且 preload 桥可用', async () => {
  const channels = await getIpcChannels(session.app)
  expect(channels).toContain('settings:open-logs-dir')
  const hasBridge = await session.page.evaluate(() =>
    typeof (window as unknown as SettingsWindow).inkmind?.settings?.openLogsDir === 'function')
  expect(hasBridge).toBe(true)
})

test('openLogsDir 返回工作空间 logs 目录并触发 shell.openPath', async () => {
  const expectedDir = join(session.workspaceRoot, 'logs')
  await stubShellOpenPath('')
  try {
    const result = await session.page.evaluate(async () =>
      await (window as unknown as SettingsWindow).inkmind.settings.openLogsDir())
    expect(result).toEqual({ success: true, path: expectedDir })
    expect(await capturedOpenPath()).toBe(expectedDir)
    // mkdir 保底后目录必然存在（logger 初始化本就创建，双重确认打开目标可达）
    expect(existsSync(expectedDir)).toBe(true)
  } finally {
    await restoreShellOpenPath()
  }
})

test('设置页按钮点击触发打开（UI 闭环）', async () => {
  const expectedDir = join(session.workspaceRoot, 'logs')
  await stubShellOpenPath('')
  try {
    await openSettingsPanel()
    const button = settings.getByRole('button', { name: '打开日志目录' })
    await expect(button).toBeVisible()
    await button.click()
    // 桩捕获即点击链路（按钮 → preload invoke → main handler → shell.openPath）贯通的确定性信号
    await expect.poll(() => capturedOpenPath(), { timeout: 10_000 }).toBe(expectedDir)
    // 成功路径不产生错误提示
    await expect(settings.locator('.workspace-message')).toHaveCount(0)
  } finally {
    await restoreShellOpenPath()
  }
})

test('openPath 失败软返回：面板展示错误文案且无 rejection', async () => {
  const failure = 'The system cannot find the file specified.'
  await stubShellOpenPath(failure)
  try {
    await openSettingsPanel()
    await settings.getByRole('button', { name: '打开日志目录' }).click()
    const message = settings.locator('.workspace-message.error')
    await expect(message).toBeVisible({ timeout: 10_000 })
    await expect(message).toContainText(failure)
    // 软失败契约：API 直调同样返回 success:false + reason，不抛 IPC rejection
    const result = await settings.evaluate(async () =>
      await (window as unknown as SettingsWindow).inkmind.settings.openLogsDir())
    expect(result.success).toBe(false)
    expect(result.reason).toContain(failure)
  } finally {
    await restoreShellOpenPath()
  }
})
