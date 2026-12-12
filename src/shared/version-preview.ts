// 版本内联预览的 hunk 抽取（纯逻辑：渲染层 VersionTimeline 与单测共用）
// 规则：
// 1. 行级 diff 用 diff 包 diffLines（与 version-repository 的行数统计同源算法）
// 2. 仅保留改动行及其前后各 context 行未改动上下文；连续被丢弃的上下文压缩为一行 gap
// 3. 内容行封顶 maxLines 行（gap 分隔行不占配额，输出总行数可达 maxLines + gap 数）；
//    超出部分按改动行计入 omitted，由组件引导到编辑区「查看差异」全量审阅
import { diffLines } from 'diff'
import { C } from './app-config.js'

interface PreviewLine {
  kind: 'ctx' | 'add' | 'del' | 'gap'
  text: string
}

export interface VersionPreview {
  lines: PreviewLine[]
  added: number
  removed: number
  /** 未进入预览输出的改动行（add+del）数量 */
  omitted: number
}

interface VersionPreviewOptions {
  context?: number
  maxLines?: number
}

/** gap 行文案模板（模块私有：gap 行的 text 唯一产出点）；真源 defaults/constants.json versionPreview.gapLine（{count} 占位，函数式替换防 $ 序列注入） */
function buildGapText(dropped: number): string {
  return C().versionPreview.gapLine.replaceAll('{count}', () => String(dropped))
}

/** diffLines 的 part.value 以 \n 或 \r\n 结尾（分隔符并入 token 值）：
 *  按行切开、去掉尾部空串与行尾 \r——CRLF 内容若不剥 \r，VersionTimeline 的
 *  pre-wrap 渲染会把 \r 当换行保留，每行预览多出空行 */
function splitLines(value: string): string[] {
  if (value === '') return []
  const lines = value.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines.map(line => line.endsWith('\r') ? line.slice(0, -1) : line)
}

export function buildVersionPreview(before: string, after: string, options: VersionPreviewOptions = {}): VersionPreview {
  const context = options.context ?? C().versionPreview.defaultContextLines
  const maxLines = options.maxLines ?? C().versionPreview.defaultMaxLines
  const flat: PreviewLine[] = []
  let added = 0
  let removed = 0
  for (const part of diffLines(before, after)) {
    let kind: PreviewLine['kind'] = 'ctx'
    if (part.added) kind = 'add'
    else if (part.removed) kind = 'del'
    for (const text of splitLines(part.value)) {
      flat.push({ kind, text })
      if (kind === 'add') added += 1
      else if (kind === 'del') removed += 1
    }
  }
  // 零改动（内容全等）不产出预览行：组件据此显示「无行级改动」
  if (added === 0 && removed === 0) return { lines: [], added: 0, removed: 0, omitted: 0 }
  // 保留掩码：改动行本身 + 前后 context 距离内的上下文行
  const keep = new Array<boolean>(flat.length).fill(false)
  for (let i = 0; i < flat.length; i++) {
    if (flat[i].kind === 'ctx') continue
    for (let j = Math.max(0, i - context); j <= Math.min(flat.length - 1, i + context); j++) keep[j] = true
  }
  const lines: PreviewLine[] = []
  let omitted = 0
  let dropped = 0
  // 内容行计数（gap 除外）：maxLines 只封顶内容行，gap 作为 hunk 分隔不占配额
  let content = 0
  const flushGap = () => {
    // 仅压缩「hunk 之间」的丢弃段：首尾被丢弃的上下文不产出 gap 行，预览只展示有意义的中段
    if (dropped > 0 && content > 0) lines.push({ kind: 'gap', text: buildGapText(dropped) })
    dropped = 0
  }
  for (let i = 0; i < flat.length; i++) {
    const line = flat[i]
    const isChange = line.kind === 'add' || line.kind === 'del'
    if (content >= maxLines) {
      if (isChange) omitted += 1
      continue
    }
    if (keep[i]) {
      flushGap()
      lines.push(line)
      content += 1
    } else {
      dropped += 1
    }
  }
  return { lines, added, removed, omitted }
}
