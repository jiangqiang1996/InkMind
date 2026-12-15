// 消息内容复制（悬停操作条的「复制」与右键菜单共用单一口径：剪贴板写入 + 成功/失败离散提示）。
// 文案真源 defaults/constants.json ui.chatMessageActions 段。
import { discreteMessage } from '../composables/discrete'
import { C } from '@shared/app-config'
import { copyTextToClipboard } from './clipboard'

export async function copyMessageText(text: string): Promise<void> {
  const ui = C().ui.chatMessageActions
  const outcome = await copyTextToClipboard(text)
  if (outcome === 'ok') discreteMessage.success(ui.copyDone)
  else if (outcome === 'failed') discreteMessage.warning(ui.copyFailed)
  // empty：没有可复制的内容，保持静默（不提示成功也不提示失败）
}
