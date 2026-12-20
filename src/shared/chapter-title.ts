// 章节标题域单一真源：章号解析、标题行文法、序号前缀剥离与标题行装配。
//
// 为什么序号必须由宿主装配：读者目录、前后章推导、整书导出、目录树寻址四处的「第几章」
// 都以文件名的章号（`0001-我妈说他人不错.txt` → 1）为准。模型自拟序号（每章一律「第1章」）
// 或照抄零填充章号（标题行写成「0001 我妈说他人不错」）都会让正文第 1 行出现重复或错序的
// 章号——曾经的产物形态就是「第1章 0001 我妈说他人不错」。标题行因此是宿主持有的装配件：
// 序号取自文件名的章号，标题取自文件名的标题段，模型只提供标题文本素材。
//
// 序号书写形态由 constants writing.chapterTitle 配置（出厂 arabic = 「第1章」）：
// 网络平台（起点/番茄/七猫）主流是阿拉伯数字「第N章 标题」，四位数章号短一截；
// 汉字「第一章」是出版与传统书稿体例，属作者可选项，一书之内不混用（GB/T 15835 同类别同形式）。
//
// 本模块是纯函数（无 fs / 无 Electron / 无 node 内建依赖），可直接单测：落盘 chokepoint
// （shared/body-format assembleBody）、导入命名（import-naming）、整书导出（book-export）、
// 工作流逐章枚举（work-set-resolver）与写作上下文四件（writing-context）共用同一份文法与章号解析。
import { C } from './app-config.js'
import { chineseNumeralChars, parseChineseNumeral } from './chinese-numeral.js'
import { stripFileExtension } from './file-name.js'

// ── 章号解析（文件名 → 全局章号 + 标题段） ──────────────────────────────

function posix(relPath: string): string {
  return relPath.replace(/\\/g, '/')
}

function escapeForCharClass(text: string): string {
  return text.replace(/[\\\]^-]/g, '\\$&')
}

/** 章号前缀正则：`^(?:(\d+)|([中文数字]+))[分隔符]`。
 *  数字段字符类与分隔符集均取自配置（分隔符真源 chapterLayout.numberSeparators，
 *  中文数字字符类由 chineseNumerals 字表的键派生），工作空间覆盖后即时生效 */
function chapterNumberPattern(): RegExp {
  const cfg = C().chapterLayout
  const separators = cfg.numberSeparators.map(escapeForCharClass).join('')
  return new RegExp(`^(?:(\\d+)|([${escapeForCharClass(chineseNumeralChars())}]+))[${separators}]`)
}

interface ChapterFileName {
  /** 全局章号；解析不出为 null——该文件不是章节（成篇稿 `正文/正文.txt` 等），不参与前后章推导 */
  number: number | null
  /** 章号与分隔符之后的标题段（`0001-开端` → `开端`）；无章号或无标题段时为空串 */
  title: string
}

/**
 * 章节文件名切分：`NNNN-标题.txt` → `{ number, title }`。
 * 章号阿拉伯数字与中文数字一并支持（`7-开端`、`十二-开端` 同解），位数固定不随章数再加位
 * （出厂四位零填充）。扩展名整体算一个分隔符候选：`0001.txt` 同样解析出章号 1。
 */
export function splitChapterFileName(fileName: string): ChapterFileName {
  const stem = stripFileExtension(fileName)
  const pattern = chapterNumberPattern()
  const matched = stem.match(pattern) ?? fileName.match(pattern)
  if (!matched) return { number: null, title: '' }
  const [, ascii, chinese] = matched
  const parsed = ascii !== undefined ? Number.parseInt(ascii, 10) : chinese === undefined ? null : parseChineseNumeral(chinese)
  // 解析不出或算出 0（零/〇）都不是有效章号：此时该文件不是章节，标题段一并作废
  const number = parsed !== null && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
  return { number, title: number === null ? '' : stem.slice(matched[0].length) }
}

/** 章号解析：文件名 → 全局章号；解析不出即该文件不是章节（成篇稿等）。 */
export function parseChapterNumber(fileName: string): number | null {
  return splitChapterFileName(fileName).number
}

