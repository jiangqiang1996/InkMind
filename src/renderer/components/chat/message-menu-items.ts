// 消息操作菜单的动作键与条目契约（ChatMessageMenu 渲染 / ChatMessageList 组装与分派共用单一定义，
// 文案真源 defaults/constants.json ui.chatMessageActions 段）。
// 五键同源动作集只从用户消息发起：复制 / 编辑 / 重新生成 / 回退 / 分支；助手消息只有复制。
export type ChatMenuActionKey = 'copy' | 'edit' | 'regenerate' | 'rewind' | 'branch'

export interface ChatMessageMenuItem {
  key: ChatMenuActionKey
  label: string
  /** 悬停提示（与悬停操作条的 title 同源；忙态取 busyTitle） */
  title?: string
  /** 置灰项不可选（会话忙或该消息没有独立锚点） */
  disabled?: boolean
  testid?: string
}
