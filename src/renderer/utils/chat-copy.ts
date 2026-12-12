// 消息内容复制（悬停操作条的「复制」与右键菜单共用单一口径：剪贴板写入 + 成功/失败离散提示）。
// 文案真源 defaults/constants.json ui.chatMessageActions 段。
import { discreteMessage } from '../composables/discrete'
import { C } from '@shared/app-config'

export async function copyMessageText(text: string): Promise<void> {
  const ui = C().ui.chatMessageActions
  try {
    await navigator.clipboard.writeText(text)
    discreteMessage.success(ui.copyDone)
  } catch {
    discreteMessage.warning(ui.copyFailed)
  }
}
