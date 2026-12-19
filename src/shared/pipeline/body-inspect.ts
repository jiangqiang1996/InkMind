// 正文检查的单一实现（格式 / 字数 / AI 味三个模式）
//
// 三个消费方共用本模块，判定口径一处：
//   1. 落盘闸门（shared/body-format.ts 的 prepareBodyText/assembleBody）——字符完整性在 text-integrity，
//      装配文法在 body-format；本模块的 body-canonical 检查反向调用 assembleBody 逐字比对，两处共享同一文法
//   2. 流水线程序判定（main/pipeline/checks-host.ts 的 body-format / word-count / ai-flavor）
//   3. 对话内自检工具（inspect_body 工具面，模型侧只开放 format / flavor 两模式）
//
// `words` 模式仅流水线 word-count 判定在用（dsh-tools 的工具层已收窄为 format/flavor），
// 不是可删的死分支——模型侧「字数模式已删除」指的是工具面，不是本求值函数。
//
// 字数口径不在本模块定义：统一走 shared/word-count 的 countWords（平台口径，与编辑器状态栏、
// 目录树字数、章节提交回执、模型侧 count_words 工具同一个函数）。
//
// 统计口径（BodyStats）一律取「全文含章节标题行」，三个模式同源：标题行是本章正文的组成部分，
// 标题里的繁体字与字数都是真实发现。此前 words / flavor 两模式经 bodyText() 剔除标题行，
// 与编辑器状态栏（全文）差一个标题行，模型拿到的数与作者在界面上看到的数对不上——该函数已删除。
// 段落级判定（format 模式的逐行规则）走 splitBodyParagraphs 切出的段，不受此影响。
//
// 纯函数、无 Electron 依赖、无 node 内建模块依赖；繁简字表由调用方注入（出厂数据文件
// defaults/data/chinese-variant-pairs.json，渲染层不加载该数据）。

import { inspectText } from '../text-integrity.js'
import { countWords } from '../word-count.js'
import { assembleBody, isBodyPath } from '../body-format.js'
import { isScriptBodyPath, parseScript } from '../script-format.js'
import { C } from '../app-config.js'

export type BodyInspectMode = 'format' | 'words' | 'flavor'

/** 检查命中项（blockers 决定判定通过与否；candidates 交模型结合语境判断） */
export interface BodyFinding {
  /** 规则 id（判定缺陷的 subject） */
  rule: string
  /** 1 起行号 */
  line: number
  /** 原文摘录 */
  excerpt: string
  /** 修复建议 */
  message: string
}

interface BodyStats {
  /** 字数（平台口径，单一真源 shared/word-count 的 countWords） */
  words: number
  /** 汉字数 */
  han: number
  /** 繁体字命中数 */
  hanTraditional: number
  /** 繁体占全部汉字比例 */
  traditionalRatio: number
  lines: number
}

interface BodyFlavorIssue extends BodyFinding {
  /** 命中类别 */
  category: '词面AI味' | '结构AI味'
  /** 频控词超出每章上限时给出超出的条数 */
  overflow?: number
}

export interface FlavorLexicon {
  /** 千字命中率上限 */
  hitsPer1000Max: number
  /** 单文件输出条目上限 */
  maxIssuesPerFile: number
  /** 命中即候选 */
  phrases: { word: string; suggestion: string }[]
  /** 频控词：超过每章上限才报 */
  frequent: { word: string; max: number; suggestion: string }[]
}

interface BodyInspection {
  mode: BodyInspectMode
  stats: BodyStats
  /** 硬性问题（阻断判定） */
  blockers: BodyFinding[]
  /** 候选项（不计入通过判定） */
  candidates: BodyFinding[]
  words?: { count: number; range: { min: number; max: number }; within: boolean }
  /** 剧本文件（.script）追加结论：场次统计与剧本结构问题 */
  script?: {
    scenes: number
    estimatedSeconds: number
    sceneDurations: Array<{ number: number; seconds: number }>
    characters: string[]
    locations: string[]
    issues: Array<{ severity: string; code: string; message: string; line: number }>
  }
  flavor?: {
    hits: number
    hitsPer1000: number
    threshold: number
    issues: BodyFlavorIssue[]
    /** 因单文件条目上限被截断的命中数 */
    truncated: number
  }
}

