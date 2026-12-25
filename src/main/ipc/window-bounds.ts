// 14-window-bounds：窗口位置/大小记忆（持久化到配置目录）
// 仅供主进程内部直接函数调用（window-manager.ts 建窗 applyBounds / 关窗 saveBounds），不经 IPC 暴露渲染层
import { screen, BrowserWindow } from 'electron'
import { join } from 'node:path'
import { readJson, readJsonSync, writeJsonSync } from '../fs/json-ops.js'
import { getAppConfigDir } from '../fs/workspace-init.js'
import { C } from '../../shared/app-config.js'

export interface WindowBounds {
  x: number
  y: number
  width: number
  height: number
  /** 保存时窗口是否处于最大化态。恢复顺序为 setBounds(几何) → maximize()：
   *  最大化态下 x/y/width/height 仍存 getNormalBounds 的还原尺寸，退出最大化即回到用户自己的窗口大小 */
  maximized?: boolean
}

/** 几何四键的数值合法性（isValidBounds 的几何段，saveBounds 落盘取字段共用） */
function isValidGeometry(bounds: Record<string, unknown>): boolean {
  return ['x', 'y', 'width', 'height'].every(key => typeof bounds[key] === 'number' && Number.isFinite(bounds[key]))
    && (bounds.width as number) > 0
    && (bounds.height as number) > 0
    && Math.abs(bounds.x as number) <= C().windowBounds.maxCoordinate
    && Math.abs(bounds.y as number) <= C().windowBounds.maxCoordinate
    && (bounds.width as number) <= C().windowBounds.maxDimension
    && (bounds.height as number) <= C().windowBounds.maxDimension
}

function isValidBounds(value: unknown): value is WindowBounds {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const bounds = value as Record<string, unknown>
  if (!isValidGeometry(bounds)) return false
  // maximized 为可选标记：缺省即非最大化；存在时必须是布尔，损坏值（"yes"/1）会让恢复路径
  // 把窗口无条件最大化，故按整体无效处理回落居中
  return bounds.maximized === undefined || typeof bounds.maximized === 'boolean'
}

function getBoundsPath(): string {
  // 落盘文件名真源 C().paths（与 modelsFile/toolBindingsFile 等同段键同口径）：
  // 本文件此前是 paths 段外唯一私有字面量，测试亦各自重复该字符串
  return join(getAppConfigDir(), C().paths.windowBoundsFile)
}

/** 窗口类别键：列表/设置/小说三类窗口各自记忆 bounds，按类别分键持久化 */
export type WindowCategory = 'list' | 'settings' | 'novel'

/** 加载指定类别的持久化 bounds，不存在或格式损坏则返回 null */
export async function loadBounds(category: WindowCategory): Promise<WindowBounds | null> {
  const all = await readJson<unknown>(getBoundsPath(), null)
  if (!all || typeof all !== 'object' || Array.isArray(all)) return null
  const bounds = (all as Record<string, unknown>)[category]
  return isValidBounds(bounds) ? bounds : null
}

/** 持久化指定类别的 bounds（同步读-改-写单键，其余类别条目原样保留）。
 *  同步是刻意为之：'close' 处理器与退出 dispose 路径都不可 await——异步写会与进程退出竞态，
 *  最后一个窗口关闭/菜单 Quit 时 bounds 静默丢失（旧异步实现的实际缺陷）；
 *  同步读-改-写天然串行，无需写队列 */
export function saveBounds(category: WindowCategory, bounds: WindowBounds): void {
  if (!isValidBounds(bounds)) throw new Error('窗口尺寸数据无效')
  const all = readJsonSync<unknown>(getBoundsPath(), null)
  const record = all && typeof all === 'object' && !Array.isArray(all) ? all as Record<string, unknown> : {}
  record[category] = bounds
  writeJsonSync(getBoundsPath(), record)
}

/**
 * 从存活窗口捕获待持久化状态（三处保存挂点的单一来源）。
 * getNormalBounds 而非 getBounds：最大化时取还原尺寸而非工作区尺寸，最小化时不存哨兵坐标；
 * isMaximized 单独取——最大化态本身要记忆，下次开窗先落还原几何再 maximize()
 */
export function captureBounds(win: BrowserWindow): WindowBounds {
  const { x, y, width, height } = win.getNormalBounds()
  return { x, y, width, height, maximized: win.isMaximized() }
}

/**
 * 检查 bounds 是否至少部分可见（任一显示器可见即通过）。
 * 处理多显示器断开、分辨率变更等边界情况。
 */
function isBoundsOnScreen(bounds: WindowBounds): boolean {
  const displays = screen.getAllDisplays()
  return displays.some(display => {
    const { x, y, width, height } = display.bounds
    // 窗口至少 windowBounds.minVisibleRatio 比例的宽度和高度在显示器内
    const overlapX = Math.min(bounds.x + bounds.width, x + width) - Math.max(bounds.x, x)
    const overlapY = Math.min(bounds.y + bounds.height, y + height) - Math.max(bounds.y, y)
    if (overlapX <= 0 || overlapY <= 0) return false
    return overlapX >= bounds.width * C().windowBounds.minVisibleRatio && overlapY >= bounds.height * C().windowBounds.minVisibleRatio
  })
}

/**
 * 应用保存的 bounds 到窗口。如果保存的 bounds 不在任何显示器上，回退到默认居中。
 * 数值合法性已由 loadBounds 的 isValidBounds 过滤（非法返回 null），此处不重复校验。
 * 顺序为 setBounds → maximize：先落还原几何，最大化态才在退出最大化后回到用户自己的尺寸
 */
export function applyBounds(win: BrowserWindow, saved: WindowBounds | null): void {
  if (saved && isBoundsOnScreen(saved)) {
    win.setBounds(saved)
    if (saved.maximized === true) win.maximize()
  } else {
    win.center()
  }
}

/** macOS 的窗口外框用逻辑点计量。避开菜单栏、Dock 和刘海保留区，
 *  外接屏拔掉后把超出内屏的旧窗口缩回工作区。 */
export function fitMacWindow(bounds: WindowBounds, area: Electron.Rectangle, center: boolean): WindowBounds {
  const width = Math.min(area.width, Math.max(C().windows.minWidth, bounds.width))
  const height = Math.min(area.height, Math.max(C().windows.minHeight, bounds.height))
  const x = center ? area.x + Math.floor((area.width - width) / 2)
    : Math.min(Math.max(area.x, bounds.x), area.x + area.width - width)
  const y = center ? area.y + Math.floor((area.height - height) / 2)
    : Math.min(Math.max(area.y, bounds.y), area.y + area.height - height)
  return { x, y, width, height }
}

export function restorePrimaryWindow(win: BrowserWindow, saved: WindowBounds | null): void {
  if (process.platform !== 'darwin') return applyBounds(win, saved)
  const visible = saved && isBoundsOnScreen(saved)
  const display = visible ? screen.getDisplayMatching(saved) : screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  const area = display.workArea
  win.setMinimumSize(Math.min(C().windows.minWidth, area.width), Math.min(C().windows.minHeight, area.height))
  win.setBounds(fitMacWindow(saved ?? win.getBounds(), area, !visible))
  if (saved?.maximized) win.maximize()
}