/**
 * 标题前导章节序号（第N章/节/回/话/幕/折/篇、Chapter/Part/Volume N、Ch. N、N. 四族）：
 * 文件名已带连续章号，标题再带同一序号即同一位章序出现两次（0001-第一章 起风）。
 * 只锚定行首，不误剥标题中部的序号（「起风第一章」不受影响）。
 */
const CHAPTER_TITLE_MARK_END = String.raw`(?=$|[\s：:、，,。.!！?？.．\-—·])`
const CHAPTER_TITLE_MARK_SOURCE = String.raw`第\s*[\d０-９一二三四五六七八九十百千万零〇两]+\s*[章节回话幕折篇]${CHAPTER_TITLE_MARK_END}|[Cc][Hh][Aa][Pp][Tt][Ee][Rr]\s*[\dIVXLCDMivxlcdm]+\.?${CHAPTER_TITLE_MARK_END}|[Pp][Aa][Rr][Tt]\s*[\dIVXLCDMivxlcdm]+\.?${CHAPTER_TITLE_MARK_END}|[Vv][Oo][Ll][Uu][Mm][Ee]\s*[\dIVXLCDMivxlcdm]+\.?${CHAPTER_TITLE_MARK_END}|[Cc][Hh]\.\s*[\dIVXLCDMivxlcdm]+${CHAPTER_TITLE_MARK_END}`

/** 显式章节标记族（第N章 / Chapter N / Part N / Volume N / Ch. N，**不含** `N、`/`N.` 数字编号形态）。
 *  「首行是否标题素材」的判定用它：数字编号形态必须与裸数字同尺（数值 = 本章章号才算照抄的序号），
 *  凭前缀形态就吞「3. 那年夏天」「1988. 冬」会把正文首段静默吃掉。
 *  标记族之后必须是分隔边界（空白/标点/行尾），否则「第一章的故事」「第一回合」「第一节课」会被误当章号前缀剥掉。 */
export const CHAPTER_TITLE_MARK_RE = new RegExp(`^(?:${CHAPTER_TITLE_MARK_SOURCE})\\s*`)

export const CHAPTER_ORDER_PREFIX_RE =
  new RegExp(`^(?:${CHAPTER_TITLE_MARK_SOURCE}|[\\d０-９]+\\s*[、.．](?![\\d０-９]))\\s*`)

/** 剥除标题前导章号前缀；剥空回落原标题（纯序号标题无更短可读名，章号仍由文件名承担）。 */
export function stripChapterOrderPrefix(value: string): string {
  const original = value.trim()
  if (!original) return original
  return original.replace(CHAPTER_ORDER_PREFIX_RE, '').trim() || original
}

// ── 序号书写形态 ────────────────────────────────────────────────

/** 常量反向表（数字 → 汉字；同一数值取字表首个字符，保证「零」优先于「〇」） */
function reverseNumeralMap(pairs: Readonly<Record<string, number>>): Map<number, string> {
  const map = new Map<number, string>()
  for (const [char, value] of Object.entries(pairs)) {
    if (!map.has(value)) map.set(value, char)
  }
  return map
}

/** 一节（0–9999）的汉字读法：千百年十按位读，跳过数位处补零且连续零只留一个 */
function sectionToChinese(section: number, digits: Map<number, string>, units: Map<number, string>): string {
  const positional = [Math.floor(section / 1000), Math.floor(section / 100) % 10, Math.floor(section / 10) % 10, section % 10]
  const weights = [1000, 100, 10, 1]
  let out = ''
  let pendingZero = false
  for (const [index, digit] of positional.entries()) {
    if (digit === 0) {
      if (out !== '') pendingZero = true
      continue
    }
    if (pendingZero) {
      out += digits.get(0) ?? '零'
      pendingZero = false
    }
    const weight = weights[index]
    // 「第十章」式开头省略数位「一」（一十 → 十），与中文书写习惯一致
    out += out === '' && digit === 1 && weight === 10
      ? units.get(10) ?? '十'
      : `${digits.get(digit) ?? String(digit)}${weight > 1 ? units.get(weight) ?? '' : ''}`
  }
  return out
}

