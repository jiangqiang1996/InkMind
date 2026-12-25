/**
 * 窗口位置/大小记忆补充单元测试（src/main/ipc/window-bounds.ts）
 *
 * 覆盖 window-bounds.spec.ts 未触及的分支：
 * - saveBounds 对非正尺寸入参的拒绝（校验先于落盘）
 * - saveBounds 读-改-写遇到损坏持久化数据（数组/字符串/null）时重置为新格式记录
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../../helpers/cleanup'

const mockApp = vi.hoisted(() => ({ getPath: vi.fn() }))
const mockScreen = vi.hoisted(() => ({
  getAllDisplays: vi.fn().mockReturnValue([{ bounds: { x: 0, y: 0, width: 1920, height: 1080 } }]),
  getPrimaryDisplay: vi.fn().mockReturnValue({ bounds: { x: 0, y: 0, width: 1920, height: 1080 } }),
  getDisplayMatching: vi.fn(),
  getDisplayNearestPoint: vi.fn(),
  getCursorScreenPoint: vi.fn(),
}))

vi.mock('electron', () => ({
  screen: mockScreen,
  BrowserWindow: class {},
  app: mockApp,
}))

vi.mock('../../../src/main/fs/workspace-init', () => ({
  getAppConfigDir: () => mockApp.getPath('userData'),
}))

import { loadBounds, saveBounds, restorePrimaryWindow, fitMacWindow } from '../../../src/main/ipc/window-bounds.js'
import { C } from '../../../src/shared/app-config.js'

const BOUNDS_FILE = 'window-bounds.json'

let workDir: string

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'inkmind-bounds-extra-'))
  mockApp.getPath.mockReturnValue(workDir)
})

afterEach(async () => {
  await rmWithRetry(workDir)
})

function readBoundsFile(): unknown {
  return JSON.parse(readFileSync(join(workDir, BOUNDS_FILE), 'utf-8'))
}

describe('saveBounds 入参校验', () => {
  it('宽度非正时拒绝且不落盘', () => {
    expect(() => saveBounds('list', { x: 0, y: 0, width: 0, height: 100 })).toThrow('窗口尺寸数据无效')
    // 校验先于读-改-写：拒绝的保存不得创建持久化文件
    expect(() => readBoundsFile()).toThrow()
  })
})

describe('saveBounds 读-改-写遇到损坏持久化数据', () => {
  const valid = { x: 10, y: 20, width: 800, height: 600 }

  it.each([
    ['JSON 数组', '[]'],
    ['JSON 字符串', '"str"'],
    ['JSON null', 'null'],
  ])('文件内容为 %s 时重置为仅含本次类别的新记录', async (_label, content) => {
    await writeFile(join(workDir, BOUNDS_FILE), content, 'utf-8')
    saveBounds('novel', valid)
    // 非对象/数组/null 的损坏内容整体丢弃，文件重写为新格式记录
    expect(readBoundsFile()).toEqual({ novel: valid })
    expect(await loadBounds('novel')).toEqual(valid)
  })
})

describe('restorePrimaryWindow 跨平台窗口恢复', () => {
  it('非 macOS：委托 applyBounds（屏内恢复几何，屏外/缺失居中）', () => {
    const win = { setBounds: vi.fn(), center: vi.fn(), maximize: vi.fn() }
    restorePrimaryWindow(win as never, { x: 20, y: 20, width: 800, height: 600 })
    expect(win.setBounds).toHaveBeenCalledWith({ x: 20, y: 20, width: 800, height: 600 })
    expect(win.center).not.toHaveBeenCalled()
    restorePrimaryWindow(win as never, null)
    expect(win.center).toHaveBeenCalledTimes(1)
  })

  it('macOS：截断到可见工作区、无保存值时按最近显示器居中并保留最大化', () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
    const area = { x: 50, y: 33, width: 1150, height: 700 }
    const saved = { x: 100, y: 100, width: 1200, height: 800, maximized: true }
    mockScreen.getAllDisplays.mockReturnValue([{ bounds: area }])
    mockScreen.getDisplayMatching.mockReturnValue({ workArea: area })
    mockScreen.getDisplayNearestPoint.mockReturnValue({ workArea: { x: 0, y: 0, width: 1280, height: 720 } })
    mockScreen.getCursorScreenPoint.mockReturnValue({ x: 0, y: 0 })
    const win = {
      setMinimumSize: vi.fn(),
      setBounds: vi.fn(),
      maximize: vi.fn(),
      getBounds: vi.fn(() => ({ x: 10, y: 10, width: 500, height: 500 })),
    }
    try {
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
      restorePrimaryWindow(win as never, saved)
      expect(win.setMinimumSize).toHaveBeenCalledWith(
        Math.min(C().windows.minWidth, area.width),
        Math.min(C().windows.minHeight, area.height),
      )
      expect(win.setBounds).toHaveBeenCalledWith(area)
      expect(win.maximize).toHaveBeenCalledTimes(1)

      // 无保存值：按最近显示器工作区居中放置当前几何，不触发 maximize
      const nearestArea = { x: 0, y: 0, width: 1280, height: 720 }
      const expectedCentered = fitMacWindow({ x: 10, y: 10, width: 500, height: 500 }, nearestArea, true)
      win.setMinimumSize.mockClear()
      win.setBounds.mockClear()
      restorePrimaryWindow(win as never, null)
      expect(win.setBounds).toHaveBeenCalledWith(expectedCentered)
      expect(win.maximize).toHaveBeenCalledTimes(1)
    } finally {
      if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform)
      else delete (process as { platform?: string }).platform
      mockScreen.getAllDisplays.mockReturnValue([{ bounds: { x: 0, y: 0, width: 1920, height: 1080 } }])
    }
  })
})
