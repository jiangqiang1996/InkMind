// 画布滚轮交互（思维导图 / 角色关系图 / 时间轴三张画布共用同一口径）：
// - Ctrl（macOS 为 Cmd）+ 滚轮 = 缩放，锚点落在光标处；
// - 单独滚轮 = 滚动（思维导图与关系图上下、时间轴按轴向横或竖），绝不误缩放；
// - 滚轮增量先按 deltaMode 归一到像素（行/页模式换算），再由灵敏度换算缩放因子，
//   避免各浏览器「一格」大小不一导致缩放手感忽快忽慢。
//
// 本模块只做纯函数换算：不读 DOM、不读常量（灵敏度与行高由调用方在函数内经 C() 惰性读取），
// 便于单测钉死口径。
/** 画布缩放面标记属性：宿主按事件目标判定「Ctrl+滚轮归画布还是归编辑区字号」 */
export const CANVAS_ZOOM_SURFACE_ATTR = 'data-canvas-zoom-surface'

/** 事件目标是否落在画布缩放面内（落在里面则 Ctrl+滚轮由画布自己接管，编辑区字号不得抢） */
export function isCanvasZoomSurface(target: EventTarget | null): boolean {
  // 鸭子类型判 closest（渲染层与测试环境都不保证 Element 全局存在）
  const candidate = target as { closest?: (selector: string) => unknown } | null
  if (!candidate || typeof candidate.closest !== 'function') return false
  return candidate.closest(`[${CANVAS_ZOOM_SURFACE_ATTR}]`) !== null
}

/** 滚轮增量归一参数 */
interface WheelDeltaOptions {
  /** 行高（px）：deltaMode=1（行）时一行折算多少像素 */
  lineHeightPx: number
  /** 视口高（px）：deltaMode=2（页）时一页折算多少像素；缺省按行高折算 */
  viewportHeightPx?: number
}

/**
 * 滚轮纵向增量归一为像素：
 * - deltaMode 0 = 像素，原值返回；
 * - deltaMode 1 = 行，按行高折算（Firefox 桌面端走这条）；
 * - deltaMode 2 = 页，按视口高折算（缺省视口高时按行高兜底，宁可偏小也不误放大）。
 */
export function wheelDeltaPx(deltaY: number, deltaMode: number, options: WheelDeltaOptions): number {
  if (deltaMode === 1) return deltaY * options.lineHeightPx
  if (deltaMode === 2) {
    // 视口尚未测量（宽高为 0）时按行高兜底：乘 0 会让整次滚轮变成 no-op
    const pageExtent = options.viewportHeightPx && options.viewportHeightPx > 0 ? options.viewportHeightPx : options.lineHeightPx
    return deltaY * pageExtent
  }
  return deltaY
}

/**
 * 滚轮缩放因子（指数式）：factor = exp(-deltaPx × 灵敏度)。
 * 向上滚（deltaPx 为负）即放大；灵敏度取 constants ui.graphZoomWheelSensitivity，
 * 一格常见滚动量（100px）约合 1.25 倍，与工具栏缩放步进同量级。
 */
export function wheelZoomFactor(deltaPx: number, sensitivity: number): number {
  if (!Number.isFinite(deltaPx) || deltaPx === 0) return 1
  return Math.exp(-deltaPx * sensitivity)
}

/** 缩放档位钳制（上下限取 constants ui.graphZoomMin / ui.graphZoomMax） */
export function clampZoom(zoom: number, min: number, max: number): number {
  if (!Number.isFinite(zoom)) return min
  return Math.min(max, Math.max(min, zoom))
}


