// 导入结构识别（单一真源）：六个标题族、目录页排除、前置非正文段、卷级归属。
// 规则全文见仓库根 AGENTS.md §3 的「外部小说导入」段。
// 纯函数（吃已解码文本 + 已切分行，产出行号级结构结论），零 IO、零模型。

import { isBlankLine, endsWithPunctuation } from './import-text.js'
import { stripChapterOrderPrefix } from './chapter-title.js'

/** 标题族。bare-short 为降权族，仅前三族全空时启用。 */
type TitleKind =
  | 'chapter-cn'
  | 'chapter-en'
  | 'volume'
  | 'numbered'
  | 'decorated'
  | 'bare-short'

export interface TitleLine {
  /** 1 基行号 */
  line: number
  kind: TitleKind
  /** 剥除装饰与章号前缀后的标题文本（已 trim） */
  text: string
  /** 原始行文本（展示与去重用） */
  raw: string
  /** 是否被判定为目录页并排除 */
  excludedAsToc?: boolean
  /** 归属卷名（由 volume-head 上下文回填） */
  volume?: string
}

export interface StructureOptions {
  /** 目录页判定：文件头部比例 */
  headFraction: number
  /** 目录页判定：连续标题行数下限 */
  minRunLength: number
  /** 目录页判定：紧随其后的长段落字符数下限 */
  minTrailingChars: number
  /** 目录页与前置段判定：后接文本的回看行数（constants novelImport.tocDetect.trailingLookbackLines） */
  trailingLookbackLines: number
  /** 前置非正文段关键词 */
  prefaceKeywords: readonly string[]
  /** 前置非正文段：文件头部扫描行数（constants novelImport.preface.scanLines） */
  prefaceScanLines: number
  /** 无序号短行长度上限 */
  bareShortMaxChars: number
}

