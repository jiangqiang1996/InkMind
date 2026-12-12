// 系统通知 composable：Electron Notification 单通道（preload 与 renderer 同版本捆绑，
// 不存在旧版 preload 缺失桥的场景；非 Electron 环境仅留 console.error 兜底）

/** Electron 通知通道（preload 注入）；非 Electron 环境返回 undefined */
function getElectronNotifications() {
  return typeof window !== 'undefined' ? window.inkmind?.notifications : undefined
}

/**
 * 发送系统通知。
 * @param title 通知标题
 * @param body 通知正文（可选）
 */
export async function notify(title: string, body?: string): Promise<void> {
  if (!title) return

  const electronNotifications = getElectronNotifications()
  if (!electronNotifications) {
    // 桥缺失（非 Electron 环境/preload 加载失败）：显式留痕，便于排查通知无声丢失
    console.error('[useNotifications] window.inkmind.notifications 不可用，通知未发送：', title)
    return
  }
  try {
    const result = await electronNotifications.show({ title, body })
    if (result?.success === true) return
    // 非布尔 success、缺字段和 false 都按失败处理，避免桥接契约异常导致通知静默丢失。
    console.error('[useNotifications] 通知发送失败（IPC 返回异常或 success:false）：', title, result?.reason ?? '')
  } catch (error) {
    // IPC 异常不得产生未处理 rejection；留痕后静默返回
    console.error('[useNotifications] 通知发送异常：', error)
  }
}
