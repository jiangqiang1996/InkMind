// 轻量级 Markdown 渲染器（无外部依赖）
// 支持标题、加粗、斜体、删除线、行内代码、代码块、引用、列表、分隔线、表格
// 有意设计：引用/列表逐行生成独立 blockquote/ul/ol（带 data-indent 缩进标记），
// 连续多行不合并为单一容器——轻量渲染器不做块级聚合，样式层按相邻兄弟选择器处理间距。

/** 导出供 useMermaid 错误回显复用（单一转义实现，防双份实现漂移；主代理已批） */
export function escapeHtml(text: string): string {
  return text
    // 先移除 NUL：renderInline 用 \u0000N\u0000 作行内代码占位符，源文本自带的字面 NUL 会冒充占位符导致回填串位/undefined
    .replace(/\u0000/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** 剥离文档头部的 YAML front matter 块（`---` 围栏；角色卡等 .md 的受管元数据块是机器区，
 *  预览不应把字段当正文渲染）。无闭合围栏或非头部时不剥离；剥离的每一行用空行占位，
 *  行号保持不变——预览的 data-source-line 锚点与目录大纲仍指向源文件绝对行号，滚动同步不漂移 */
export function stripMarkdownFrontMatter(source: string): string {
  const text = source.startsWith('\uFEFF') ? source.slice(1) : source
  const normalized = text.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  if ((lines[0] ?? '').trimEnd() !== '---') return source
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trimEnd() === '---') return lines.map((line, index) => (index <= i ? '' : line)).join('\n')
  }
  return source
}

function renderInline(text: string): string {
  let result = escapeHtml(text)
  // 行内已渲染片段的占位表（\u0000N\u0000）：先抽取、待全部行内规则跑完再统一回填。
  // - 行内代码段：内容保持 HTML 转义，不受 <u> 白名单还原与加粗/斜体/删除线等后续规则影响；
  // - 外链 href：其中的 Markdown 标记（如 https://a/_index_、.../__init__.py）会被加粗/斜体/
  //   删除线规则改写为标签而破坏链接地址，必须与其余规则隔离（锚点的可见文本仍照常参与行内规则，
  //   故 [**加粗**](url) 的链接文本仍能渲染为 <strong>）。
  // 源文本自带的字面 NUL 已在 escapeHtml 剥离，占位符不可能被源文本冒充
  const fragments: string[] = []
  /** 回填占位片段（片段内容为字面 HTML，不再参与其余行内规则） */
  const expand = (value: string): string =>
    value.replace(/\u0000(\d+)\u0000/g, (_match, index: string) => fragments[Number(index)] ?? '')
  const hold = (html: string): string => {
    // 先展开入参中已有占位（href 内可含先抽取的行内代码占位，如 URL 带反引号）：
    // 嵌套占位在单次回填后无法再被处理，会在产物中残留 \u0000N\u0000 字面量
    fragments.push(expand(html))
    return `\u0000${fragments.length - 1}\u0000`
  }
  result = result.replace(/`([^`]+)`/g, (_match, code: string) => hold(`<code>${code}</code>`))
  // 白名单放行无属性 <u></u> 标签；任何属性仍保持转义。代码段内的 <u> 不还原。
  result = result.replace(/&lt;\/?u&gt;/g, match => match.replace('&lt;', '<').replace('&gt;', '>'))
  result = result.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '$1')
  // 链接渲染为外链锚点（http/https 白名单；target=_blank 的点击经主进程 setWindowOpenHandler
  // 转 shell.openExternal 在系统浏览器打开，渲染进程 CSP/导航守卫不受影响）。
  // 非白名单协议（javascript:/data: 等）维持旧行为剥离为纯文本——href 捕获组已经过
  // escapeHtml（引号已转义），协议判定在转义文本上做前缀匹配即可，无属性注入面
  result = result.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_match, text: string, href: string) => {
    if (!/^https?:\/\//i.test(href.trim())) return text
    return `<a class="md-link" href="${hold(href)}" target="_blank" rel="noopener noreferrer">${text}</a>`
  })
  result = result.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  result = result.replace(/__([^_]+)__/g, '<strong>$1</strong>')
  result = result.replace(/\*([^*]+)\*/g, '<em>$1</em>')
  // 单下划线斜体要求前后为非单词字符边界，避免误伤 snake_case 标识符（foo_bar_baz）
  result = result.replace(/(^|[^A-Za-z0-9_])_([^_]+)_(?![A-Za-z0-9_])/g, '$1<em>$2</em>')
  result = result.replace(/~~([^~]+)~~/g, '<del>$1</del>')
  // 回填占位片段（内容为字面 HTML，不再参与任何行内规则）
  return expand(result)
}

function splitTableCells(line: string): string[] {
  let value = line.trim()
  if (value.startsWith('|')) value = value.slice(1)
  if (value.endsWith('|')) value = value.slice(0, -1)
  return value.split('|').map(cell => cell.trim())
}

export function isTableSeparator(line: string): boolean {
  const value = line.trim()
  if (!value.includes('|')) return false
  const cells = splitTableCells(value)
  // 单列 GFM 表格（| 标题 | + | --- |）分隔行合法：!includes('|') 守卫已排除裸 ---（HR），
  // 孤 '|' 去管道后为空串，不是分隔行
  if (cells.length === 1) return /^:?-{3,}:?$/.test(cells[0])
  const emptySeparator = cells.every(cell => cell === '')
  const gfmSeparator = cells.every(cell => cell === ':' || /^:?-{3,}:?$/.test(cell))
  return emptySeparator || gfmSeparator
}

/** 标题扫描结果：level 1-6、text 标题文本（已 trim）、line 0 基源文行号 */
interface MarkdownHeadingLine {
  level: number
  text: string
  line: number
}

/** 按 renderMarkdown 渲染口径扫描标题行（单一来源：大纲面板与预览定位共用，禁止再各自实现）。
 *  与 renderMarkdown 逐分支同口径：``` 翻转围栏且开围栏清表格态、围栏内行跳过、
 *  表头/表体行被表格收编不产生标题元素。返回项与渲染产物 h1-h6 元素一一对应（按序）。 */