/**
 * 阿拉伯数字 → 中文数字（第一章 形态的序号：二十、一百零五、一万二千）。
 * 与 parseChineseNumeral 同一份字表、同一套节（万/亿）切分；字表表达不了的量级
 * （万亿以上）回落阿拉伯数字——章节序号到不了那一步，回落比产出错字可靠。
 */
export function toChineseNumeral(value: number): string {
  if (value <= 0) return String(value)
  const digits = reverseNumeralMap(C().chineseNumerals.digits)
  const units = reverseNumeralMap(C().chineseNumerals.units)
  const sectionUnits = reverseNumeralMap(C().chineseNumerals.sectionUnits)
  const sections: number[] = []
  for (let rest = value; rest > 0; rest = Math.floor(rest / 10000)) sections.unshift(rest % 10000)
  const unitOf = (index: number): string | undefined => sectionUnits.get(10000 ** (sections.length - 1 - index))
  // 节单位按「四位一节」从右向左配对：末节不需要单位，其余节配不上即超出字表表达范围
  if (sections.slice(0, -1).some((_, index) => unitOf(index) === undefined)) return String(value)
  let out = ''
  for (const [index, section] of sections.entries()) {
    if (section === 0) continue
    // 跨节且本节不满千位（一亿零一万 的「一万」段）要补一个零（十进制读法规则）
    if (out !== '' && section < 1000) out += digits.get(0) ?? '零'
    out += `${sectionToChinese(section, digits, units)}${unitOf(index) ?? ''}`
  }
  return out
}

// ── 标题行装配 ─────────────────────────────────────────────────

/** 剥掉与文件名章号重复的序号（模型照抄零填充章号或自拟序号时的一行归一）。 */
function dropRedundantOrder(line: string, number: number | null): string {
  // 序号只在「文件名已带同一章号」时才算冗余。文件名解析不出章号的文件（成篇稿、短篇单篇、
  // 手编名）里，标题行上的序号是本章唯一的章号信息，剥掉即丢信息——此时原标题行原样落地。
  if (number === null) return line
  if (CHAPTER_ORDER_PREFIX_RE.test(line)) return line.replace(CHAPTER_ORDER_PREFIX_RE, '').trim()
  // 零填充章号裸写形态（`0001 标题`，或整行只有 `0001`）：数值正是本章章号时才剥——
  //  ① 判数值相等而不是「以数字开头就剥」，避免误伤「1988 我想和这个世界谈谈」这类正当标题；
  //  ② 数字段后必须跟空白或行尾，避免把「6号房的客人」削成「号房的客房」。
  const bare = line.match(/^(\d+)([ \t　]+|$)/)
  if (bare !== null && Number.parseInt(bare[1], 10) === number) return line.slice(bare[0].length).trim()
  return line
}

/**
 * 章节标题行装配（正文第 1 行由本函数产出，模型不负责序号）。
 *
 * 两条真源规则：
 *   1. **序号只认文件名的章号**——解析不出章号的文件（成篇稿等非章节文件）不排序号，
 *      原标题行原样落地；短篇单章因此不会被强塞一个「第1章」。
 *   2. **标题只认文件名标题段**——`0001-我妈说他人不错.txt` 的章节名就是「我妈说他人不错」，
 *      与目录树、章纲、整书导出三处同形；文件名没有标题段时才取模型首行，并剥掉与章号
 *      重复的序号（`0001 标题`、`第1章 标题`）。
 *
 * 序号书写形式取 constants writing.chapterTitle（出厂 arabic = 「第1章 标题」，网络平台主流）。
 */
export function assembleChapterTitle(relPath: string, firstLine: string): string {
  const normalized = posix(relPath)
  const fileName = normalized.slice(normalized.lastIndexOf('/') + 1)
  const chapter = splitChapterFileName(fileName)
  const candidate = firstLine.trim()
  const title = (chapter.title || dropRedundantOrder(candidate, chapter.number)).trim()
  if (chapter.number === null) return title
  const cfg = C().writing.chapterTitle
  const number = cfg.numberStyle === 'chinese' ? toChineseNumeral(chapter.number) : String(chapter.number)
  const head = `${cfg.prefix}${number}${cfg.suffix}`
  return title === '' ? head : `${head}${cfg.separator}${title}`
}
