// 画布平移边界与滚动条映射（思维导图等 markmap 画布）：
// 画布平移不是无限的——内容四周留出一圈留白后，滚轮/拖拽只能在这段范围内移动，到边即停；
// 既不会把整张图滚出视口，也为「右侧/底部滚动条」提供有限的可滚动长度。
//
// 口径：
// - 内容（含两侧留白）比视口长 → 有可滚动余量，滚动条出现；
// - 滑块长度 = 视口 /（内容 + 两侧留白），位置 = 平移进度（0 = 内容近端靠边，1 = 远端靠边）；
// - 内容装得下时没有可滚动余量（滚动条隐藏），但仍允许在视口内挪动内容（排版小图）。
//
// 本模块只做纯函数换算：不读 DOM、不读常量（留白与最短滑块长度由调用方传入），便于单测钉死口径。

/** 单轴布局：内容范围（世界坐标）经缩放后落在视口中的可移动区间 */
export interface AxisLayout {
  /** 内容近端在屏幕坐标下允许停留的区间（内容装得下时是视口内可自由挪动的范围） */
  edgeMin: number
  edgeMax: number
  /** 内容在屏幕上的长度（世界长度 × 缩放） */
  contentPx: number
  /** 视口长度（px） */
  viewportPx: number
  /** 内容近端的屏幕基准（世界起点 × 缩放）：平移量 + 它 = 内容近端屏幕位置 */
  contentStartPx: number
  /** 平移量（transform.x / transform.y）可取范围 */
  translateMin: number
  translateMax: number
  /** 内容 + 两侧留白是否超过视口（有可滚动余量才显示滚动条） */
  scrollable: boolean
  /** 可滚动余量（内容 + 留白 - 视口；未溢出为 0） */
  scrollSpanPx: number
}

/**
 * 单轴布局：把「内容世界范围 + 缩放 + 视口 + 留白」换算成平移边界与滚动余量。
 * 留白不得超过适应取景在内容四周留下的空白，否则「适应画布」的结果会被边界钳制挪位
 * （调用方按 `(1 - fitRatio) / 2 × 视口` 给上限，这里只负责几何）。
 */
export function axisLayout(
  contentStart: number,
  contentEnd: number,
  scale: number,
  viewportPx: number,
  marginPx: number,
): AxisLayout {
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1
  const span = Math.max(0, (contentEnd - contentStart) * safeScale)
  const margin = Math.max(0, Number.isFinite(marginPx) ? marginPx : 0)
  const viewport = Math.max(0, Number.isFinite(viewportPx) ? viewportPx : 0)
  const startPx = (Number.isFinite(contentStart) ? contentStart : 0) * safeScale
  // 内容近端贴住「视口尾端 - 留白」时的位置
  const endGap = viewport - margin - span
  // 内容小到两侧留白都放不下时上界反而比下界小：统一交换，得到同一把尺——
  // 装得下就给足视口内挪动空间，装不下就限制到内容边缘（两者在临界点连续）
  const edgeMin = Math.min(margin, endGap)
  const edgeMax = Math.max(margin, endGap)
  const scrollSpan = Math.max(0, span + margin * 2 - viewport)
  return {
    edgeMin,
    edgeMax,
    contentPx: span,
    viewportPx: viewport,
    contentStartPx: startPx,
    translateMin: edgeMin - startPx,
    translateMax: edgeMax - startPx,
    scrollable: scrollSpan > 0.5,
    scrollSpanPx: scrollSpan,
  }
}

/** 把值钳制到 [min, max]（非数值回落到下界） */
export function clampToRange(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}

/** 平移量 → 滚动进度（0 = 内容近端靠边，1 = 内容远端靠边）；无余量恒为 0 */
export function translationToProgress(layout: AxisLayout, translation: number): number {
  if (!layout.scrollable) return 0
  return clampToRange((layout.edgeMax - (translation + layout.contentStartPx)) / layout.scrollSpanPx, 0, 1)
}

/** 滚动进度 → 平移量（拖动滚动条的反函数） */
export function progressToTranslation(layout: AxisLayout, progress: number): number {
  const clamped = clampToRange(progress, 0, 1)
  return layout.edgeMax - clamped * layout.scrollSpanPx - layout.contentStartPx
}

/** 滚动条滑块读数（像素） */
export interface ScrollbarMetrics {
  /** 是否有可滚动余量（内容装得下时滑块不出现） */
  visible: boolean
  /** 滑块长度（px） */
  thumbPx: number
  /** 滑块距轨道起点（px） */
  offsetPx: number
}

/**
 * 滚动条滑块：长度按视口占「内容 + 留白」的比例，位置按平移进度；
 * 内容远超视口时按最短长度兜底，保证滑块始终可抓取。
 */
export function scrollbarMetrics(
  layout: AxisLayout,
  translation: number,
  trackPx: number,
  minThumbPx: number,
): ScrollbarMetrics {
  if (!layout.scrollable || !(trackPx > 0)) return { visible: false, thumbPx: 0, offsetPx: 0 }
  const progress = translationToProgress(layout, translation)
  const ratio = clampToRange(layout.viewportPx / (layout.viewportPx + layout.scrollSpanPx), 0, 1)
  const minThumb = Math.max(0, Number.isFinite(minThumbPx) ? minThumbPx : 0)
  const thumbPx = Math.min(trackPx, Math.max(minThumb, trackPx * ratio))
  return {
    visible: true,
    thumbPx,
    offsetPx: progress * Math.max(0, trackPx - thumbPx),
  }
}
