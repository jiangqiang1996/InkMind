// 仅用于同时接受 Ctrl / Meta 的操作。Ctrl+Tab 在 Mac 上仍用 Control。
export const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent)

export function shortcut(label: string, mac = isMac): string {
  if (!mac) return label
  return label.replace(/\bCtrl\b/g, '⌘').replace(/\bAlt\b/g, '⌥').replace(/\bShift\b/g, '⇧')
}
