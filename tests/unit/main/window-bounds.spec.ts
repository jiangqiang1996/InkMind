/**
 * 窗口位置/大小记忆单元测试（src/main/ipc/window-bounds.ts）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp } from 'node:fs/promises'
import { readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow } from 'electron'
import { rmWithRetry } from '../../helpers/cleanup'

const mockApp = vi.hoisted(() => ({ getPath: vi.fn() }))
const mockScreen = vi.hoisted(() => ({
  getAllDisplays: vi.fn().mockReturnValue([{ bounds: { x: 0, y: 0, width: 1920, height: 1080 } }]),
  getPrimaryDisplay: vi.fn().mockReturnValue({ bounds: { x: 0, y: 0, width: 1920, height: 1080 } }),
}))

vi.mock('electron', () => ({
  screen: mockScreen,
  BrowserWindow: class {},
  app: mockApp,
}))

vi.mock('../../../src/main/fs/workspace-init', () => ({
  getAppConfigDir: () => mockApp.getPath('userData'),
}))

import { loadBounds, saveBounds, applyBounds, captureBounds, fitMacWindow } from '../../../src/main/ipc/window-bounds.js'

let workDir: string

beforeEach(async () => {
  // 重置显示器配置：避免前序用例覆写 mockReturnValue 造成执行顺序耦合
  mockScreen.getAllDisplays.mockReturnValue([{ bounds: { x: 0, y: 0, width: 1920, height: 1080 } }])
  mockScreen.getPrimaryDisplay.mockReturnValue({ bounds: { x: 0, y: 0, width: 1920, height: 1080 } })
  workDir = await mkdtemp(join(tmpdir(), 'inkmind-bounds-'))
  mockApp.getPath.mockReturnValue(workDir)
})

afterEach(async () => {
  await rmWithRetry(workDir)
})

/** applyBounds 的最小窗口桩 */
function createFakeWindow() {
  return { setBounds: vi.fn(), center: vi.fn(), maximize: vi.fn() } as unknown as BrowserWindow
}

/** captureBounds 的最小窗口桩（getNormalBounds + isMaximized） */
function createCapturableWindow(normalBounds: { x: number; y: number; width: number; height: number }, maximized: boolean) {
  return { getNormalBounds: vi.fn(() => normalBounds), isMaximized: vi.fn(() => maximized) } as unknown as BrowserWindow
}

/** 直读持久化文件（文件不存在时抛错，供「拒绝保存不落盘」断言） */
function loadBoundsFile(): unknown {
  return JSON.parse(readFileSync(join(workDir, 'window-bounds.json'), 'utf-8'))
}

/** 直写持久化文件（注入损坏数据，绕过 saveBounds 的入参校验） */
function writeBoundsFile(content: unknown): void {
  writeFileSync(join(workDir, 'window-bounds.json'), JSON.stringify(content), 'utf-8')
}

describe('loadBounds / saveBounds（按窗口类别分键）', () => {
  it('未保存时返回 null', async () => {
    expect(await loadBounds('list')).toBeNull()
  })

  it('保存后可读回，类别互不串扰', async () => {
    const bounds = { x: 10, y: 20, width: 800, height: 600 }
    await saveBounds('settings', bounds)
    expect(await loadBounds('settings')).toEqual(bounds)
    expect(await loadBounds('list')).toBeNull()
  })
})

