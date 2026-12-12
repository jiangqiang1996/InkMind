// JSON 源码解析助手（.mind / .tl 的源码模式与磁盘加载共用）。
//
// 目标：把 JSON.parse 的英文异常翻译成中文的「第 X 行第 Y 列」定位信息，让源码编辑器的
// 错误条直接指向出错位置。三种引擎消息形态都要接住：
// - V8 新版：`... in JSON at position 1 (line 1 column 2)` → 直接取行列；
// - V8 旧版：`... in JSON at position 8` → 按偏移换算行列；
// - 无位置信息（`Unexpected end of JSON input` 等）→ 退回通用信息。
// 除 JSON 语法外不做任何结构校验——结构校验属各格式模块自己的职责
// （shared/mindmap-format.ts、shared/timeline-format.ts）。
const LINE_COLUMN_RE = /line\s+(\d+)\s+column\s+(\d+)/i
const POSITION_RE = /position\s+(\d+)/i

/** 源码内偏移 → 行列（1 基）；越界偏移钳到文档末尾 */
export function offsetToLineColumn(content: string, offset: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(offset, content.length))
  let line = 1
  let lineStart = 0
  for (let index = 0; index < clamped; index += 1) {
    if (content[index] === '\n') {
      line += 1
      lineStart = index + 1
    }
  }
  return { line, column: clamped - lineStart + 1 }
}

/** 解析 JSON 源码：语法错误时返回含行列的中文信息（无可定位信息时退回通用信息） */
export function parseJsonSource(content: string): { ok: true; value: unknown } | { ok: false; message: string } {
  try {
    return { ok: true, value: JSON.parse(content) as unknown }
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error)
    const lineColumn = LINE_COLUMN_RE.exec(raw)
    if (lineColumn) {
      return { ok: false, message: `JSON 语法错误：第 ${lineColumn[1]} 行第 ${lineColumn[2]} 列附近` }
    }
    const position = POSITION_RE.exec(raw)
    if (position) {
      const at = offsetToLineColumn(content, Number(position[1]))
      return { ok: false, message: `JSON 语法错误：第 ${at.line} 行第 ${at.column} 列附近` }
    }
    return { ok: false, message: 'JSON 语法错误：无法解析内容' }
  }
}
