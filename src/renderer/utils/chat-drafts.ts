// 对话输入草稿（按宿主槽位保存的未发送文本）。
//
// 为什么需要：ChatInput 的文本是组件局部状态，而两个宿主都会卸载它——小说窗切到「历史会话」时
// 输入区被 v-if 摘掉，列表窗关闭助手面板时整个面板卸载。用户敲到一半的内容随之消失，
// 且没有任何提示。草稿放在模块级 Map（窗口生命周期内有效）里，按 draftKey 分槽，
// 重新挂载时原样恢复；发送成功才清除。
//
// 不落 localStorage：草稿是未提交的临时输入，跨进程重启保留会与「新建会话」语义冲突，
// 也可能把敏感内容长期留在磁盘上。窗口内恢复已覆盖真实丢失场景。
const drafts = new Map<string, string>()

export function readChatDraft(key: string): string {
  return drafts.get(key) ?? ''
}

export function writeChatDraft(key: string, text: string): void {
  if (text === '') drafts.delete(key)
  else drafts.set(key, text)
}
