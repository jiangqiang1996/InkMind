// 工具回执文本的单一实现（内部能力清单、全局助手、统一 MCP 共用）：
// 结构化数据给 JSON；超限时按 JSON 结构裁剪并优先保留绝对路径字段。
// 绝不硬切 JSON 字符串——硬切会产出非法 JSON，让外部 MCP 客户端无法解析整个回执。
import { C } from '../../shared/app-config.js'

/** 路径与来源字段不参与内容裁剪：绝对路径纪律要求它们始终完整 */
const PATH_FIELD = /(?:[Aa]bsPath|[Ww]orkspaceRoot|[Ss]ettingsAbsPath|[Aa]ppConfigAbsPath|pluginDir|skillsDir|tempDir|^path$|^filePath$|^dir$|^cwd$|^sourceArchiveDir$|^candidateFile$|^planFile$|^outputPath$|^from$|^to$)/

function clipped(value: string, budget: number): string {
  if (value.length <= budget) return value
  const suffix = `\n…（已截断，原文 ${value.length} 字符）`
  return value.slice(0, Math.max(0, budget - suffix.length)) + suffix
}

function sized(value: unknown): number {
  return JSON.stringify(value)?.length ?? 0
}

/** 递归按字符预算裁剪，始终保持合法 JSON 结构；路径字段与键名完整保留 */
function trim(value: unknown, budget: number, key = ''): unknown {
  if (typeof value === 'string') {
    return PATH_FIELD.test(key) ? value : clipped(value, Math.max(64, budget))
  }
  if (Array.isArray(value)) {
    const out: unknown[] = []
    let used = 2
    for (const item of value) {
      const entry = trim(item, Math.min(budget, 512), key)
      const size = sized(entry)
      const separators = Math.max(0, out.length)
      if (used + size + separators > budget) {
        out.push({ truncated: true, note: '条目超过输出字符预算，其余项已省略' })
        break
      }
      out.push(entry)
      used += size
    }
    return out
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    const entries = Object.entries(value as Record<string, unknown>)
    let used = 2
    for (let i = 0; i < entries.length; i++) {
      const [k, item] = entries[i]
      const remaining = entries.length - i
      const fieldBudget = Math.max(80, Math.floor((budget - used - (remaining - 1) * 3) / remaining))
      // 长文本字段优先按字符裁剪（保留字段语义与截断提示），而不是整个字段丢弃
      const isLongString = typeof item === 'string' && item.length > fieldBudget
      const entry = isLongString ? clipped(item, Math.max(80, fieldBudget)) : trim(item, fieldBudget, k)
      const piece = sized(k) + 2 + sized(entry)
      const separators = Math.max(0, Object.keys(out).length)
      if (used + piece + separators > budget && !isLongString) {
        out[k] = { truncated: true, note: `…（已截断，原文 ${sized(item)} 字符，字段超过输出字符预算已省略）` }
        break
      }
      out[k] = entry
      used += piece
    }
    return out
  }
  return value
}

export function capabilityResultText(data: unknown, limit: number = C().mcpServer.maxOutputChars): string {
  const json = JSON.stringify(data, null, 2) ?? 'null'
  if (json.length <= limit) return json
  // 结构化裁剪：逐级收紧预算以容纳截断标注，仍超限则退化为最小合法 JSON 摘要
  for (const budget of [limit, Math.max(200, limit * 2), Math.max(400, limit * 4)]) {
    const base = trim(data, Math.max(80, budget - 160))
    const note = `输出已按 ${limit} 字符预算裁剪，…（已截断，原文 ${json.length} 字符）；请缩小范围或分段读取。`
    const trimmed = base && typeof base === 'object' && !Array.isArray(base)
      ? { ...base, truncated: true, truncationNote: note }
      : { truncated: true, truncationNote: note, data: base }
    const rendered = JSON.stringify(trimmed, null, 2)
    if (rendered.length <= limit) return rendered
  }
  return JSON.stringify({ truncated: true, note: '已截断，输出超过字符预算，请缩小范围或分段读取。' }, null, 2)
}