export interface BodyInspectOptions {
  /** 字数区间（count_words 工具的区间核对；inspect_body 曾有的 words 模式已删除） */
  range?: { min: number; max: number }
  /** 已解析词库（flavor 模式） */
  lexicon?: FlavorLexicon
  /** 繁体字集合（繁体占比统计与候选项用） */
  traditionalChars?: ReadonlySet<string>
  /** 目标文件相对路径：正文文件据此与落盘装配器逐字比对（标题行/缩进/换行同源） */
  path?: string
}

/**
 * AI 味密度分母：可见字符数（去除全部空白后的字符长度）。
 *
 * 刻意与 countWords 的「字数」口径不同：词库 references/AI特征词库.md（「de-ai-flavor 词库冻结」范围）
 * 的 hitsPer1000Max 按「每千可见字符」标定，分母换成字数
 * 会静默改变那个冻结阈值；两者是不同量纲——字数给作者看，字符数只做密度归一。
 */
function visibleCharsForDensity(text: string): number {
  return text.replace(/\s/g, '').length
}

/** 汉字判定（CJK 统一表意文字基本区 + 扩展 A） */
function isHan(code: number): boolean {
  return (code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf)
}

/** 正文段落切分：标题行 + 各自然段（含起始行号）。
 *  装配后的正文形态固定为「第 1 行标题 / 第 2 行唯一空行 / 其后逐段」，据此把行号映射到段序号，
 *  供 chapter_patch 的定向修复按段替换。 */
export function splitBodyParagraphs(text: string): { title: string; paragraphs: { line: number; text: string }[] } {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  let titleIndex = lines.findIndex(line => line.trim() !== '')
  if (titleIndex < 0) return { title: '', paragraphs: [] }
  const title = lines[titleIndex].trim()
  const paragraphs: { line: number; text: string }[] = []
  for (let i = titleIndex + 1; i < lines.length; i += 1) {
    const trimmed = lines[i].trim()
    if (trimmed === '') continue
    paragraphs.push({ line: i + 1, text: trimmed })
  }
  return { title, paragraphs }
}

// ── 格式判定 ─────────────────────────────────────────────────────────

/** 去掉末尾的单个换行（装配后的正文恒以一个换行收尾，那不是空行） */
function stripTrailingNewline(text: string): string {
  return text.replace(/\r\n$/, '').replace(/\n$/, '')
}

/** 中文正文语境下的标点集（判定「同种标点连续」与「异种标点堆叠」） */
const PUNCTUATION = '，。！？；：、…—～·「」『』（）《》〈〉【】“”‘’'
/** 英文半角标点字符类（构建下方词内标点判定；不再向调用方另行导出同一份字面量） */
const ASCII_PUNCT = /[!-/:-@[-`{-~]/
/** 英文词内半角标点（角色外文台词 / 技术名词属有意穿插）：标点字符类与 ASCII_PUNCT 同一来源 */
const ASCII_IN_WORD = new RegExp(`[A-Za-z][A-Za-z0-9]*${ASCII_PUNCT.source}[A-Za-z0-9]+`)
/** 零宽字符 */
const ZERO_WIDTH = /[‌‍﻿]/
/** Markdown 标记行首形态
 *
 *  有序列表只认 **1–3 位**序号（`1.` / `10.` / `100.`）：Markdown 的有序列表就是短序号，
 *  而中文小说正文里以年份开头的段落（`1988. 冬`、`1999. 那年夏天`）是常态散文。
 *  旧的 `\d+\.` 会把这类段落判成 Markdown 硬失败——与装配器「数字编号形态只有数值等于
 *  本章章号、或与文件名标题同文时才当标题行消费，否则整段保留为正文」的既定裁决直接冲突：
 *  装配器刻意保留的正文段，落盘后必然被同一套门禁拒收（`body-format.spec.ts` 的
 *  「1988. 冬天来得早。」即钉住这条保留语义）。3 位上限仍覆盖 999 项的有序列表。 */
const MARKDOWN_LINE = /^\s*(#{1,6}\s|>\s|[-*+]\s|\d{1,3}\.\s|\|)/
/** Markdown 行内强调 / 代码 */
const MARKDOWN_INLINE = /(\*\*[^*\n]+\*\*|__[^_\n]+__|`[^`\n]+`|!?\[[^\]\n]*\]\([^)\n]+\)|(?<!\*)\*[^*\n]+\*(?!\*)|~~[^~\n]+~~)/
/** HTML 标签 */
const HTML_TAG = /<\/?[a-zA-Z][^>\n]{0,64}>/
/** 常见 emoji 区段（代理对） */
const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/u
/** 全角字母与数字 */
const FULLWIDTH_ALNUM = /[Ａ-Ｚａ-ｚ０-９]/

