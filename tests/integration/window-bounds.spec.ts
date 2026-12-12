/**
 * 窗口边界集成测试
 *
 * 测试 isBoundsOnScreen、applyBounds 的完整行为：
 * - 多显示器检测
 * - 窗口在屏幕内/屏幕外
 * - 部分可见检测
 * - 持久化保存/加载
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { BrowserWindow } from 'electron'

// ============================================================
// vi.hoisted: 所有 mock 工厂提前声明
// ============================================================
const { mockScreenGetAllDisplays, mockWinSetBounds, mockWinCenter } = vi.hoisted(() => ({
  mockScreenGetAllDisplays: vi.fn(),
  mockWinSetBounds: vi.fn(),
  mockWinCenter: vi.fn(),
}))

vi.mock('electron', () => ({
  screen: {
    getAllDisplays: mockScreenGetAllDisplays,
  },
  BrowserWindow: vi.fn(),
  app: {
    getPath: vi.fn(() => '/fake/userData'),
  },
  ipcMain: {
    handle: vi.fn(),
  },
}))

// ============================================================
// Mock json-ops
// ============================================================
const { mockReadJson, mockWriteJson, mockReadJsonSync, mockWriteJsonSync } = vi.hoisted(() => ({
  mockReadJson: vi.fn(),
  mockWriteJson: vi.fn(),
  mockReadJsonSync: vi.fn(),
  mockWriteJsonSync: vi.fn(),
}))

vi.mock('../../src/main/fs/json-ops.js', () => ({
  readJson: mockReadJson,
  writeJson: mockWriteJson,
  readJsonSync: mockReadJsonSync,
  writeJsonSync: mockWriteJsonSync,
}))

vi.mock('../../src/main/fs/workspace-init.js', () => ({
  getAppConfigDir: vi.fn(() => '/fake/config'),
}))

import { loadBounds, saveBounds, applyBounds } from '../../src/main/ipc/window-bounds.js'

// ============================================================
// 辅助函数
// ============================================================
// 真实 Electron 显示器 id 唯一：自增计数生成，避免多显示器 fixture 共用同一 id 掩盖按 id 去重/缓存类 bug
let nextDisplayId = 1
function makeDisplay(overrides: Partial<{ id: number; x: number; y: number; width: number; height: number }> = {}) {
  return {
    id: overrides.id ?? nextDisplayId++,
    bounds: {
      x: overrides.x ?? 0,
      y: overrides.y ?? 0,
      width: overrides.width ?? 1920,
      height: overrides.height ?? 1080,
    },
    // workArea 随 overrides 派生（底部留 40px 任务栏）：多显示器 fixture 中与 bounds 几何一致，
    // 避免实现改按 workArea 判定时给出误导信号
    workArea: {
      x: overrides.x ?? 0,
      y: overrides.y ?? 0,
      width: overrides.width ?? 1920,
      height: (overrides.height ?? 1080) - 40,
    },
    scaleFactor: 1,
    rotation: 0,
    touchSupport: 'none',
    accelerometerSupport: 'unknown',
    internal: false,
    monochrome: false,
    depthPerComponent: 8,
    colorSpace: '',
    displayFrequency: 60,
    detected: true,
    label: '',
  }
}

function makeBounds(overrides: Partial<{ x: number; y: number; width: number; height: number }> = {}) {
  return {
    x: overrides.x ?? 100,
    y: overrides.y ?? 100,
    width: overrides.width ?? 1200,
    height: overrides.height ?? 800,
  }
}

/** 构造 applyBounds 所需的最小 BrowserWindow 桩 */
function makeWin(): BrowserWindow {
  return { setBounds: mockWinSetBounds, center: mockWinCenter } as unknown as BrowserWindow
}

