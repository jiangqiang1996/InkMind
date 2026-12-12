// 封面缩略图：把封面原图降采样到卡片尺寸（纯浏览器 API，零依赖）。
// 为什么要降采样：列表里逐卡保留原图，内存按「解码后位图」计（1024×1536 RGBA ≈ 6MB/张），
// 几十本就会把渲染进程吃到几百 MB；缩略图只需卡片尺寸（默认 148×200，设备像素），
// 保留体量降两个数量级，而卡片显示宽度只有 74px（DPR 2 时正好 148）。
// 依赖注入 createImage/createCanvas：node 单测环境无 DOM，注入桩即可覆盖裁剪数学与失败回落。
import { C } from '@shared/app-config'

interface CoverThumbnailDeps {
  /** 创建图片对象（浏览器为 () => new Image()） */
  createImage: () => HTMLImageElement
  /** 创建画布（浏览器为 () => document.createElement('canvas')） */
  createCanvas: () => HTMLCanvasElement
}

/** 缩略图边长（设备像素）：真源 defaults/constants.json ui.novelCard */
export function coverThumbSize(): { width: number; height: number } {
  const { coverThumbWidthPx, coverThumbHeightPx } = C().ui.novelCard
  return { width: coverThumbWidthPx, height: coverThumbHeightPx }
}

/** 裁剪参数（cover 语义：等比放大到铺满目标框，居中裁切）——纯函数，便于单测钉住数学 */
export function coverFitRect(sourceWidth: number, sourceHeight: number, targetWidth: number, targetHeight: number): { sx: number; sy: number; sw: number; sh: number } {
  const scale = Math.max(targetWidth / sourceWidth, targetHeight / sourceHeight)
  const sw = targetWidth / scale
  const sh = targetHeight / scale
  return { sx: (sourceWidth - sw) / 2, sy: (sourceHeight - sh) / 2, sw, sh }
}

/**
 * 生成封面缩略图 data URL；任何一步失败（加载失败、画布不可用、编码失败）都返回 null，
 * 由调用方回落占位图——封面是装饰位，不能因为一张坏图把卡片打空。
 * deps 必填：本模块保持环境无关（浏览器对象由调用方（组件）提供），node 单测注入桩即可全覆盖。
 */
export async function coverThumbnailDataUrl(source: string, deps: CoverThumbnailDeps): Promise<string | null> {
  const { width, height } = coverThumbSize()
  // 尺寸必须为正：尺寸为 0 时画布编码出来是空图（不抛错），会让卡片显示成空白而不是回落占位
  if (!(width > 0) || !(height > 0)) return null
  try {
    const image = deps.createImage()
    const ready = new Promise<void>((resolve, reject) => {
      image.onload = () => resolve()
      image.onerror = () => reject(new Error('封面图加载失败'))
    })
    image.src = source
    await ready
    const canvas = deps.createCanvas()
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) return null
    const fit = coverFitRect(image.naturalWidth || width, image.naturalHeight || height, width, height)
    context.drawImage(image, fit.sx, fit.sy, fit.sw, fit.sh, 0, 0, width, height)
    return canvas.toDataURL('image/png')
  } catch {
    return null
  }
}

/** 缩略图缓存：键 = 小说 id + 文件名（换封面即失效），上限保护防长时间会话无界增长 */
const thumbnailCache = new Map<string, string>()
const THUMBNAIL_CACHE_MAX = 64

export function cachedCoverThumbnail(key: string): string | undefined {
  return thumbnailCache.get(key)
}

export function rememberCoverThumbnail(key: string, dataUrl: string): void {
  if (thumbnailCache.size >= THUMBNAIL_CACHE_MAX) {
    const oldest = thumbnailCache.keys().next().value
    if (oldest !== undefined) thumbnailCache.delete(oldest)
  }
  thumbnailCache.set(key, dataUrl)
}