/** 中文标点收尾集合（断句判定的标点边界） */
const SENTENCE_PUNCT = '，。！？；：…—）】」』'

function excerptAround(line: string, index: number, length: number, radius = 10): string {
  const start = Math.max(0, index - radius)
  return line.slice(start, index + length + radius)
}

/** 剧本格式判定（.script）：按 script-format 解析器出结构问题，字符完整性同源；
 *  不套用小说正文的标题行/缩进/空行规则（剧本头与场次块是独立文法）。 */
function inspectScriptBodyFormat(text: string, options: BodyInspectOptions): BodyInspection {
  const blockers: BodyFinding[] = []
  const candidates: BodyFinding[] = []
  for (const finding of inspectText(text)) {
    blockers.push({
      rule: 'character-integrity',
      line: finding.line,
      excerpt: finding.excerpt,
      message: `${finding.codepoint} 字符完整性问题（${finding.code}）`,
    })
  }
  const fileName = options.path ? options.path.slice(options.path.lastIndexOf('/') + 1) : undefined
  const doc = parseScript(text, fileName ? { fileName } : {})
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  for (const issue of doc.issues) {
    const lineText = (lines[issue.line - 1] ?? '').trim()
    const finding: BodyFinding = {
      rule: `script-${issue.code}`,
      line: issue.line,
      excerpt: lineText.slice(0, 60),
      message: issue.message,
    }
    if (issue.severity === 'error') blockers.push(finding)
    else candidates.push(finding)
  }
  return {
    mode: 'format',
    stats: computeStats(text, options.traditionalChars),
    blockers,
    candidates,
    script: {
      scenes: doc.stats.scenes,
      estimatedSeconds: doc.stats.estimatedSeconds,
      sceneDurations: doc.stats.sceneDurations,
      characters: doc.stats.characters,
      locations: doc.stats.locations,
      issues: doc.issues.map(issue => ({ severity: issue.severity, code: issue.code, message: issue.message, line: issue.line })),
    },
  }
}