/** 章节族：第N章/节/回/话/幕/折/篇 */
const CHAPTER_CN_RE = /^第\s*[\d０-９一二三四五六七八九十百千万零〇两]+\s*[章节回话幕折篇]/
/** 卷族：第一卷 / 第X部 */
const VOLUME_CN_RE = /^[第\s]*[\d０-９一二三四五六七八九十百千万零〇两]+\s*[卷部]/
/** 英文章节族：Chapter N / Ch. N（作章节边界） */
const CHAPTER_EN_RE = /^(?:chapter|ch)\s*\.?\s*[\dIVXLCDM]/i
/** 英文卷族：Part N / Volume N（不作章节边界） */
const VOLUME_EN_RE = /^(?:part|volume)\s*\.?\s*[\dIVXLCDM]/i
/** 编号族：1. / 1、 / 1． + 短标题 */
const NUMBERED_RE = /^[\d０-９]+\s*[、.．]\s*(\S.*)$/
/** 装饰族（闭合形）：正文 第X章 / 【第X章】 / 《第X章》 / ※第X章※（必须闭合） */
const DECORATED_CLOSED_RE = /^(?:正文\s*)?[【《※＊*]+\s*(第\s*[\d０-９一二三四五六七八九十百千万零〇两]+\s*[章节回话幕折篇][^】》※＊*]{0,40})[】》※＊*]+\s*$/
/** 装饰族（Markdown 标题形）：## / ### / # 后接第X章（无闭合符） */
const DECORATED_MD_RE = /^[#＃]{1,6}\s*(第\s*[\d０-９一二三四五六七八九十百千万零〇两]+\s*[章节回话幕折篇].{0,40})$/
/** 装饰族（冒号分隔形）：第X章：标题 / 第X章、标题 */
const DECORATED_COLON_RE = /^(第\s*[\d０-９一二三四五六七八九十百千万零〇两]+\s*[章节回话幕折篇])[：:、]\s*(.+)$/

function classifyTitle(text: string): TitleKind | null {
  // 空白行由 scanStructure 的 isBlankLine 先行过滤（同谓词 text.trim().length === 0），
  // 六个标题族正则对空串全部不命中，故此处不再重复判空白
  const trimmed = text.trim()
  if (DECORATED_CLOSED_RE.test(trimmed) || DECORATED_MD_RE.test(trimmed) || DECORATED_COLON_RE.test(trimmed)) {
    return 'decorated'
  }
  if (CHAPTER_CN_RE.test(trimmed)) return 'chapter-cn'
  if (CHAPTER_EN_RE.test(trimmed)) return 'chapter-en'
  if (VOLUME_CN_RE.test(trimmed) || VOLUME_EN_RE.test(trimmed)) return 'volume'
  const numbered = trimmed.match(NUMBERED_RE)
  // 编号族要求短标题：句读收尾者判为正文句，不作标题
  if (numbered && !endsWithPunctuation(numbered[1].trim())) return 'numbered'
  return null
}

/** 裸短行（降权族）：长度上限内、无句读收尾。 */
function isBareShort(text: string, options: StructureOptions): boolean {
  const trimmed = text.trim()
  return trimmed.length > 0 && trimmed.length <= options.bareShortMaxChars && !endsWithPunctuation(trimmed)
}

/** 分隔符前缀（`:：、`）：`第 1 章：标题` 一类写法在剥掉「第 1 章」后会留下一个孤立分隔符。 */
const LEADING_SEPARATOR_RE = /^[：:、]\s*/

/** 单行是否属于强标题族（六族中除 bare-short 外的五族）。bare-short 需要上下文
 *  （裸短行只在独立成段时算候选），单行判定回答不了，调用方按标题文本比对兜底。 */
export function isTitleLine(text: string): boolean {
  return classifyTitle(text) !== null
}

/** 从标题行取标题文本：剥装饰 → 剥章号前缀 → 剥残留分隔符。 */
export function titleTextOf(raw: string): string {
  const trimmed = raw.trim()
  const colon = trimmed.match(DECORATED_COLON_RE)
  if (colon) return stripSeparator(stripChapterOrderPrefix(colon[2]))
  const closed = trimmed.match(DECORATED_CLOSED_RE)
  if (closed) return stripSeparator(stripChapterOrderPrefix(closed[1]))
  const markdown = trimmed.match(DECORATED_MD_RE)
  if (markdown) return stripSeparator(stripChapterOrderPrefix(markdown[1]))
  const numbered = trimmed.match(NUMBERED_RE)
  if (numbered) return stripSeparator(stripChapterOrderPrefix(numbered[1]))
  return stripSeparator(stripChapterOrderPrefix(trimmed))
}

/** 剥残留分隔符；剥空回落原值（纯分隔符标题没有更短可读名） */
function stripSeparator(value: string): string {
  const stripped = value.replace(LEADING_SEPARATOR_RE, '')
  return stripped.trim() || value
}

/**
 * 扫描一个文本文件，产出标题行清单（已判族、已剥标题、已标注卷归属、已排除目录页）。
 * readLine 提供按行号取文本（字节域切片的文本视图）。
 */
export function scanStructure(
  lines: readonly string[],
  options: StructureOptions,
): { titles: TitleLine[]; prefaceLines: number[]; tocExcludedLines: number } {
  const titles: TitleLine[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = i + 1
    const raw = lines[i]
    if (isBlankLine(raw)) continue
    let kind = classifyTitle(raw)
    if (!kind) {
      // 裸短行只在独立成段时算候选（上下有内容行或空行），避免正文短行被吞
      const prev = i > 0 ? lines[i - 1] : ''
      const next = i + 1 < lines.length ? lines[i + 1] : ''
      if (isBareShort(raw, options) && (isBlankLine(prev) || isBlankLine(next))) {
        kind = 'bare-short'
      }
    }
    if (!kind) continue
    // 标题文本恒非空：titleTextOf 的四个装饰捕获组由正则保证非空，
    // 兜底走 stripChapterOrderPrefix（内部 || original 保留原串），空行又已在上面过滤
    const text = titleTextOf(raw)
    titles.push({ line, kind, text, raw: raw.trim() })
  }

  // 装饰族与章节族同形：装饰优先级更高，避免「## 第一章」被当普通编号
  const headLimit = Math.max(1, Math.floor(lines.length * options.headFraction))
  const tocExcluded = excludeTocRun(titles, lines, headLimit, options)

  // 前置非正文段（序/前言/版权/目录/致谢/后记…）单列
  const preface = findPreface(lines, options)
  const remaining = titles.filter(
    title => !title.excludedAsToc && !preface.has(title.line),
  )

  return { titles: remaining, prefaceLines: [...preface].sort((a, b) => a - b), tocExcludedLines: tocExcluded }
}

/**
 * 目录页排除：文件头部存在连续 >= minRunLength 个标题行、且该连续段之后紧跟一个长段落时，
 * 整段判为目录页。被排除行不产生空章，只记数。
 */
function excludeTocRun(
  titles: TitleLine[],
  lines: readonly string[],
  headLimit: number,
  options: StructureOptions,
): number {
  const inHead = titles.filter(title => title.line <= headLimit)
  if (inHead.length < options.minRunLength) return 0
  let excluded = 0
  let index = 0
  while (index < inHead.length) {
    let end = index
    while (end + 1 < inHead.length && inHead[end + 1].line === inHead[end].line + 1) end += 1
    const runLength = end - index + 1
    if (runLength >= options.minRunLength) {
      const afterLine = inHead[end].line + 1
      const trailing = lines.slice(afterLine - 1, afterLine - 1 + options.trailingLookbackLines).join('').trim()
      if (trailing.length >= options.minTrailingChars) {
        for (let i = index; i <= end; i += 1) inHead[i].excludedAsToc = true
        excluded += runLength
      }
    }
    index = end + 1
  }
  return excluded
}

/**
 * 前置非正文段：文件头部扫描窗内、以关键词（序/前言/版权/目录/致谢/后记/番外…）开头的行。
 * 命中即记入（无长度下限——关键词表已足够特异，命中行只有同时是标题行才影响候选剔除）；
 * trailing 只用于「命中行后无任何后文时提前结束扫描」，不做长度闸门。
 */
function findPreface(lines: readonly string[], options: StructureOptions): Set<number> {
  const hit = new Set<number>()
  const limit = Math.min(lines.length, options.prefaceScanLines)
  for (let i = 0; i < limit; i += 1) {
    const text = lines[i].trim()
    if (!text) continue
    const matched = options.prefaceKeywords.some(keyword => text.startsWith(keyword))
    if (!matched) continue
    const trailing = lines.slice(i + 1, i + 1 + options.trailingLookbackLines).join('').trim()
    hit.add(i + 1)
    if (trailing.length === 0) break
  }
  return hit
}

/**
 * 卷级归属回填：按行序把标题行分配到最近的 volume-head 归属；无卷头时全部归根卷（volume 缺省）。
 * volume-head 行本身不作为章节边界。
 */
export function assignVolumes(titles: TitleLine[]): TitleLine[] {
  let current: string | undefined
  return titles.map(title => {
    if (title.kind === 'volume') {
      current = title.text
      return { ...title, volume: current }
    }
    return { ...title, volume: current }
  })
}

/** 是否存在可用的强族命中（bare-short 不计）。 */
export function hasStrongTitle(titles: readonly TitleLine[]): boolean {
  return titles.some(title => title.kind !== 'bare-short')
}
