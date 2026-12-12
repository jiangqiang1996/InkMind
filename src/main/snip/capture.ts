// 截图抓取单一入口：按鼠标所在显示器抓取整屏物理像素快照。
// 失败分档（权限/无源/空图/未知）供主进程映射成不同的中文提示；绝不把英文异常原样抛给界面。

import { desktopCapturer, systemPreferences, type Display, type NativeImage } from 'electron'

type SnipCaptureFailure = 'permission' | 'no-source' | 'empty-image' | 'unknown'

export class SnipCaptureError extends Error {
  constructor(
    readonly failure: SnipCaptureFailure,
    readonly detail?: unknown,
  ) {
    super(`snip capture failed: ${failure}`)
    this.name = 'SnipCaptureError'
  }
}

/** 请求目标显示器整屏物理像素；平台缩略图上限可能让实际尺寸更小，调用方按真实尺寸换算。 */
export async function captureDisplay(
  display: Display,
  platform: NodeJS.Platform = process.platform,
): Promise<NativeImage> {
  if (platform === 'darwin') {
    let status: string
    try {
      status = systemPreferences.getMediaAccessStatus('screen')
    } catch (err) {
      throw new SnipCaptureError('unknown', err)
    }
    if (status === 'denied' || status === 'restricted') {
      throw new SnipCaptureError('permission', status)
    }
  }
  const width = Math.max(1, Math.round(display.bounds.width * display.scaleFactor))
  const height = Math.max(1, Math.round(display.bounds.height * display.scaleFactor))
  let sources: Electron.DesktopCapturerSource[]
  try {
    sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width, height },
    })
  } catch (err) {
    throw new SnipCaptureError('unknown', err)
  }
  const matched = sources.find(source => source.display_id === String(display.id))
  // 单屏环境部分平台不回报 display_id，此时按唯一源兜底；多屏无匹配一律失败，不猜屏幕。
  const source = matched ?? (sources.length === 1 ? sources[0] : undefined)
  if (!source) throw new SnipCaptureError('no-source')
  if (source.thumbnail.isEmpty()) {
    if (platform === 'darwin') throw new SnipCaptureError('permission', 'empty-thumbnail')
    throw new SnipCaptureError('empty-image')
  }
  return source.thumbnail
}