/** 正文格式判定：硬性问题进 blockers，可读性类进 candidates */
function inspectBodyFormat(text: string, options: BodyInspectOptions = {}): BodyInspection {
  if (options.path && isScriptBodyPath(options.path)) return inspectScriptBodyFormat(text, options)
  const blockers: BodyFinding[] = []
  const candidates: BodyFinding[] = []

  // 1. 字符完整性（替换字符 / 私用区 / 孤立代理对 / 控制字符 / 编码乱码）：与落盘闸门同源
  for (const finding of inspectText(text)) {
    blockers.push({
      rule: 'character-integrity',
      line: finding.line,
      excerpt: finding.excerpt,
      message: `${finding.codepoint} 字符完整性问题（${finding.code}）`,
    })
  }

  // 2. 段落之间的多余空行（装配后正文第 2 行是唯一空行）
  // 装配口径下正文以单个换行收尾：末尾这一个换行不算「段落之间的空行」，
  // 否则 body-format 会把每篇合规正文都判成硬性问题。
  const lines = stripTrailingNewline(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  const titleIndex = lines.findIndex(line => line.trim() !== '')
  if (titleIndex >= 0) {
    for (let i = titleIndex + 1; i < lines.length; i += 1) {
      if (lines[i].trim() === '' && i !== titleIndex + 1) {
        blockers.push({
          rule: 'blank-line-in-body',
          line: i + 1,
          excerpt: '',
          message: '正文段落之间不得有空行，删掉空行让段落连续',
        })
      }
    }
  }

  // 行级规则走原文行（stripTrailingNewline 后的逐行切分），不做 trim 重组：
  // trim 会吃掉行尾空白，行尾有空白这条阻断就永远不可能命中（一条永不触发的规则等于假安全感）。
  const contentLines = stripTrailingNewline(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  for (const [offset, line] of contentLines.entries()) {
    const lineNo = offset + 1
    if (/[ \t]+$/.test(line)) {
      blockers.push({ rule: 'trailing-space', line: lineNo, excerpt: line.trim(), message: '行尾有空白，删掉' })
    }
    const multiSpace = line.match(/ {3,}/)
    if (multiSpace && multiSpace.index !== undefined) {
      blockers.push({
        rule: 'multi-space', line: lineNo,
        excerpt: excerptAround(line, multiSpace.index, multiSpace[0].length),
        message: '连续 3 个以上半角空格，改为正常分隔',
      })
    }
    const fw = line.match(FULLWIDTH_ALNUM)
    if (fw && fw.index !== undefined) {
      candidates.push({
        rule: 'fullwidth-alnum', line: lineNo,
        excerpt: excerptAround(line, fw.index, fw[0].length),
        message: `${fw[0]} 是全角字母数字，建议改为半角`,
      })
    }
    if (line.includes('"') || line.includes("'")) {
      const index = Math.max(line.indexOf('"'), line.indexOf("'"))
      candidates.push({
        rule: 'ascii-quote', line: lineNo,
        excerpt: excerptAround(line, Math.max(0, index), 1),
        message: '中文正文出现英文引号，建议改为“”或‘’',
      })
    }
    const zw = line.match(ZERO_WIDTH)
    if (zw && zw.index !== undefined) {
      blockers.push({
        rule: 'zero-width', line: lineNo,
        excerpt: excerptAround(line, zw.index, zw[0].length),
        message: '存在零宽字符，删掉',
      })
    }
    const emoji = line.match(EMOJI)
    if (emoji && emoji.index !== undefined) {
      candidates.push({
        rule: 'emoji', line: lineNo,
        excerpt: excerptAround(line, emoji.index, emoji[0].length),
        message: '正文出现表情符号，建议删掉',
      })
    }
    const html = line.match(HTML_TAG)
    if (html && html.index !== undefined) {
      blockers.push({
        rule: 'html-tag', line: lineNo,
        excerpt: excerptAround(line, html.index, html[0].length),
        message: '正文不得含 HTML 标签，删掉',
      })
    }
    if (MARKDOWN_LINE.test(line) || MARKDOWN_INLINE.test(line)) {
      blockers.push({
        rule: 'markdown-mark', line: lineNo, excerpt: line.slice(0, 40),
        message: '正文不得含 Markdown 标记，提交纯段落文本',
      })
    }
    // 同种标点连续 3 次以上
    const repeated = line.match(new RegExp(`([${PUNCTUATION}])\\1{2,}`))
    if (repeated && repeated.index !== undefined) {
      candidates.push({
        rule: 'repeat-punct', line: lineNo,
        excerpt: excerptAround(line, repeated.index, repeated[0].length),
        message: '同种标点连续 3 次以上，建议缩减为必要的数量',
      })
    }
    // 不同种标点连续堆叠 4 个以上（可读性，交语境判断）
    const stacked = line.match(new RegExp(`[${PUNCTUATION}]{4,}`))
    if (stacked && stacked.index !== undefined) {
      candidates.push({
        rule: 'punct-stacking', line: lineNo,
        excerpt: excerptAround(line, stacked.index, stacked[0].length),
        message: '不同种标点连续堆叠 4 个以上，确认是否标点滥用',
      })
    }
    // 英文词内半角标点与半角连字符（角色外文台词 / 技术名词属有意穿插）
    const asciiInWord = line.match(ASCII_IN_WORD)
    if (asciiInWord && asciiInWord.index !== undefined) {
      candidates.push({
        rule: 'ascii-in-word', line: lineNo, excerpt: asciiInWord[0],
        message: '英文词内半角标点，确认是否为角色外文台词或技术名词',
      })
    }
    // 单行连续 15 字以上无标点（断句可读性，交语境判断）
    for (const [index, segment] of longUnpunctuatedSegments(line)) {
      candidates.push({
        rule: 'long-unpunctuated', line: lineNo,
        excerpt: excerptAround(line, index, segment.length),
        message: `连续 ${segment.length} 字无标点，确认是否需要断句`,
      })
    }
  }

  // 与落盘装配器同源：期望文本由 assembleBody 现场产出，逐字比对即可覆盖标题行、
  // 段落两全角缩进、空行布局与尾随换行——这些规则不再在检查器里各抄一份。
  if (options.path && isBodyPath(options.path)) {
    const expected = assembleBody(options.path, text)
    if (text !== expected) {
      const actualLines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
      const expectedLines = expected.split('\n')
      const limit = Math.max(actualLines.length, expectedLines.length)
      let diffLine = -1
      for (let index = 0; index < limit; index += 1) {
        if ((actualLines[index] ?? '') !== (expectedLines[index] ?? '')) {
          diffLine = index
          break
        }
      }
      if (diffLine >= 0) {
        blockers.push({
          rule: 'body-canonical',
          line: diffLine + 1,
          excerpt: actualLines[diffLine] ?? '',
          message: `正文未按落盘装配形态书写（该行应为「${expectedLines[diffLine] ?? ''}」）`,
        })
      } else {
        blockers.push({
          rule: 'body-canonical-line-ending',
          line: 1,
          excerpt: '',
          message: '正文须使用 LF 换行并以单个换行收尾',
        })
      }
    }
  }

  const stats = computeStats(text, options.traditionalChars)
  if (options.traditionalChars && options.traditionalChars.size > 0 && stats.traditionalRatio > C().bodyInspect.traditionalRatioMax) {
    candidates.push({
      rule: 'traditional-ratio',
      line: 1,
      excerpt: '',
      message: `繁体字占比 ${(stats.traditionalRatio * 100).toFixed(1)}% 超过阈值，确认是整体误用还是刻意穿插`,
    })
  }
  return { mode: 'format', stats, blockers, candidates }
}

/** 连续无标点片段（长度 ≥ 阈值）：返回 [起始下标, 片段] 列表 */
function longUnpunctuatedSegments(line: string): [number, string][] {
  const threshold = C().bodyInspect.longLineNoPunctChars
  const out: [number, string][] = []
  let start = -1
  let length = 0
  for (let i = 0; i <= line.length; i += 1) {
    const ch = line[i] ?? ''
    const breaks = ch === '' || SENTENCE_PUNCT.includes(ch) || /[\s]/.test(ch)
    if (breaks) {
      if (length >= threshold) out.push([start, line.slice(start, start + length)])
      start = -1
      length = 0
      continue
    }
    if (start < 0) start = i
    length += 1
  }
  return out
}

/** 正文统计：字数（平台口径）、汉字数、繁体命中数与占比 */
function computeStats(content: string, traditionalChars?: ReadonlySet<string>): BodyStats {
  let han = 0
  let hanTraditional = 0
  for (const ch of content) {
    const code = ch.codePointAt(0) ?? 0
    if (!isHan(code)) continue
    han += 1
    if (traditionalChars?.has(ch)) hanTraditional += 1
  }
  return {
    words: countWords(content),
    han,
    hanTraditional,
    traditionalRatio: han > 0 ? hanTraditional / han : 0,
    lines: content === '' ? 0 : content.split('\n').length,
  }
}

// ── 字数判定 ─────────────────────────────────────────────────────────

/** 字数判定：字数（平台口径，全文含章节标题行）与区间核对 */
function inspectBodyWords(text: string, options: BodyInspectOptions): BodyInspection {
  const stats = computeStats(text, options.traditionalChars)
  const range = options.range ?? { min: 0, max: Number.POSITIVE_INFINITY }
  const within = stats.words >= range.min && stats.words <= range.max
  return {
    mode: 'words',
    stats,
    blockers: [],
    candidates: [],
    words: { count: stats.words, range, within },
  }
}

// ── AI 味判定 ────────────────────────────────────────────────────────

/** 结构 AI 味行级模式（词库无法表达的形态；命中即候选） */
const STRUCTURE_PATTERNS: { regex: RegExp; name: string; suggestion: string }[] = [
  { regex: /是[^，。！？\n]{1,15}，是[^，。！？\n]{1,15}，更是/g, name: '机械排比（是X，是Y，更是Z）', suggestion: '保留最有力的一项，其余改写' },
  { regex: /[他她](?:知道|明白)，?[^。！？\n]*一切[^。！？\n]*[。！？]?/g, name: '段末总结升华句', suggestion: '删除总结句，让场景自己收束' },
]

/** scan-config 注释里的阈值（词库是阈值唯一真源）：注释缺失、JSON 损坏或阈值非法
 *  一律抛可读中文原因，由调用方（词库解析缓存）留痕并按「词库不可用」降级——
 *  代码内不留第二份缺省值，否则词库调整或损坏时扫描口径会静默漂移且无任何留痕。 */
function flavorScanConfig(markdown: string): { hitsPer1000Max: number; maxIssuesPerFile: number } {
  const configMatch = markdown.match(/<!--\s*scan-config:\s*(\{.*?\})\s*-->/s)
  if (!configMatch) throw new Error('AI 特征词库缺少 scan-config 阈值注释（hitsPer1000Max / maxIssuesPerFile）')
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(configMatch[1]) as Record<string, unknown>
  } catch {
    throw new Error('AI 特征词库 scan-config 阈值注释不是合法 JSON')
  }
  const threshold = (value: unknown, key: string): number => {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`AI 特征词库 scan-config 缺少有效阈值 ${key}`)
    return value
  }
  const hitsPer1000Max = threshold(parsed.hitsPer1000Max, 'hitsPer1000Max')
  const maxIssuesPerFile = threshold(parsed.maxIssuesPerFile, 'maxIssuesPerFile')
  if (hitsPer1000Max < 0 || !Number.isInteger(maxIssuesPerFile) || maxIssuesPerFile <= 0) {
    throw new Error('AI 特征词库 scan-config 阈值范围无效')
  }
  return { hitsPer1000Max, maxIssuesPerFile }
}

