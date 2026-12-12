import { C } from '@shared/app-config'

export interface ImageDimensions {
  width: number
  height: number
}

/** 默认 contain：完整图片落在可用内容区内，小图也允许放大到刚好铺满。 */
export function fitImageScale(image: ImageDimensions, viewport: ImageDimensions): number {
  if (image.width <= 0 || image.height <= 0 || viewport.width <= 0 || viewport.height <= 0) return 1
  return Math.min(viewport.width / image.width, viewport.height / image.height)
}

export function clampImageScale(scale: number): number {
  const config = C().imageGeneration
  return Math.min(config.previewMaxScale, Math.max(config.previewMinScale, scale))
}

export function zoomImageScale(current: number, factor: number): number {
  return clampImageScale(current * factor)
}
