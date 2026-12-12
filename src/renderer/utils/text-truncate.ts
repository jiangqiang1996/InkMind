/** 省略号标记（头部/尾部/路径截断共用单一来源）：计入 max 预算，产物长度恒 ≤ max */
const ELLIPSIS = '…'

/** 头部截断（前缀 + 省略号）带代理对回退：截断点落在代理对后半（emoji/扩展汉字）时回退一位，
 *  避免孤立代理项显示为替换字符（与 ThinkCard 尾部窗口截断的代理对防护同口径）。
 *  SelectionAIBar tooltip、编辑器右键 AI 子菜单 title、悬浮窗选区卡片 title/预览共用单一实现 */
export function truncateHead(text: string, max: number): string {
  if (!Number.isFinite(max) || max <= 0) return text
  if (text.length <= max) return text
  // 省略号扣减预算：产物长度 ≤ max（此前标记追加在预算外，退化路径可超 max 一字符）
  let cut = Math.max(0, max - ELLIPSIS.length)
  const code = text.charCodeAt(cut)
  // 回退后钳下界：max=1 且首码元为孤立低位代理（畸形输入）时 cut 不能为负，
  // 否则 slice(0, -1) 退化为「去掉末位码元的整串」，违背长度恒 ≤ max 的契约
  if (code >= 0xdc00 && code <= 0xdfff) cut = Math.max(0, cut - 1)
  return `${text.slice(0, cut)}${ELLIPSIS}`
}

/** 尾部截断（省略号 + 后缀）带代理对回退：截断点落在代理对后半（emoji/扩展汉字）时多退一位，
 *  避免孤立代理项显示为替换字符（truncateHead 的镜像实现）。
 *  ThinkCard 流式思考正文的尾部窗口渲染共用单一实现 */
export function truncateTail(text: string, max: number): string {
  if (!Number.isFinite(max) || max <= 0) return text
  if (text.length <= max) return text
  // 省略号扣减预算（与 truncateHead 同口径，此前 '……' 双字符标记追加在预算外可超 max 两字符）
  let start = text.length - Math.max(0, max - ELLIPSIS.length)
  // slice 以 UTF-16 码元计数，截断点恰为代理对后半会产生孤立代理项：多退一位
  const code = text.charCodeAt(start)
  if (code >= 0xdc00 && code <= 0xdfff) start -= 1
  return `${ELLIPSIS}${text.slice(start)}`
}
/** 路径预览截断（复制路径子菜单值列）：Explorer 同构的中部省略——头部根段（盘符/根目录）
 *  与末段（文件名/末级目录）恒完整，省略号只折叠中间目录段，且从中段尾部（贴近文件名的段）
 *  向前取，保留信息量最高的邻接段；末段+头部超限时退化为 truncateTail 尾部窗口。
 *  未超长（含 max 非法：配置快照陈旧/缺失）原样返回，不产出「全值加省略号」异常形态。
 *  代理对回退与 truncateHead/truncateTail 同口径 */
export function truncatePath(text: string, max: number): string {
  if (!Number.isFinite(max) || max <= 0 || text.length <= max) return text
  const sep = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'))
  const tail = sep >= 0 ? text.slice(sep + 1) : text
  const firstSep = (() => {
    const a = text.indexOf('/')
    const b = text.indexOf('\\')
    if (a < 0) return b
    if (b < 0) return a
    return Math.min(a, b)
  })()
  const head = firstSep >= 0 ? text.slice(0, firstSep + 1) : ''
  const middle = text.slice(head.length, sep + 1)
  const marker = ELLIPSIS
  const budget = max - head.length - tail.length - marker.length
  if (sep < 0 || budget < 0) return truncateTail(text, max)
  let start = middle.length - budget
  if (start < 0) start = 0
  const code = middle.charCodeAt(start)
  if (code >= 0xdc00 && code <= 0xdfff) start += 1
  return head + marker + middle.slice(start) + tail
}
