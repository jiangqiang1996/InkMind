// 截图贴图的展示/文件名纯格式化（单一真源）：
// - 快捷键展示：配置里存 Electron accelerator（CommandOrControl...），按钮 tooltip 按平台显示；
// - 贴图另存文件名：前缀 + 本地时间戳，统一 .png；用户手写非 .png 后缀时改回 .png（内容始终是 PNG）。

/** Electron accelerator → 界面展示文本（CommandOrControl 按平台换成 Ctrl/Cmd） */
export function formatAccelerator(accelerator: string, isMac: boolean): string {
  const parts = accelerator
    .split('+')
    .map(part => part.trim())
    .filter(Boolean)
  const mapped = parts.map(part => {
    const lower = part.toLowerCase()
    if (lower === 'commandorcontrol' || lower === 'cmdorctrl') return isMac ? 'Cmd' : 'Ctrl'
    if (lower === 'command' || lower === 'cmd') return 'Cmd'
    if (lower === 'control' || lower === 'ctrl') return 'Ctrl'
    if (lower === 'option') return 'Alt'
    if (lower === 'super' || lower === 'meta') return isMac ? 'Cmd' : 'Win'
    return part
  })
  return mapped.join('+')
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** 本地时间戳文件名：<prefix>-YYYYMMDD-HHmmss.png */
export function formatPinFileName(prefix: string, date: Date): string {
  const safePrefix = prefix.replace(/[\\/:*?"<>|]/g, '-').trim() || 'pin'
  const stamp = `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`
  return `${safePrefix}-${stamp}.png`
}

/** 保存对话框返回的路径统一为 .png（用户手写 .jpg/.jpeg 等也改回，避免 PNG 内容被错标） */
export function ensurePngFileName(filePath: string): string {
  if (filePath.toLowerCase().endsWith('.png')) return filePath
  const basename = filePath.replace(/^.*[\\/]/, '')
  const dot = basename.lastIndexOf('.')
  if (dot <= 0) return `${filePath}.png`
  return `${filePath.slice(0, filePath.length - (basename.length - dot))}.png`
}
