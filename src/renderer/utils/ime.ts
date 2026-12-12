/** IME 组合期判定（单一来源）：组合期间按键属于输入法候选词交互，
 *  快捷键处理/Enter 提交/Esc 级联必须让位，否则中文输入被误吞。
 *  keyCode 229 是 Chromium 对组合期按键的固定标记（isComposing 在部分
 *  keydown 时序下滞后，两者取或）。禁止再内联 `event.isComposing || event.keyCode === 229` */
export function isImeComposing(event: KeyboardEvent | InputEvent | { isComposing?: boolean; keyCode?: number }): boolean {
  return event.isComposing === true || ('keyCode' in event && event.keyCode === 229)
}
