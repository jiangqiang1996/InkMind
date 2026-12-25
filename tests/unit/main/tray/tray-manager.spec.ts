/**
 * 系统托盘（src/main/tray/tray-manager.ts）单测。
 *
 * 覆盖：
 * - syncTrayFeature 按意图收敛：关闭不建托盘；开启创建（tooltip/菜单/点击回调/派生位）且幂等；
 *   关闭销毁图标并清派生位；settings 读取失败按关闭处理不抛出；Tray 构造失败 fail-safe
 * - 右键菜单：「打开主界面」走 windowManager.restoreListWindow；「退出」置退出位 + app.quit()
 * - 托盘左键点击还原列表窗（还原 Promise 拒绝被吞掉只留痕，不冒泡）
 * - initTrayFeature 订阅 settings 托盘段：写盘广播驱动托盘热创建/热销毁
 * - shutdownTrayFeature：销毁 + 摘除订阅（之后写盘不再创建）
 *
 * runtime-settings 为真实实现（真实临时工作空间的 settings.yaml 读写），托盘段读写随本 spec 覆盖。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

interface TrayInstance {
  icon: unknown
  tooltip: string
  menu: { template: Array<Record<string, unknown>> } | null
  clickHandler: (() => void) | null
  destroyed: boolean
}

const { trayInstances, mockAppQuit, failNextTrayCreate } = vi.hoisted(() => ({
  trayInstances: [] as TrayInstance[],
  mockAppQuit: vi.fn(),
  failNextTrayCreate: { value: false },
}))

vi.mock('electron', () => ({
  app: { quit: mockAppQuit },
  Menu: { buildFromTemplate: (template: unknown) => ({ template }) },
  nativeImage: { createEmpty: () => ({ empty: true }) },
  Tray: class {
    icon: unknown
    tooltip = ''
    menu: { template: Array<Record<string, unknown>> } | null = null
    clickHandler: (() => void) | null = null
    destroyed = false
    constructor(icon: unknown) {
      if (failNextTrayCreate.value) {
        failNextTrayCreate.value = false
        throw new Error('托盘资源不可用')
      }
      this.icon = icon
      trayInstances.push(this)
    }
    setToolTip(tooltip: string): void { this.tooltip = tooltip }
    setContextMenu(menu: { template: Array<Record<string, unknown>> }): void { this.menu = menu }
    on(event: string, handler: () => void): void {
      if (event === 'click') this.clickHandler = handler
    }
    destroy(): void { this.destroyed = true }
  },
}))

const { mockGetWorkspaceRoot } = vi.hoisted(() => ({ mockGetWorkspaceRoot: vi.fn() }))
vi.mock('../../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot,
}))

// Import after mocks
import { C } from '../../../../src/shared/app-config.js'
import { initTrayFeature, syncTrayFeature, shutdownTrayFeature } from '../../../../src/main/tray/tray-manager.js'
import { saveTraySettings, getTraySettings } from '../../../../src/main/settings/runtime-settings.js'
import {
  isAppQuitting,
  isTrayCloseToTray,
  resetLifecycleStateForTests,
} from '../../../../src/main/lifecycle-state.js'
import type { WindowManager } from '../../../../src/main/window-manager.js'

function makeWindowManager(): WindowManager & { restoreListWindow: ReturnType<typeof vi.fn> } {
  return {
    restoreListWindow: vi.fn(async () => ({})),
  } as unknown as WindowManager & { restoreListWindow: ReturnType<typeof vi.fn> }
}

async function flushAsync(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0))
}

let workspaceRoot = ''

beforeEach(async () => {
  resetLifecycleStateForTests()
  trayInstances.length = 0
  mockAppQuit.mockClear()
  workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-tray-spec-'))
  mockGetWorkspaceRoot.mockResolvedValue(workspaceRoot)
})

afterEach(async () => {
  shutdownTrayFeature()
  resetLifecycleStateForTests()
  mockGetWorkspaceRoot.mockReset()
  if (workspaceRoot) await rm(workspaceRoot, { recursive: true, force: true }).catch(() => undefined)
})

describe('syncTrayFeature', () => {
  it('意图缺省关闭：不建托盘、派生位关闭、settings.yaml 无托盘段', async () => {
    await syncTrayFeature()
    expect(trayInstances).toHaveLength(0)
    expect(isTrayCloseToTray()).toBe(false)
    expect(await getTraySettings()).toEqual({ enabled: false })
  })

  it('意图开启：创建托盘（tooltip=应用名、菜单含两项、点击回调挂上）且派生位开启', async () => {
    await saveTraySettings({ enabled: true })
    await syncTrayFeature()
    expect(trayInstances).toHaveLength(1)
    const tray = trayInstances[0]
    expect(tray.icon).toBeTruthy()
    expect(tray.tooltip).toBe(C().app.name)
    expect(tray.menu?.template[0].label).toBe(C().tray.ui.menuShow)
    expect(tray.menu?.template[1]).toEqual({ type: 'separator' })
    expect(tray.menu?.template[2].label).toBe(C().tray.ui.menuQuit)
    expect(typeof tray.clickHandler).toBe('function')
    expect(isTrayCloseToTray()).toBe(true)
  })

  it('重复同步不重复创建（按当前态判重）', async () => {
    await saveTraySettings({ enabled: true })
    await syncTrayFeature()
    await syncTrayFeature()
    expect(trayInstances).toHaveLength(1)
  })

  it('意图关闭：销毁既有托盘并清派生位', async () => {
    await saveTraySettings({ enabled: true })
    await syncTrayFeature()
    await saveTraySettings({ enabled: false })
    await syncTrayFeature()
    expect(trayInstances[0].destroyed).toBe(true)
    expect(isTrayCloseToTray()).toBe(false)
  })

  it('关闭态重复同步不追加销毁（destroyTray 幂等）', async () => {
    await syncTrayFeature()
    await syncTrayFeature()
    expect(trayInstances).toHaveLength(0)
  })

  it('settings 读取失败按关闭处理：不抛出、不建托盘', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)
    await expect(syncTrayFeature()).resolves.toBeUndefined()
    expect(trayInstances).toHaveLength(0)
    expect(isTrayCloseToTray()).toBe(false)
  })

  it('Tray 构造失败 fail-safe：不冒泡、收窗拦截保持关闭（无图标不得把窗口藏进托盘）', async () => {
    await saveTraySettings({ enabled: true })
    failNextTrayCreate.value = true
    await expect(syncTrayFeature()).resolves.toBeUndefined()
    expect(trayInstances).toHaveLength(0)
    expect(isTrayCloseToTray()).toBe(false)
    // 下次同步可重试创建；成功后收窗拦截才开启
    failNextTrayCreate.value = false
    await syncTrayFeature()
    expect(trayInstances).toHaveLength(1)
    expect(isTrayCloseToTray()).toBe(true)
  })
})

describe('托盘菜单与点击', () => {
  it('「打开主界面」走 windowManager.restoreListWindow', async () => {
    const wm = makeWindowManager()
    initTrayFeature(wm)
    await saveTraySettings({ enabled: true })
    await vi.waitFor(() => expect(trayInstances).toHaveLength(1))
    const show = trayInstances[0].menu?.template[0] as { label: string; click: () => void }
    show.click()
    expect(wm.restoreListWindow).toHaveBeenCalledTimes(1)
  })

  it('「退出」调用 app.quit()，macOS 在未保存检查通过前不置退出位', async () => {
    const wm = makeWindowManager()
    initTrayFeature(wm)
    await saveTraySettings({ enabled: true })
    await vi.waitFor(() => expect(trayInstances).toHaveLength(1))
    const quit = trayInstances[0].menu?.template[2] as { label: string; click: () => void }
    quit.click()
    expect(isAppQuitting()).toBe(process.platform !== 'darwin')
    expect(mockAppQuit).toHaveBeenCalledTimes(1)
  })

  it('托盘左键点击还原列表窗；还原失败被吞掉（托盘交互无渲染层可弹错）', async () => {
    const wm = makeWindowManager()
    wm.restoreListWindow.mockRejectedValueOnce(new Error('窗口已销毁'))
    initTrayFeature(wm)
    await saveTraySettings({ enabled: true })
    await vi.waitFor(() => expect(trayInstances).toHaveLength(1))
    trayInstances[0].clickHandler?.()
    await flushAsync()
    expect(wm.restoreListWindow).toHaveBeenCalledTimes(1)
    // 失败后托盘仍存活（后续点击可重试）
    expect(trayInstances[0].destroyed).toBe(false)
  })

  it('窗口管理器已摘除（退出收口后）：点击还原为 no-op，不抛出', async () => {
    const wm = makeWindowManager()
    initTrayFeature(wm)
    await saveTraySettings({ enabled: true })
    await vi.waitFor(() => expect(trayInstances).toHaveLength(1))
    shutdownTrayFeature()
    expect(() => trayInstances[0].clickHandler?.()).not.toThrow()
    expect(wm.restoreListWindow).not.toHaveBeenCalled()
  })
})

describe('initTrayFeature / shutdownTrayFeature', () => {
  it('订阅托盘段变更：写盘广播驱动托盘热创建与热销毁', async () => {
    const wm = makeWindowManager()
    initTrayFeature(wm)
    await saveTraySettings({ enabled: true })
    await vi.waitFor(() => expect(trayInstances).toHaveLength(1))
    await saveTraySettings({ enabled: false })
    await vi.waitFor(() => expect(trayInstances[0].destroyed).toBe(true))
  })

  it('并发收敛串行落定：后一次读取在前一次应用之后，最终态为最后一次写入', async () => {
    const wm = makeWindowManager()
    initTrayFeature(wm)
    await saveTraySettings({ enabled: true })
    await saveTraySettings({ enabled: false })
    await saveTraySettings({ enabled: true })
    await vi.waitFor(() => expect(trayInstances.filter(tray => !tray.destroyed)).toHaveLength(1))
    const live = trayInstances.filter(tray => !tray.destroyed)
    expect(live).toHaveLength(1)
    expect(isTrayCloseToTray()).toBe(true)
  })

  it('shutdown 后在途读盘返回不再重建托盘（旧代际同步作废）', async () => {
    let releaseRoot!: (value: string) => void
    const pendingRoot = new Promise<string>(resolve => { releaseRoot = resolve })
    mockGetWorkspaceRoot.mockReturnValueOnce(pendingRoot)
    const pending = syncTrayFeature()
    shutdownTrayFeature()
    releaseRoot(workspaceRoot)
    await pending
    expect(trayInstances.filter(tray => !tray.destroyed)).toHaveLength(0)
    expect(isTrayCloseToTray()).toBe(false)
  })

  it('shutdownTrayFeature：销毁托盘 + 摘除订阅（此后写盘不再创建）+ 清派生位', async () => {
    const wm = makeWindowManager()
    initTrayFeature(wm)
    await saveTraySettings({ enabled: true })
    await vi.waitFor(() => expect(trayInstances).toHaveLength(1))
    shutdownTrayFeature()
    expect(trayInstances[0].destroyed).toBe(true)
    expect(isTrayCloseToTray()).toBe(false)
    await saveTraySettings({ enabled: true })
    await flushAsync()
    expect(trayInstances.filter(tray => !tray.destroyed)).toHaveLength(0)
  })

  it('重复 initTrayFeature 不叠加 settings 订阅：shutdown 后写盘不再驱动创建', async () => {
    const wm = makeWindowManager()
    initTrayFeature(wm)
    initTrayFeature(wm)
    await saveTraySettings({ enabled: true })
    await vi.waitFor(() => expect(trayInstances).toHaveLength(1))
    shutdownTrayFeature()
    // 若订阅被叠加登记，shutdown 只摘一份、这份写盘仍会驱动创建 → 用例报红
    await saveTraySettings({ enabled: true })
    await flushAsync()
    expect(trayInstances.filter(tray => !tray.destroyed)).toHaveLength(0)
  })
})

describe('runtime-settings 托盘段（真实 settings.yaml 读写随本 spec 覆盖）', () => {
  it('形状非法按出厂缺省处理：enabled 非布尔时读取回落关闭', async () => {
    // 直接写一份非法 YAML 段：saveTraySettings 只写布尔，这里绕过写通道手工落盘
    const { writeFile, mkdir } = await import('node:fs/promises')
    await mkdir(join(workspaceRoot, '.inkmind'), { recursive: true })
    await writeFile(join(workspaceRoot, '.inkmind', 'settings.yaml'), `${C().tray.settingsNamespace}:\n  enabled: "yes"\n`, 'utf-8')
    expect(await getTraySettings()).toEqual({ enabled: C().tray.defaultEnabled })
  })
})
