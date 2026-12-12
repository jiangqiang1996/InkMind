/**
 * 分栏预览滚动锚定（纯函数，无 DOM、无依赖）。
 *
 * 编辑区与预览区各自独立滚动，靠一组「锚」把两侧行号与像素位置对上：
 * 每个锚记录源文 0 基行号与该锚元素在预览容器内的 offsetTop。
 * 本模块只做锚点表的线性查找，不持有状态、不读常量。
 */

/** 预览块锚：源文 0 基行号 + 该锚元素在预览容器内的 offsetTop */
export interface PreviewAnchor {
  line: number
  top: number
}

/**
 * 编辑侧 → 预览侧：给定编辑滚动命中的源行号，返回预览容器应滚到的位置。
 * anchors 按 top 升序；取首个 line >= targetLine 的锚的 top；无匹配（目标行在最后一个锚之后或无锚）返回 contentHeight。
 */
export function previewTopForLine(
  anchors: readonly PreviewAnchor[],
  targetLine: number,
  contentHeight: number,
): number {
  if (anchors.length === 0) {
    return contentHeight
  }
  for (const anchor of anchors) {
    if (anchor.line >= targetLine) {
      return anchor.top
    }
  }
  return contentHeight
}

/**
 * 预览侧 → 编辑侧：给定预览容器滚动位置，返回视口顶部对应的源行号。
 * 取 top <= scrollTop + tolerancePx 的最后一个锚的 line；一个都没有（含空数组）返回 0。
 */
export function sourceLineForScrollTop(
  anchors: readonly PreviewAnchor[],
  scrollTop: number,
  tolerancePx: number,
): number {
  let result = 0
  const threshold = scrollTop + tolerancePx
  for (const anchor of anchors) {
    if (anchor.top <= threshold) {
      result = anchor.line
    }
  }
  return result
}