export function collectHeadingLines(source: string, sourceLines?: readonly string[]): MarkdownHeadingLine[] {
  if (!source) return []
  // 与 renderMarkdown 同口径先剥离 YAML front matter：元数据块内的 `#` 注释行不是正文标题；
  // 剥离以空行占位保持行号不变，标题行号与预览 data-source-line 仍严格对齐
  const body = stripMarkdownFrontMatter(sourceLines ? sourceLines.join('\n') : source)
  const lines = body.split('\n')
  const headings: MarkdownHeadingLine[] = []
  let inCodeBlock = false
  let inTable = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    // 开围栏清表格态（flushTable 语义）：否则围栏内含 '|' 的行会把 inTable 泄漏到围栏外
    if (line.trimStart().startsWith('```')) {
      if (!inCodeBlock) inTable = false
      inCodeBlock = !inCodeBlock
      continue
    }
    if (inCodeBlock) continue
    // 表格分支先于标题分支（renderMarkdown 同序）：表头行被收编不产生标题元素
    if (!inTable && line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) { inTable = true; i++; continue }
    if (inTable && line.includes('|')) continue
    inTable = false
    const match = line.match(/^(#{1,6})\s+(.*)$/)
    if (match) headings.push({ level: match[1].length, text: match[2].trim(), line: i })
  }
  return headings
}

export function renderMarkdown(source: string): string {
  const body = stripMarkdownFrontMatter(source)
  if (!body) return ''
  const lines = body.split('\n')
  const html: string[] = []
  let inCodeBlock = false
  let codeBlockLang = ''
  let codeBlockStartLine = 0
  let codeBuffer: string[] = []
  let inTable = false
  let tableStartLine = 0
  let tableHeader: string[] = []
  let tableRows: string[][] = []

  function flushTable() {
    if (!inTable) return
    // splitTableCells 对任意字符串至少返回 1 个元素（split 保底单元素）：inTable 置位必伴随
    // tableHeader 非空，无需 length 守卫
    // 横向滚动宿主：宽表格超出气泡/预览宽度时左右滚动，样式层两侧（聊天气泡与编辑器预览）同口径消费 .md-table-wrap
    // data-source-line 取表头行（块锚）：长表格滚动到表头即算到位，不逐行（设计 §4 风险 4，勿"优化"为逐行）
    html.push(`<div class="md-table-wrap" data-source-line="${tableStartLine}">`)
    html.push('<table class="md-table">')
    html.push('<thead><tr>')
    for (const cell of tableHeader) html.push(`<th>${renderInline(cell)}</th>`)
    html.push('</tr></thead>')
    if (tableRows.length > 0) {
      html.push('<tbody>')
      for (const row of tableRows) {
        html.push('<tr>')
        // 行单元格数与表头对齐：超出截断，不足补空，避免 <td> 列错位
        const cells = row.slice(0, tableHeader.length)
        while (cells.length < tableHeader.length) cells.push('')
        for (const cell of cells) html.push(`<td>${renderInline(cell)}</td>`)
        html.push('</tr>')
      }
      html.push('</tbody>')
    }
    html.push('</table>')
    html.push('</div>')
    inTable = false
    tableHeader = []
    tableRows = []
  }

  // 代码块输出：mermaid 特判为图表容器，其余为 pre/code（闭合与 EOF 兜底两处共用）。
  // sourceLine = 起始围栏行（EOF 兜底块取围栏起始行，与闭合时同锚）
  function pushCodeBlock(code: string, lang: string, sourceLine: number) {
    if (lang.toLowerCase() === 'mermaid') {
      html.push(`<div class="mermaid-diagram" data-source-line="${sourceLine}"><pre>${escapeHtml(code)}</pre></div>`)
    } else {
      html.push(`<pre data-source-line="${sourceLine}"><code${lang ? ` class="language-${escapeHtml(lang)}"` : ''}>${escapeHtml(code)}</code></pre>`)
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]

    // 代码块
    if (line.trimStart().startsWith('```')) {
      if (inCodeBlock) {
        pushCodeBlock(codeBuffer.join('\n'), codeBlockLang, codeBlockStartLine)
        inCodeBlock = false
        codeBlockLang = ''
        codeBuffer = []
      } else {
        flushTable()
        inCodeBlock = true
        codeBlockStartLine = i
        codeBlockLang = line.trimStart().slice(3).trim()
      }
      continue
    }
    if (inCodeBlock) {
      codeBuffer.push(line)
      continue
    }

    // GFM 表格：表头后紧跟由至少三个连字符组成的分隔行。
    if (!inTable && line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      // splitTableCells 对任意字符串至少返回 1 个元素（split 保底单元素），无需 length 守卫
      inTable = true
      tableStartLine = i
      tableHeader = splitTableCells(line)
      i++
      continue
    }
    if (inTable && line.includes('|')) {
      tableRows.push(splitTableCells(line))
      continue
    }
    flushTable()

    // 空行
    if (line.trim() === '') {
      continue
    }

    // 标题
    const headingMatch = line.match(/^(#{1,6})\s+(.*)$/)
    if (headingMatch) {
      const level = headingMatch[1].length
      html.push(`<h${level} data-source-line="${i}">${renderInline(headingMatch[2])}</h${level}>`)
      continue
    }

    // 分隔线
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line.trim())) {
      html.push(`<hr data-source-line="${i}" />`)
      continue
    }

    // 引用
    if (line.trimStart().startsWith('>')) {
      const quoteContent = line.trimStart().slice(1).trim()
      html.push(`<blockquote data-source-line="${i}">${renderInline(quoteContent)}</blockquote>`)
      continue
    }

    // 无序列表
    const unorderedMatch = line.match(/^(\s*)[-*+]\s+(.*)$/)
    if (unorderedMatch) {
      const indent = unorderedMatch[1].length
      const content = unorderedMatch[2]
      html.push(`<ul data-indent="${indent}" data-source-line="${i}"><li>${renderInline(content)}</li></ul>`)
      continue
    }

    // 有序列表：逐行独立 `<ol>`（保持 data-source-line 单行锚点），number 以 `start`
    // 显式保留源序号——否则每个独立 `<ol>` 都从 1 重新编号，整段列表在预览里全是「1.」。
    const orderedMatch = line.match(/^(\s*)(\d+)\.\s+(.*)$/)
    if (orderedMatch) {
      const indent = orderedMatch[1].length
      const number = Number(orderedMatch[2])
      const content = orderedMatch[3]
      html.push(`<ol data-indent="${indent}" data-source-line="${i}" start="${number}"><li>${renderInline(content)}</li></ol>`)
      continue
    }

    // 普通段落
    html.push(`<p data-source-line="${i}">${renderInline(line)}</p>`)
  }

  flushTable()

  // EOF 兜底：围栏已开启即渲染已缓冲内容（含空 buffer 渲染空 pre）——
  // 流式输出中围栏开启后代码块不再整块消失/重现（消除闪烁）
  if (inCodeBlock) {
    pushCodeBlock(codeBuffer.join('\n'), codeBlockLang, codeBlockStartLine)
  }

  return html.join('\n')
}
