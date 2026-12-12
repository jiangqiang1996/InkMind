// 截图选区与贴图窗口几何的纯函数单一真源：
// 选择层（渲染层拖拽/缩放）与主进程（裁剪映射、贴图落点、拖动钳制）共用本模块，禁止各写一套。
// 所有坐标均为 DIP（渲染层 CSS 像素、Electron 窗口坐标同一口径）；像素映射单独经 toPixelRect。

import type { SnipRect, SnipViewport } from './types/snip.js'

export type SnipResizeHandle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

/** 八个缩放手柄（渲染层遍历与主进程无共享状态，顺序仅影响 DOM） */
export const SNIP_RESIZE_HANDLES: readonly SnipResizeHandle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']

/** 可容纳的最小/最大范围钳制（min > max 时取 min，避免调用方传坏值后静默反转） */
export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  if (min > max) return min
  return Math.min(Math.max(value, min), max)
}

function roundRect(rect: SnipRect): SnipRect {
  return {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  }
}

/** 视口与最小选区归一：视口非法时按 0，最小尺寸不超过视口本身 */
function safeViewport(viewport: SnipViewport): SnipViewport {
  return {
    width: Math.max(0, Number.isFinite(viewport.width) ? viewport.width : 0),
    height: Math.max(0, Number.isFinite(viewport.height) ? viewport.height : 0),
  }
}

function safeMinSize(viewport: SnipViewport, minSize: number): number {
  const finite = Number.isFinite(minSize) ? Math.max(1, minSize) : 1
  return Math.min(finite, Math.max(1, viewport.width), Math.max(1, viewport.height))
}

/** 选区整体钳制在视口内（尺寸不缩，除非视口比它更小） */
export function clampRectToViewport(rect: SnipRect, viewport: SnipViewport): SnipRect {
  const view = safeViewport(viewport)
  const width = clampNumber(rect.width, 1, view.width)
  const height = clampNumber(rect.height, 1, view.height)
  return {
    x: clampNumber(rect.x, 0, view.width - width),
    y: clampNumber(rect.y, 0, view.height - height),
    width,
    height,
  }
}

/** 主进程入口校验：选区必须落在视口内且达到最小尺寸；非法返回 null（不信任渲染层入参） */
export function sanitizeSelectionRect(rect: SnipRect, viewport: SnipViewport, minSize: number): SnipRect | null {
  const view = safeViewport(viewport)
  if (view.width <= 0 || view.height <= 0) return null
  if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) return null
  const min = safeMinSize(view, minSize)
  const rounded = roundRect(rect)
  if (rounded.width < min || rounded.height < min) return null
  const clamped = clampRectToViewport(rounded, view)
  if (clamped.width < min || clamped.height < min) return null
  return clamped
}

/** 按比例生成初始方框并居中在鼠标处；视口太小时铺满视口 */
export function initialSelectionRect(
  cursor: { x: number; y: number },
  viewport: SnipViewport,
  widthRatio: number,
  heightRatio: number,
  minSize: number,
): SnipRect {
  const view = safeViewport(viewport)
  if (view.width <= 0 || view.height <= 0) return { x: 0, y: 0, width: 0, height: 0 }
  const min = safeMinSize(view, minSize)
  const width = clampNumber(Math.round(view.width * widthRatio), min, view.width)
  const height = clampNumber(Math.round(view.height * heightRatio), min, view.height)
  const x = clampNumber(Math.round(cursor.x - width / 2), 0, view.width - width)
  const y = clampNumber(Math.round(cursor.y - height / 2), 0, view.height - height)
  return { x, y, width, height }
}

/** 从锚点到当前点拖出新选区（反向拖拽自动归一为正矩形） */
export function normalizeSelectionRect(
  anchor: { x: number; y: number },
  point: { x: number; y: number },
  viewport: SnipViewport,
): SnipRect {
  const view = safeViewport(viewport)
  const ax = clampNumber(anchor.x, 0, view.width)
  const ay = clampNumber(anchor.y, 0, view.height)
  const px = clampNumber(point.x, 0, view.width)
  const py = clampNumber(point.y, 0, view.height)
  const x = Math.min(ax, px)
  const y = Math.min(ay, py)
  return roundRect({
    x,
    y,
    width: Math.abs(px - ax),
    height: Math.abs(py - ay),
  })
}

/** 整体平移选区，到边即停 */
export function moveSelectionRect(rect: SnipRect, dx: number, dy: number, viewport: SnipViewport): SnipRect {
  const view = safeViewport(viewport)
  const width = clampNumber(rect.width, 1, view.width)
  const height = clampNumber(rect.height, 1, view.height)
  return {
    x: clampNumber(Math.round(rect.x + dx), 0, view.width - width),
    y: clampNumber(Math.round(rect.y + dy), 0, view.height - height),
    width,
    height,
  }
}