/** 词库解析：`<!-- scan-config: {...} -->` 注释行 + 三节表格（前两节进扫描，第三节仅参考不扫描） */
export function parseFlavorLexicon(markdown: string): FlavorLexicon {
  const config = flavorScanConfig(markdown)
  const phrases: { word: string; suggestion: string }[] = []
  const frequent: { word: string; max: number; suggestion: string }[] = []
  let section: 'phrase' | 'frequent' | 'reference' | null = null
  for (const rawLine of markdown.split('\n')) {
    const line = rawLine.trim()
    if (!line.startsWith('#')) {
      if (!line.startsWith('|')) continue
      const cells = line.split('|').slice(1, -1).map(cell => cell.trim())
      if (cells.length < 2) continue
      // 表格分隔行（|---|---|）不是数据行：当词条收进去，扫描器会去正文里找字面量「---」并误报
      if (cells.every(cell => /^:?-{3,}:?$/.test(cell))) continue
      if (section === 'phrase') {
        const [word, suggestion] = cells
        if (word && suggestion && word !== '词条') phrases.push({ word, suggestion })
      } else if (section === 'frequent' && cells.length >= 3) {
        const [word, max, suggestion] = cells
        if (word && suggestion && word !== '词' && /^\d+$/.test(max)) {
          const parsedMax = Number(max)
          if (Number.isSafeInteger(parsedMax) && parsedMax > 0) frequent.push({ word, max: parsedMax, suggestion })
        }
      }
      continue
    }
    if (line.includes('命中即候选')) section = 'phrase'
    else if (line.includes('频控词') && line.includes('## ')) section = 'frequent'
    else if (line.includes('书面语替换参考')) section = 'reference'
  }
  if (phrases.length === 0 && frequent.length === 0) throw new Error('AI 特征词库无可解析词条（表格格式被破坏）')
  return { ...config, phrases, frequent }
}

