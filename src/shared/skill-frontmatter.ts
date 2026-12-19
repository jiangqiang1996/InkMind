// SKILL.md 顶部 YAML frontmatter 解析（通用 Agent Skills 约定）：
// 跨软件技能包互换的格式基座——SKILL.md 以 `---` 围栏块声明 name/description 等元数据，
// 正文为指令内容。无清单 skill.json 的技能也能凭 frontmatter 提供名称与描述。
//
// 只解析「顶层 key: value」标量行（本应用消费的元数据形态）；嵌套/多行 YAML 结构
// 逐行跳过留原文，不做通用 YAML 引擎（无依赖约束 + 技能元数据契约足够窄）。
// 纯逻辑、无 Electron/Node 依赖，可直接单测。

/** frontmatter 字段名形态：字母/下划线开头，允许字母数字、连字符、下划线 */
const FIELD_LINE = /^([A-Za-z_][A-Za-z0-9_-]*)[ \t]*:[ \t]*(.*)$/
const FENCE = /^---[ \t]*$/
/** YAML 块标量指示符（`>`/`|` 加 chomping/缩进修饰）：该行只是「下面跟着块内容」的标记，
 *  不是标量值本身——命中即跳过该字段，与文件头「多行 YAML 结构逐行跳过留原文」契约一致 */
const BLOCK_SCALAR_INDICATOR = /^[>|][+-]?\d*$/

interface SkillFrontmatter {
  /** 顶层标量字段（key 原样保留；值已去首尾空白与成对引号，双引号内 \" \\ 反转义） */
  fields: Record<string, string>
  /** 去除围栏块后的正文（无 frontmatter 时为原文；有 frontmatter 时为闭合围栏后的剩余内容，去首部空行） */
  body: string
}

/** 去成对引号：双引号形态反转义 \" 与 \\（YAML 双引号标量最小口径），单引号形态原样剥壳 */
function stripQuotes(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim()
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

/**
 * 解析 SKILL.md 文本的顶部 frontmatter。
 * 文本不以 `---` 围栏行开头、或找不到闭合围栏时，视为无 frontmatter（fields 为空、body 为原文），
 * 保证旧格式技能与任意非围栏开头的 Markdown 原样可用。
 */
export function parseSkillFrontmatter(text: string): SkillFrontmatter {
  const rawLines = text.split(/\r?\n/)
  if (rawLines.length === 0) return { fields: {}, body: text }
  // UTF-8 BOM（Windows 编辑器常见）不得让首行围栏失配，否则整份技能会因缺 description 消失
  const hasBom = rawLines[0].startsWith('\uFEFF')
  const lines = hasBom ? [rawLines[0].slice(1), ...rawLines.slice(1)] : rawLines
  const bodyText = hasBom ? text.slice(1) : text
  if (!FENCE.test(lines[0] ?? '')) return { fields: {}, body: bodyText }
  let close = -1
  for (let i = 1; i < lines.length; i++) {
    if (FENCE.test(lines[i])) { close = i; break }
  }
  if (close === -1) return { fields: {}, body: bodyText }
  const fields: Record<string, string> = {}
  for (let i = 1; i < close; i++) {
    const m = FIELD_LINE.exec(lines[i])
    if (!m) continue
    const value = stripQuotes(m[2])
    if (value && !BLOCK_SCALAR_INDICATOR.test(value)) fields[m[1]] = value
  }
  // 正文去首部空行（围栏后惯例空一行），保留其余原样
  const body = lines.slice(close + 1).join('\n').replace(/^\n+/, '')
  return { fields, body }
}
