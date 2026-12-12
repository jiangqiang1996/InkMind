// 渲染层日志转发截断（main.ts forwardLog 与 ErrorBoundary 共用单一实现）：
// 主进程对超过 validation.logMessageMaxLength 的消息整体拒绝不落盘，渲染层须自行截断。
// 截断口径（前缀 + 截断标记）与空消息占位此前在两处逐字双写，收敛于此防漂移。
import { C } from '@shared/app-config'

/** 截断标记（单一来源）：计入 logForwardedMaxLength 预算 */
const TRUNCATE_MARKER = '…[已截断]'

/** 超长保留前缀并追加截断标记；空消息回退占位串，避免日志静默丢失 */
export function truncateForForward(message: string): string {
  const max = Math.max(1, Math.min(
    C().validation.logForwardedMaxLength,
    C().validation.logMessageMaxLength,
  ))
  if (message.length > max) {
    const keep = Math.max(0, max - TRUNCATE_MARKER.length)
    let prefix = message.slice(0, keep)
    // 避免 UTF-16 截断落在代理对中间，产生孤立代理项。
    if (/[\uD800-\uDBFF]$/.test(prefix)) prefix = prefix.slice(0, -1)
    return `${prefix}${TRUNCATE_MARKER}`.slice(0, max)
  }
  return message || '[空消息]'.slice(0, max)
}
