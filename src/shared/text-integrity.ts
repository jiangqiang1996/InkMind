// 文本字符完整性检查（AI 产出的确定性闸门）：判定字符层面的解码失败与缺字标记，
// 是正文体检「乱码」族的宿主侧同源实现。
//
// 为什么落在宿主而不仅靠技能脚本自检：模型单次生成上千字正文时可能产出替换字符
// （U+FFFD 等解码失败标记）、缺字方框、私用区字符或孤立代理对。这类字符进到磁盘后
// 用户只能靠肉眼发现，而模型侧的正文体检是「事后检测」——它报告问题时内容已经
// 落盘。本模块是「落盘前拦截」的那一道：装配器调用它，命中即 fail-closed 拒收该块，
// 磁盘保持原样，模型拿到带行列码位的可执行反馈。
//
// 纯函数、无 Electron 依赖，可直测。所有阈值与判定均为确定性字符判定，不含启发式。
import { C } from './app-config.js'

/** 字符级问题码（供调用方按类分组处理与本地化文案组装） */
type TextIntegrityCode =
  | 'replacement-char'
  | 'box-glyph'
  | 'private-use'
  | 'lone-surrogate'
  | 'control-char'
  | 'encoding-mojibake'

export interface TextIntegrityFinding {
  code: TextIntegrityCode
  /** 1 基行号 */
  line: number
  /** 1 基列号（按 UTF-16 码元计，与正文体检的 column 同口径） */
  column: number
  /** 命中的码位（U+XXXX 大写十六进制，无代理对时为单码元） */
  codepoint: string
  /** 上下文摘录（命中位置居中，便于模型直接定位） */
  excerpt: string
}

/** 中文文案与修复建议按码位归一：同一码位在不同位置报同一句，避免逐处拼错 */
const CODE_TEXT: Record<TextIntegrityCode, { label: string; advice: string }> = {
  'replacement-char': {
    label: '替换字符 U+FFFD（解码失败标记）',
    advice: '该字符是解码失败的占位符，正文不应包含它。请重新生成这一段并确保使用完整的中文字符。',
  },
  'box-glyph': {
    label: '方框缺字符号',
    advice: '方框是字体缺字的占位符，说明该字符未被正确解码。请改用常用汉字重写该处。',
  },
  'private-use': {
    label: '私用区字符',
    advice: '私用区字符是字体厂商自留区，跨设备显示不一致。请替换为标准字符。',
  },
  'lone-surrogate': {
    label: '孤立代理项（半个代理对）',
    advice: '该位置只剩代理对的一半，是截断或编码错误的痕迹。请重新生成这一段。',
  },
  'control-char': {
    label: '控制字符',
    advice: '正文不应包含控制字符（制表符与换行除外）。请移除该字符。',
  },
  'encoding-mojibake': {
    label: '编码乱码',
    advice: '检测到编码转换残留的乱码片段。请重新生成该处内容。',
  },
}

/** 方框缺字符号：字体未覆盖时呈现的占位符 */
function isBoxGlyph(cp: number): boolean {
  return cp === 0x25a1 || cp === 0x25a0 || cp === 0x25fb || cp === 0x25fc
}

/** 私用区：三个平面（BMP 末尾一个 + 两个扩展平面） */
function isPrivateUse(cp: number): boolean {
  return (cp >= 0xe000 && cp <= 0xf8ff) || (cp >= 0xf0000 && cp <= 0xffffd) || (cp >= 0x100000 && cp <= 0x10fffd)
}

/** 控制字符：制表（0x09）、换行（0x0a）、回车（0x0d）属正文结构，排除；其余 C0/C1 一律拦 */
function isForbiddenControl(cp: number): boolean {
  if (cp === 0x09 || cp === 0x0a || cp === 0x0d) return false
  return (cp >= 0x00 && cp <= 0x08) || (cp >= 0x0b && cp <= 0x0c) || (cp >= 0x0e && cp <= 0x1f) || (cp >= 0x7f && cp <= 0x9f)
}