// ============================================================
// 测试
// ============================================================
describe('Window Bounds Integration', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    nextDisplayId = 1
    mockScreenGetAllDisplays.mockReturnValue([makeDisplay()])
    mockReadJson.mockResolvedValue(null)
    mockWriteJson.mockResolvedValue(undefined)
    mockReadJsonSync.mockReturnValue(null)
  })

  describe('loadBounds / saveBounds（按窗口类别分键）', () => {
    it('无保存数据时 loadBounds 返回 null', async () => {
      mockReadJson.mockResolvedValue(null)
      const result = await loadBounds('list')
      expect(result).toBeNull()
    })

    it('保存后按类别写入 window-bounds.json（同步读-改-写）', () => {
      const bounds = makeBounds({ x: 50, y: 60, width: 1400, height: 900 })
      saveBounds('novel', bounds)

      expect(mockWriteJsonSync).toHaveBeenCalledWith(
        expect.stringContaining('window-bounds.json'),
        { novel: bounds }
      )
    })

    it('加载已保存类别的 bounds，其他类别互不串扰', async () => {
      const saved = makeBounds({ x: 10, y: 20, width: 1500, height: 1000 })
      mockReadJson.mockResolvedValue({ settings: saved, novel: makeBounds({ x: 1, y: 2, width: 100, height: 100 }) })

      expect(await loadBounds('settings')).toEqual(saved)
      expect(await loadBounds('list')).toBeNull()
    })

    it('保存时保留其他类别的既有条目（读-改-写单键）', () => {
      const other = makeBounds({ x: 5, y: 5, width: 900, height: 700 })
      mockReadJsonSync.mockReturnValue({ settings: other })
      const bounds = makeBounds({ x: 50, y: 60, width: 1400, height: 900 })
      saveBounds('list', bounds)

      expect(mockWriteJsonSync).toHaveBeenCalledWith(
        expect.stringContaining('window-bounds.json'),
        { settings: other, list: bounds }
      )
    })
  })

  describe('applyBounds — 窗口在屏幕内', () => {
    it('保存的 bounds 完全在屏幕内时应用', () => {
      const saved = makeBounds({ x: 100, y: 100, width: 1200, height: 800 })
      const win = makeWin()

      applyBounds(win, saved)

      expect(mockWinSetBounds).toHaveBeenCalledWith(saved)
      expect(mockWinCenter).not.toHaveBeenCalled()
    })

    it('窗口在屏幕边缘但 50% 以上可见时应用', () => {
      const saved = makeBounds({ x: 1000, y: 100, width: 1200, height: 800 })
      const win = makeWin()

      applyBounds(win, saved)
      expect(mockWinSetBounds).toHaveBeenCalledWith(saved)
    })
  })

  describe('applyBounds — 窗口在屏幕外', () => {
    it('窗口完全在屏幕外时回退到居中', () => {
      const saved = makeBounds({ x: 3000, y: 3000, width: 1200, height: 800 })
      const win = makeWin()

      applyBounds(win, saved)
      expect(mockWinSetBounds).not.toHaveBeenCalled()
      expect(mockWinCenter).toHaveBeenCalled()
    })

    it('窗口可见部分不足 50% 时回退到居中', () => {
      const saved = makeBounds({ x: 1500, y: 100, width: 1200, height: 800 })
      const win = makeWin()

      applyBounds(win, saved)
      expect(mockWinSetBounds).not.toHaveBeenCalled()
      expect(mockWinCenter).toHaveBeenCalled()
    })

    it('saved 为 null 时回退到居中', () => {
      const win = makeWin()

      applyBounds(win, null)
      expect(mockWinSetBounds).not.toHaveBeenCalled()
      expect(mockWinCenter).toHaveBeenCalled()
    })
  })

  describe('applyBounds — 多显示器', () => {
    it('窗口在第二个显示器上时应用', () => {
      mockScreenGetAllDisplays.mockReturnValue([
        makeDisplay({ x: 0, y: 0, width: 1920, height: 1080 }),
        makeDisplay({ x: 1920, y: 0, width: 1920, height: 1080 }),
      ])

      const saved = makeBounds({ x: 2000, y: 100, width: 1200, height: 800 })
      const win = makeWin()

      applyBounds(win, saved)
      expect(mockWinSetBounds).toHaveBeenCalledWith(saved)
    })

    it('窗口不在任何显示器上时回退到居中', () => {
      mockScreenGetAllDisplays.mockReturnValue([
        makeDisplay({ x: 0, y: 0, width: 1920, height: 1080 }),
        makeDisplay({ x: 1920, y: 0, width: 1920, height: 1080 }),
      ])

      const saved = makeBounds({ x: 5000, y: 100, width: 1200, height: 800 })
      const win = makeWin()

      applyBounds(win, saved)
      expect(mockWinCenter).toHaveBeenCalled()
    })

    it('所有显示器断开后回退到居中', () => {
      mockScreenGetAllDisplays.mockReturnValue([])

      const saved = makeBounds({ x: 100, y: 100, width: 1200, height: 800 })
      const win = makeWin()

      applyBounds(win, saved)
      expect(mockWinCenter).toHaveBeenCalled()
    })
  })
})