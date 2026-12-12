// 整书导出文本装配（纯函数、无 Electron 依赖，可直测）。
//
// 导出形态 = 书名 + 各章「章节标题行 / 正文」，相邻内容之间恰好一个空行：
//   书名
//
//   章节标题行
//
//   正文
//
//   章节标题行
//
//   正文
// 除书名、章节标题行、正文外不输出任何标记（无「已完结」「TODO」「全书完」等）。
// 章节标题行保留磁盘原样（含序号，如「第1章 开端」），正文保留原排版
// （含段落首两个全角空格缩进）——导出只重组文本，不改写作者内容。

/** 导出章节（章节标题行原样保留） */
export interface BookExportChapter {
  /** 章节标题行（首非空行原样保留，含序号；非第N章形态的标题行亦原样） */
  name: string
  /** 正文（标题行及其后空行之后的内容） */
  body: string
}

/**
 * 章节文件内容 → 导出章节：首非空行为章节标题行（原样保留），
 * 其后内容（跳过标题后紧邻的空行、裁掉尾随空行）为正文。
 * 全空白内容返回空章节，由调用方决定取舍。
 */
export function parseChapterContent(content: string): BookExportChapter {
  const lines = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  const first = lines.findIndex(line => line.trim() !== '')
  if (first < 0) return { name: '', body: '' }
  const name = lines[first].trim()
  // 正文起点 = 标题行之后，跳过紧邻标题的空行（装配器在标题后留唯一空行）
  let bodyStart = first + 1
  while (bodyStart < lines.length && lines[bodyStart].trim() === '') bodyStart++
  let bodyEnd = lines.length
  while (bodyEnd > bodyStart && lines[bodyEnd - 1].trim() === '') bodyEnd--
  return { name, body: lines.slice(bodyStart, bodyEnd).join('\n') }
}

/**
 * 整书文本装配：书名 → 空行 → 各章（章节标题行 → 空行 → 正文），文件以单个换行收尾。
 * 空章节名与空正文不产出空块（全空白章节文件整条跳过，标题无正文的章节只留章节名）。
 */
export function assembleBookText(bookName: string, chapters: BookExportChapter[]): string {
  const blocks = [bookName]
  for (const chapter of chapters) {
    if (chapter.name !== '') blocks.push(chapter.name)
    if (chapter.body !== '') blocks.push(chapter.body)
  }
  return `${blocks.join('\n\n')}\n`
}
