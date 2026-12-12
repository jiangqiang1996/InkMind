// 自然序名称比较（文件树/章节文件列表排序共用）
// 中文数字感知：「第十二章」按数值排在「第三章」之后——纯 localeCompare 是拼音序
// （第二章 < 第三章 < 第十二章 < 第十章 < 第一章），ICU 的 numeric:true 选项
// 只对 ASCII 数字生效，同样排不对中文数字章节名。
import { chineseNumeralChars, parseChineseNumeral } from './chinese-numeral.js'

/** 连续 ASCII 数字段或连续中文数字段（中文数字字符类取自 constants chineseNumerals 字表）：
 *  按字表快照缓存（覆盖层换字表即重建，模块顶层固化会把上一份快照带进下一次排序）。
 *  共享实例安全：消费方只用 String.matchAll，它按 species 另建副本，lastIndex 不外泄。 */
let runPattern: { chars: string; re: RegExp } | null = null
function numeralRunPattern(): RegExp {
  const chars = chineseNumeralChars()
  if (!runPattern || runPattern.chars !== chars) runPattern = { chars, re: new RegExp(`[0-9]+|[${escapeCharClass(chars)}]+`, 'g') }
  return runPattern.re
}

/** 正则字符类内转义（字表可被工作空间覆盖，字符集不保证落在字符类的安全子集内） */
function escapeCharClass(chars: string): string {
  return chars.replace(/[\\\]^-]/g, '\\$&')
}

// numeric:true 对 ASCII 数字段是冗余保险（数字段已自行按数值比较），但保留它对
// 未命中数字段正则的混合串（如带全角数字的变体）提供 ICU 数值序兜底，删除会改变这类边角排序
const collator = new Intl.Collator('zh-CN', { numeric: true })

type Segment = { kind: 'num'; value: number } | { kind: 'text'; value: string }

/** 把名称切成数字段/文本段交替序列（数字段含 ASCII 数字与中文数字） */
function tokenize(name: string): Segment[] {
  const segments: Segment[] = []
  let cursor = 0
  for (const m of name.matchAll(numeralRunPattern())) {
    const index = m.index ?? 0
    if (index > cursor) segments.push({ kind: 'text', value: name.slice(cursor, index) })
    const run = m[0]
    // 数字段字符类与字表同源，ASCII 走 parseInt、中文走字表解析，两者都不会返回 null
    const value = run.charCodeAt(0) < 128 ? Number.parseInt(run, 10) : parseChineseNumeral(run)
    segments.push({ kind: 'num', value: value ?? 0 })
    cursor = index + run.length
  }
  if (cursor < name.length) segments.push({ kind: 'text', value: name.slice(cursor) })
  return segments
}

/**
 * 自然序比较两个名称/相对路径：
 * - 数字段（ASCII 或中文数字）按数值比较，「第一章」<「第二章」<「第十章」<「第十二章」；
 * - 文本段按 zh-CN 拼音序；同位置数字段排在文本段之前；
 * - 自然序相等（如「第1章」与「第一章」）时按原始字符串兜底，保证排序结果确定。
 */
export function compareNaturalName(a: string, b: string): number {
  const sa = tokenize(a)
  const sb = tokenize(b)
  const shared = Math.min(sa.length, sb.length)
  for (let i = 0; i < shared; i++) {
    const x = sa[i]
    const y = sb[i]
    if (x.kind === 'num' && y.kind === 'num') {
      if (x.value !== y.value) return x.value < y.value ? -1 : 1
    } else if (x.kind === 'text' && y.kind === 'text') {
      const c = collator.compare(x.value, y.value)
      if (c !== 0) return c
    } else {
      return x.kind === 'num' ? -1 : 1
    }
  }
  if (sa.length !== sb.length) return sa.length < sb.length ? -1 : 1
  const c = collator.compare(a, b)
  if (c !== 0) return c
  if (a === b) return 0
  // collator 判定相等但字面不同（如大小写/重音差异）：以码点序给出确定性次序，保证排序稳定
  return a < b ? -1 : 1
}