describe('applyBounds（屏幕内判定）', () => {
  it('窗口完全在屏幕内 → true', () => {
    const win = createFakeWindow()
    const saved = { x: 100, y: 100, width: 800, height: 600 }
    applyBounds(win, saved)
    expect(win.setBounds).toHaveBeenCalledWith(saved)
    expect(win.center).not.toHaveBeenCalled()
  })

  it('窗口完全在屏幕外 → center', () => {
    mockScreen.getAllDisplays.mockReturnValue([{ bounds: { x: 0, y: 0, width: 1024, height: 768 } }])
    const win = createFakeWindow()
    const saved = { x: 5000, y: 5000, width: 800, height: 600 }
    applyBounds(win, saved)
    expect(win.center).toHaveBeenCalled()
    expect(win.setBounds).not.toHaveBeenCalled()
  })

  it('saved 为 null → center', () => {
    const win = createFakeWindow()
    applyBounds(win, null)
    expect(win.center).toHaveBeenCalled()
    expect(win.setBounds).not.toHaveBeenCalled()
  })

  it('多显示器：窗口在第二个显示器上 → true', () => {
    mockScreen.getAllDisplays.mockReturnValue([
      { bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
      { bounds: { x: 1920, y: 0, width: 1920, height: 1080 } },
    ])
    const win = createFakeWindow()
    const saved = { x: 2000, y: 100, width: 800, height: 600 }
    applyBounds(win, saved)
    expect(win.setBounds).toHaveBeenCalledWith(saved)
    expect(win.center).not.toHaveBeenCalled()
  })

  it('窗口部分重叠但不足 50% → center', () => {
    // 窗口 x=1900、宽 800：与 1920 宽屏幕仅重叠 20px，约 2.5%（20px/800px），不满足 50% 阈值
    mockScreen.getAllDisplays.mockReturnValue([{ bounds: { x: 0, y: 0, width: 1920, height: 1080 } }])
    const win = createFakeWindow()
    const saved = { x: 1900, y: 0, width: 800, height: 600 }
    applyBounds(win, saved)
    expect(win.center).toHaveBeenCalled()
    expect(win.setBounds).not.toHaveBeenCalled()
  })

  it('窗口在某显示器上部分重叠 ≥ 50% → true', () => {
    mockScreen.getAllDisplays.mockReturnValue([
      { bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
      { bounds: { x: 1920, y: 0, width: 1920, height: 1080 } },
    ])
    const win = createFakeWindow()
    const saved = { x: 1800, y: 100, width: 800, height: 600 }
    applyBounds(win, saved)
    expect(win.setBounds).toHaveBeenCalledWith(saved)
    expect(win.center).not.toHaveBeenCalled()
  })
})

describe('applyBounds 非法持久化数据', () => {
  it('invalid persisted bounds centers instead of applying them', () => {
    const win = createFakeWindow()
    applyBounds(win, { x: Number.NaN, y: 0, width: 100, height: 100 })
    expect(win.center).toHaveBeenCalled()
    expect(win.setBounds).not.toHaveBeenCalled()
  })
})

describe('最大化态记忆（captureBounds + applyBounds）', () => {
  it('captureBounds 最大化窗口记 maximized:true 且取还原几何', () => {
    const win = createCapturableWindow({ x: 100, y: 100, width: 900, height: 700 }, true)
    expect(captureBounds(win)).toEqual({ x: 100, y: 100, width: 900, height: 700, maximized: true })
  })

  it('captureBounds 普通窗口记 maximized:false', () => {
    const win = createCapturableWindow({ x: 0, y: 0, width: 900, height: 700 }, false)
    expect(captureBounds(win)).toEqual({ x: 0, y: 0, width: 900, height: 700, maximized: false })
  })

  it('applyBounds 先落几何再 maximize', () => {
    const win = createFakeWindow()
    const saved = { x: 100, y: 100, width: 900, height: 700, maximized: true }
    applyBounds(win, saved)
    expect(win.setBounds).toHaveBeenCalledWith(saved)
    expect(win.maximize).toHaveBeenCalledOnce()
    expect(win.center).not.toHaveBeenCalled()
  })

  it('applyBounds 非最大化不触发 maximize', () => {
    const win = createFakeWindow()
    applyBounds(win, { x: 100, y: 100, width: 900, height: 700 })
    expect(win.maximize).not.toHaveBeenCalled()
  })

  it('最大化标记在屏幕外时不恢复（回落居中）', () => {
    mockScreen.getAllDisplays.mockReturnValue([{ bounds: { x: 0, y: 0, width: 1024, height: 768 } }])
    const win = createFakeWindow()
    applyBounds(win, { x: 5000, y: 5000, width: 900, height: 700, maximized: true })
    expect(win.center).toHaveBeenCalled()
    expect(win.maximize).not.toHaveBeenCalled()
    expect(win.setBounds).not.toHaveBeenCalled()
  })

  it('损坏的 maximized 值被 saveBounds 拒绝（校验先于落盘）', () => {
    expect(() => saveBounds('list', { x: 100, y: 100, width: 900, height: 700, maximized: 'yes' as unknown as boolean }))
      .toThrow('窗口尺寸数据无效')
    expect(() => loadBoundsFile()).toThrow()
  })

  it('最大化标记持久化后可读回', async () => {
    const bounds = { x: 10, y: 20, width: 800, height: 600, maximized: true }
    saveBounds('list', bounds)
    expect(await loadBounds('list')).toEqual(bounds)
  })

  it('持久化数据里 maximized 损坏时 loadBounds 回落 null（下次开窗居中）', async () => {
    writeBoundsFile({ list: { x: 10, y: 20, width: 800, height: 600, maximized: 1 } })
    expect(await loadBounds('list')).toBeNull()
  })
})


describe('macOS 可用工作区', () => {
  it('拔掉外接屏后按小屏的 Dock 和菜单栏重新居中', () => {
    const area = { x: 50, y: 33, width: 1150, height: 700 }
    expect(fitMacWindow({ x: 2200, y: 0, width: 1440, height: 900 }, area, true)).toEqual(area)
  })
  it('保留左侧外接屏的负坐标，把标题栏和右边缘放回屏内', () => {
    expect(fitMacWindow({ x: -1100, y: -70, width: 1280, height: 720 },
      { x: -1920, y: 28, width: 1920, height: 1052 }, false))
      .toEqual({ x: -1280, y: 28, width: 1280, height: 720 })
  })
})
