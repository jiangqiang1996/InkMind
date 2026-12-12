// main→renderer 事件发送的唯一出口：保留文本增量/工具事件的原始顺序（同步 send），
// 统一做目标存活检查与失败留痕。不承载任何业务裁决。
import { writeLog } from './logger.js'

interface RendererEventTarget {
  isDestroyed?: () => boolean
  send(channel: string, ...args: unknown[]): void
}

export function sendRendererEvent(target: RendererEventTarget | null | undefined, channel: string, payload?: unknown): boolean {
  if (!target || target.isDestroyed?.()) return false
  try {
    if (payload === undefined) target.send(channel)
    else target.send(channel, payload)
    return true
  } catch (error) {
    writeLog('warn', 'main', `[main] renderer 事件发送失败 ${channel}: ${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}