/** 编码转换残留的典型片段（GBK↔UTF-8 互转产生的可读乱码） */
const MOJIBAKE_MARKERS = ['锟斤拷', '烫烫烫'] as const

function excerptAround(text: string, index: number, radius: number): string {
  const start = Math.max(0, index - radius)
  const end = Math.min(text.length, index + 1 + radius)
  return text.slice(start, end).replace(/[\u0000-\u001F\u007F]/g, ch => `〈${ch.charCodeAt(0).toString(16).toUpperCase()}〉`)
}

function finding(code: TextIntegrityCode, line: number, column: number, cp: number, text: string, index: number): TextIntegrityFinding {
  return {
    code,
    line,
    column,
    codepoint: `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`,
    excerpt: excerptAround(text, index, 8),
  }
}

/**
 * 逐字检查字符完整性。返回全部命中（不早退）：模型需要知道这一段一共有多少处坏点，
 * 只报第一处会让它反复「修一处、再跑一次、又报另一处」。
 *
 * 行列号按 1 基计，与正文体检的 line/column 及编辑器定位一致。
 */
export function inspectText(content: string): TextIntegrityFinding[] {
  const findings: TextIntegrityFinding[] = []
  let line = 1

  // 乱码片段按整串优先匹配：一个「锟斤拷」是 3 个字符的转换残留，逐字判定看不出问题
  for (const marker of MOJIBAKE_MARKERS) {
    let from = 0
    for (;;) {
      const index = content.indexOf(marker, from)
      if (index === -1) break
      const before = content.slice(0, index)
      const lineNo = before.split('\n').length
      const column = index - (before.lastIndexOf('\n') + 1) + 1
      findings.push(finding('encoding-mojibake', lineNo, column, marker.codePointAt(0) ?? 0, content, index))
      from = index + marker.length
    }
  }

  for (let i = 0; i < content.length; i++) {
    const code = content.charCodeAt(i)
    // 高位代理：合法代理对（后随低位代理）整体跳过，两字符一并视为一个码位
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < content.length ? content.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = (code - 0xd800) * 0x400 + (next - 0xdc00) + 0x10000
        if (isPrivateUse(cp)) findings.push(finding('private-use', line, columnOf(content, i), cp, content, i))
        i++
        continue
      }
      // 高位代理无后随低位代理 = 孤立代理项（截断痕迹）
      findings.push(finding('lone-surrogate', line, columnOf(content, i), code, content, i))
      continue
    }
    // 孤立低位代理
    if (code >= 0xdc00 && code <= 0xdfff) {
      findings.push(finding('lone-surrogate', line, columnOf(content, i), code, content, i))
      continue
    }

    const cp = code
    if (cp === 0xfffd) findings.push(finding('replacement-char', line, columnOf(content, i), cp, content, i))
    else if (isBoxGlyph(cp)) findings.push(finding('box-glyph', line, columnOf(content, i), cp, content, i))
    else if (isPrivateUse(cp)) findings.push(finding('private-use', line, columnOf(content, i), cp, content, i))
    else if (isForbiddenControl(cp)) findings.push(finding('control-char', line, columnOf(content, i), cp, content, i))

    if (cp === 0x0a) line++
  }
  return findings
}

/** 列号 = 距本行行首的 UTF-16 码元数 + 1 */
function columnOf(content: string, index: number): number {
  const lastBreak = content.lastIndexOf('\n', index - 1)
  return index - (lastBreak + 1) + 1
}

/** 单条命中的中文呈现（label 与修复建议；label/advice 在此单点定义，见 CODE_TEXT） */
export function textIntegrityMessage(f: TextIntegrityFinding): string {
  const ui = C().uiMessages
  const label = CODE_TEXT[f.code].label
  const advice = CODE_TEXT[f.code].advice
  return `第 ${f.line} 行第 ${f.column} 列：${label}（${f.codepoint}）…${f.excerpt}…　${advice}${ui.textIntegrityRerunHint}`
}