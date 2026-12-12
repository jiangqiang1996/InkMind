// 剪贴板写入（渲染层单一真源）：空串等「文本可能是占位空串」的场景共用同一三态结果。
//
// empty = 还没有可复制的内容（调用方保持静默，不提示成功/失败）；
// ok = 已写入；failed = 浏览器拒绝或剪贴板不可用（调用方给可见失败反馈）。

type ClipboardCopyOutcome = 'empty' | 'ok' | 'failed'

/** 把文本写入系统剪贴板；空串按 empty 返回且不触碰剪贴板 */
export async function copyTextToClipboard(text: string): Promise<ClipboardCopyOutcome> {
  if (!text) return 'empty'
  try {
    await navigator.clipboard.writeText(text)
    return 'ok'
  } catch {
    return 'failed'
  }
}
