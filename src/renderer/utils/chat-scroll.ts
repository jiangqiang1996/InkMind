import { C } from '@shared/app-config'

/** 距底部 ≤ 配置容差（ui.chatBottomThresholdPx，覆盖滚动条误差）视为已滚动到底部 */
export function isScrollAtBottom(scrollTop: number, scrollHeight: number, clientHeight: number): boolean {
  return scrollHeight - scrollTop - clientHeight <= C().ui.chatBottomThresholdPx
}