/** 单行命中区间归并（最长优先、重叠去重，避免长词条内部的短词条重复计数） */
function collectLineMatches(line: string, lexicon: FlavorLexicon): { start: number; end: number; name: string; category: '词面AI味' | '结构AI味'; suggestion: string }[] {
  const matches: { start: number; end: number; name: string; category: '词面AI味' | '结构AI味'; suggestion: string }[] = []
  for (const { word, suggestion } of lexicon.phrases) {
    let from = 0
    for (;;) {
      const index = line.indexOf(word, from)
      if (index === -1) break
      matches.push({ start: index, end: index + word.length, name: word, category: '词面AI味', suggestion })
      from = index + word.length
    }
  }
  for (const pattern of STRUCTURE_PATTERNS) {
    for (const match of line.matchAll(pattern.regex)) {
      matches.push({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length, name: pattern.name, category: '结构AI味', suggestion: pattern.suggestion })
    }
  }
  matches.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start))
  const kept: typeof matches = []
  let lastEnd = -1
  for (const match of matches) {
    if (match.start < lastEnd) continue
    kept.push(match)
    lastEnd = match.end
  }
  return kept
}

/** AI 味扫描：命中条目 + 千字命中率 */
function scanFlavor(text: string, lexicon: FlavorLexicon): NonNullable<BodyInspection['flavor']> {
  // 逐行扫描走原文行（不经段落重组）：AI 味命中要给出原文行号，trim 重组会改行号口径。
  // 装配后的正文尾随换行是格式的一部分（stripTrailingNewline），不算一条扫描行。
  const lines = stripTrailingNewline(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  const issues: BodyFlavorIssue[] = []
  let hits = 0
  let truncated = 0
  // 频控词是「单章」口径：全章累计出现次数超过上限才报且每词只报一条（行号取首次命中行）。
  // 单行计数会让分散在多行的重复（AI 味最典型的跨段重复）永远达不到上限，恰是漏检对象。
  const frequentTotals = lexicon.frequent.map(() => ({ count: 0, line: 0, index: 0 }))
  for (const [offset, line] of lines.entries()) {
    const lineNo = offset + 1
    for (const match of collectLineMatches(line, lexicon)) {
      hits += 1
      if (issues.length < lexicon.maxIssuesPerFile) {
        issues.push({
          rule: match.name,
          category: match.category,
          line: lineNo,
          excerpt: excerptAround(line, match.start, match.end - match.start),
          message: match.suggestion,
        })
      } else {
        truncated += 1
      }
    }
    for (const [frequentIndex, entry] of lexicon.frequent.entries()) {
      const at = line.indexOf(entry.word)
      if (at === -1) continue
      const total = frequentTotals[frequentIndex]
      total.count += countOccurrences(line, entry.word)
      if (total.line === 0) {
        total.line = lineNo
        total.index = at
      }
    }
  }
  for (const [frequentIndex, entry] of lexicon.frequent.entries()) {
    const total = frequentTotals[frequentIndex]
    if (total.count <= entry.max) continue
    hits += 1
    if (issues.length < lexicon.maxIssuesPerFile) {
      issues.push({
        rule: entry.word,
        category: '词面AI味',
        line: total.line,
        excerpt: excerptAround(lines[total.line - 1] ?? '', total.index, entry.word.length),
        message: `${entry.suggestion}（本章已出现 ${total.count} 次，每章上限 ${entry.max} 次）`,
        overflow: total.count - entry.max,
      })
    } else {
      truncated += 1
    }
  }
  const visible = visibleCharsForDensity(text)
  const hitsPer1000 = visible > 0 ? Math.round((hits / visible) * 1000 * 100) / 100 : 0
  return { hits, hitsPer1000, threshold: lexicon.hitsPer1000Max, issues, truncated }
}

/** 子串不重叠出现次数 */
export function countOccurrences(text: string, word: string): number {
  if (!word) return 0
  let count = 0
  let from = 0
  for (;;) {
    const index = text.indexOf(word, from)
    if (index === -1) return count
    count += 1
    from = index + word.length
  }
}

// ── 统一入口 ─────────────────────────────────────────────────────────

/** 按模式分派（word-count 判定、ai-flavor 判定与 inspect_body 工具共用本入口） */
export function inspectBody(text: string, mode: BodyInspectMode, options: BodyInspectOptions = {}): BodyInspection {
  if (mode === 'format') return inspectBodyFormat(text, options)
  if (mode === 'words') return inspectBodyWords(text, options)
  const lexicon = options.lexicon
  if (!lexicon) throw new Error('AI 味判定缺少词库')
  const stats = computeStats(text, options.traditionalChars)
  return {
    mode: 'flavor',
    stats,
    blockers: [],
    candidates: [],
    flavor: scanFlavor(text, lexicon),
  }
}