/** 按手柄缩放选区：最小尺寸内不翻面，越过视口边界即停 */
export function resizeSelectionRect(
  rect: SnipRect,
  handle: SnipResizeHandle,
  dx: number,
  dy: number,
  viewport: SnipViewport,
  minSize: number,
): SnipRect {
  const view = safeViewport(viewport)
  const min = safeMinSize(view, minSize)
  let left = rect.x
  let top = rect.y
  let right = rect.x + rect.width
  let bottom = rect.y + rect.height
  const west = handle.includes('w')
  const east = handle.includes('e')
  const north = handle.includes('n')
  const south = handle.includes('s')

  if (west) left = clampNumber(left + dx, 0, view.width)
  if (east) right = clampNumber(right + dx, 0, view.width)
  if (north) top = clampNumber(top + dy, 0, view.height)
  if (south) bottom = clampNumber(bottom + dy, 0, view.height)

  // 最小尺寸约束施加在正在移动的那条边上：反向拖过头时停在最小尺寸，不翻转。
  if (east) right = Math.max(right, left + min)
  if (west) left = Math.min(left, right - min)
  if (south) bottom = Math.max(bottom, top + min)
  if (north) top = Math.min(top, bottom - min)

  // 最小尺寸修正可能把边推出视口；再钳一次并保持尺寸。
  if (left < 0) left = 0
  if (top < 0) top = 0
  if (right > view.width) right = view.width
  if (bottom > view.height) bottom = view.height
  if ((west || east) && right - left < min) {
    if (west) left = Math.max(0, right - min)
    else right = Math.min(view.width, left + min)
  }
  if ((north || south) && bottom - top < min) {
    if (north) top = Math.max(0, bottom - min)
    else bottom = Math.min(view.height, top + min)
  }

  return roundRect({ x: left, y: top, width: right - left, height: bottom - top })
}

/**
 * 视口 DIP 选区 → 截图物理像素矩形（边缘各自取整，避免宽高逐项取整造成错位）。
 * 截图实际尺寸可能小于请求尺寸（平台缩略图上限），故按真实图像尺寸/视口分别求比例。
 */
export function toPixelRect(rect: SnipRect, viewport: SnipViewport, image: SnipViewport): SnipRect {
  const view = safeViewport(viewport)
  const source = safeViewport(image)
  if (view.width <= 0 || view.height <= 0 || source.width <= 0 || source.height <= 0) {
    return { x: 0, y: 0, width: 0, height: 0 }
  }
  const scaleX = source.width / view.width
  const scaleY = source.height / view.height
  const left = clampNumber(Math.round(rect.x * scaleX), 0, source.width)
  const top = clampNumber(Math.round(rect.y * scaleY), 0, source.height)
  const right = clampNumber(Math.round((rect.x + rect.width) * scaleX), 0, source.width)
  const bottom = clampNumber(Math.round((rect.y + rect.height) * scaleY), 0, source.height)
  return {
    x: left,
    y: top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  }
}

/** 拖拽贴图时的窗口位置钳制：至少 minVisible 像素留在最近的显示器内，避免整张贴图丢到屏幕外 */
export function clampPinPosition(
  x: number,
  y: number,
  width: number,
  height: number,
  displays: readonly SnipRect[],
  minVisible: number,
): { x: number; y: number } {
  if (displays.length === 0) return { x: Math.round(x), y: Math.round(y) }
  const w = Math.max(1, width)
  const h = Math.max(1, height)
  const visible = clampNumber(Math.round(minVisible), 1, Math.min(w, h))
  const centerX = x + w / 2
  const centerY = y + h / 2
  let nearest = displays[0]
  let nearestDistance = Number.POSITIVE_INFINITY
  for (const display of displays) {
    const dx = centerX - (display.x + display.width / 2)
    const dy = centerY - (display.y + display.height / 2)
    const distance = dx * dx + dy * dy
    if (distance < nearestDistance) {
      nearestDistance = distance
      nearest = display
    }
  }
  const minX = nearest.x - w + visible
  const maxX = nearest.x + nearest.width - visible
  const minY = nearest.y - h + visible
  const maxY = nearest.y + nearest.height - visible
  const clampedX = minX > maxX ? nearest.x + (nearest.width - w) / 2 : clampNumber(x, minX, maxX)
  const clampedY = minY > maxY ? nearest.y + (nearest.height - h) / 2 : clampNumber(y, minY, maxY)
  return { x: Math.round(clampedX), y: Math.round(clampedY) }
}
