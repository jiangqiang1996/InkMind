/** 轻量辅助窗口（贴图 / 截图选择层）的异常上报单一实现：
 *  转发到主进程日志桥；日志桥同步抛错或异步失败时一律静默——
 *  这些窗口另有主进程侧的加载失败与就绪超时兜底，上报本身不得再引发异常。 */
export function reportRendererError(source: string, error: unknown): void {
  try {
    const text = error instanceof Error ? (error.stack ?? error.message) : String(error)
    void window.inkmind.log.write('error', text, source).catch(() => {})
  } catch {
    // 日志桥不可用：静默，主进程兜底
  }
}
