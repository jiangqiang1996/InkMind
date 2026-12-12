// 截图贴图（Snip & Pin）共享契约：主进程、preload 与两个轻量渲染页共用同一份形状。
// 本文件只声明类型，取值常量一律来自 defaults/constants.json 的 snip 段。

/** 屏幕/画布矩形（DIP；主进程窗口坐标与渲染层 CSS 像素同一口径） */
export interface SnipRect {
  x: number
  y: number
  width: number
  height: number
}

/** 选择层可视区域尺寸（DIP） */
export interface SnipViewport {
  width: number
  height: number
}

/** 选择层启动会话：截图 data URL + 视口 + 主进程算好的初始选区 */
export interface SnipSessionInfo {
  image: string
  viewport: SnipViewport
  initialRect: SnipRect
}

export interface SnipConfirmRequest {
  rect: SnipRect
}

export interface SnipStartResult {
  started: boolean
  reason?: string
}

export interface SnipActionResult {
  success: boolean
  reason?: string
}

export interface PinStateResponse {
  image: string
}

export interface PinMoveRequest {
  x: number
  y: number
}
