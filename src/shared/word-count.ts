// 小说平台字数统计（单一真源）
//
// 口径（与主流网文平台后台一致：起点/阅文、番茄、七猫，以及 WPS / Word 的中文计数）：
// 1. 汉字、平假名、片假名、谚文、片假名中点：每字符计 1 字
// 2. 连续拉丁字母（含词内撇号 / 连字符，如 don't、state-of-the-art）：整串计 1 字
// 3. 连续数字（含小数点 / 千分位分隔符，如 3.14、1,000）：整串计 1 字
// 4. 标点与其他符号（，。！？、""''、…—、emoji 等）：每字符计 1 字
// 5. 全部空白（半角空格、全角空格 U+3000、换行、制表符、BOM 等 \s 覆盖的字符）：不计
//
// 全仓唯一的字数实现：编辑器状态栏、目录树字数、底栏正文总字数、章节提交回执、
// 流水线字数判定、导入报告与模型侧 count_words 工具都读本函数，模型看到的数与
// 作者在平台后台看到的数因此恒等。
//
// 分词续接判定（字母词 / 数字串的起始位）由 wordWeightAt 单一实现，字数里程碑
// （word-milestones）复用同一函数定位，两处不再各写一份会静默漂移的分支。

/** CJK 表意文字与假名 / 谚文（片假名中点 U+30FB Script=Common，显式并入） */
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30FB]/u
/** 字母与组合记号（\p{M} 的分解形式附加符与基字符合计一字，故并入字母词） */
const LETTER_MARK_RE = /[\p{L}\p{M}]/u
/** 数字（\p{N} 含 Nl 汉字数字 〇 / 〸〹〺） */
const NUMBER_RE = /\p{N}/u
/** 词内符号：撇号与连字符族（不拆开 don't / state-of-the-art） */
const INTRA_WORD_RE = /['’‘-]/u
/** 数字串内分隔符：小数点与千分位逗号（3.14 / 1,000 整串计 1 字） */
const DIGIT_SEP_RE = /[.,]/u
/** 空白全集：与 JS \s 同集，覆盖全角空格 U+3000、NBSP、零宽不换行空格 U+FEFF */
const WHITESPACE_RE = /\s/u

/** ASCII 字母判定（a-zA-Z：ASCII 区内 \p{L} 的全部成员，与 LETTER_MARK_RE 分支等价） */
function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

/** ASCII 数字判定（0-9：ASCII 区内 \p{N} 的全部成员，与 NUMBER_RE 分支等价） */
function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57
}

/** ASCII 空白快路径（制表/换行/垂直制表/换页/回车/空格；其余空白走 WHITESPACE_RE） */
function isAsciiWhitespace(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13)
}

/** 无歧义 CJK 码位区段快路径（与 CJK_CHAR_RE 逐字符等价）：
 *  汉字基本区 U+4E00–9FFF 全部 Script=Han；谚文音节区 U+AC00–D7A3 全部 Script=Hangul；
 *  平假名 U+3041–3096 / 片假名 U+30A1–30FA 为各自 Script 的连续安全段；
 *  U+30FB 片假名中点（・）Script=Common 不被假名 Script 类匹配，CJK_CHAR_RE 已显式并入，
 *  快路径与正则同源同口径（区段外的 3099 浊点/30FC 长音符等 Script≠假名，仍走正则分支判定） */
function isFastCjk(code: number): boolean {
  return (code >= 0x4e00 && code <= 0x9fff)
    || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0x3041 && code <= 0x3096)
    || (code >= 0x30a1 && code <= 0x30fa)
    || code === 0x30fb
}

/** 拉丁字母词续接判定：连续非 CJK 字母 / 组合记号，词内符号可跨链延续。
 *  返回该词串结束后的下标（不含尾随的非延续字符）。 */
function skipLetterRun(text: string, start: number, firstLength: number): number {
  let j = start + firstLength
  const n = text.length
  while (j < n) {
    const ch = charAt(text, j)
    if ((LETTER_MARK_RE.test(ch) && !CJK_CHAR_RE.test(ch)) || INTRA_WORD_RE.test(ch)) { j += ch.length; continue }
    break
  }
  return j
}

/** 数字串续接判定：连续 \p{N} 或 [.,] 分隔符（延续条件不排除 CJK，'1〇5' 整串计 1 字）。 */
function skipNumberRun(text: string, start: number, firstLength: number): number {
  let j = start + firstLength
  const n = text.length
  while (j < n) {
    const ch = charAt(text, j)
    if (NUMBER_RE.test(ch) || DIGIT_SEP_RE.test(ch)) { j += ch.length; continue }
    break
  }
  return j
}

/** ASCII 字母词续接（同 skipLetterRun，ASCII 快路径版：ASCII 字母与 ' - 走码元比较，
 *  遇到非 ASCII 续接字符（café 的 é、don’t 的 ’）交慢路径同一口径判定）。 */
function skipAsciiLetterRun(text: string, start: number): number {
  let j = start + 1
  const n = text.length
  while (j < n) {
    const code = text.charCodeAt(j)
    if (isAsciiLetter(code) || code === 39 /* ' */ || code === 45 /* - */) { j += 1; continue }
    if (code < 128) break
    const ch = String.fromCodePoint(text.codePointAt(j)!)
    if ((LETTER_MARK_RE.test(ch) && !CJK_CHAR_RE.test(ch)) || INTRA_WORD_RE.test(ch)) { j += ch.length; continue }
    break
  }
  return j
}

/** ASCII 数字串续接（同 skipNumberRun 的 ASCII 快路径版）。 */
function skipAsciiNumberRun(text: string, start: number): number {
  let j = start + 1
  const n = text.length
  while (j < n) {
    const code = text.charCodeAt(j)
    if (isAsciiDigit(code) || code === 46 /* . */ || code === 44 /* , */) { j += 1; continue }
    if (code < 128) break
    const ch = String.fromCodePoint(text.codePointAt(j)!)
    if (NUMBER_RE.test(ch) || DIGIT_SEP_RE.test(ch)) { j += ch.length; continue }
    break
  }
  return j
}

/**
 * 文本字数（平台口径，见模块头五条规则）。
 *
 * 先 NFC 归一化：分解形式的组合附加符（如 NFD 假名 + 浊点 U+3099）与基字符合计 1 字，
 * 避免附加符（Script=Inherited，不匹配 CJK_CHAR_RE）进入字母词分支被单独多计 1 字。
 *
 * 性能：编辑器状态栏每次编辑都对全文调用本函数，万字级章节每键 O(n)，故汉字与 ASCII
 * 走码元快路径，仅区段外的非 ASCII 字符才做 Unicode 正则判定与码点分配。
 */
export function countWords(input: string): number {
  const text = input.normalize('NFC')
  let count = 0
  let i = 0
  const n = text.length
  while (i < n) {
    const code = text.charCodeAt(i)
    // CJK 快路径：中文小说正文的绝对主体，省去 String.fromCodePoint 分配与 Unicode 正则 test
    if (isFastCjk(code)) {
      count += 1
      i += 1
      continue
    }
    if (code < 128) {
      if (isAsciiWhitespace(code)) { i += 1; continue }
      // ASCII 字母词 / 数字串各整串计 1 字
      if (isAsciiLetter(code)) { count += 1; i = skipAsciiLetterRun(text, i); continue }
      if (isAsciiDigit(code)) { count += 1; i = skipAsciiNumberRun(text, i); continue }
      // ASCII 标点与其他符号：平台口径计入，每字符 1 字
      count += 1
      i += 1
      continue
    }
    const ch = String.fromCodePoint(text.codePointAt(i)!)
    // 非 ASCII 空白（全角空格、NBSP、BOM 等）：不计
    if (WHITESPACE_RE.test(ch)) { i += ch.length; continue }
    // CJK（快路径区段之外：扩展汉字 / 半角假名等）：每字符计 1 字
    if (CJK_CHAR_RE.test(ch)) {
      count += 1
      i += ch.length
      continue
    }
    // 非 CJK 字母词 / 数字串各整串计 1 字
    if (LETTER_MARK_RE.test(ch)) { count += 1; i = skipLetterRun(text, i, ch.length); continue }
    if (NUMBER_RE.test(ch)) { count += 1; i = skipNumberRun(text, i, ch.length); continue }
    // 其余非 ASCII 标点与符号：每字符计 1 字
    count += 1
    i += ch.length
  }
  return count
}

/** index 处码点字符 */
function charAt(text: string, index: number): string {
  return String.fromCodePoint(text.codePointAt(index)!)
}

/** 回退到 index 前一个完整码点的起始下标（前一码元为低位代理时回退两步）；无前字符返回 -1 */
function prevCharIndex(text: string, index: number): number {
  if (index <= 0) return -1
  const prevUnit = text.charCodeAt(index - 1)
  return prevUnit >= 0xdc00 && prevUnit <= 0xdfff && index >= 2 ? index - 2 : index - 1
}

/**
 * index 处词内符号（撇号 / 连字符族）是否处于字母词内部。
 * 向左跨同类符号回退，遇非 CJK 字母即在词内（don't / state-of-the-art 的 ' 与 - 权重 0）；
 * 左侧是数字或空白则是独立符号（'1-a' 中 - 单独计 1 字，与 countWords 的标点分支同口径）。
 */
function isIntraWordInsideLetterRun(text: string, index: number): boolean {
  let prevIndex = prevCharIndex(text, index)
  while (prevIndex >= 0) {
    const prev = charAt(text, prevIndex)
    if (LETTER_MARK_RE.test(prev) && !CJK_CHAR_RE.test(prev)) return true
    if (!INTRA_WORD_RE.test(prev)) return false
    prevIndex = prevCharIndex(text, prevIndex)
  }
  return false
}

/**
 * index 处数字分隔符（. 与 ,）是否处于数字串内部。
 * 与「数字是否被吞并」共用 isNumberSequenceStart 的同一条回退链：分隔符在串内
 * === 向左走不到非 CJK 数字（汉字数字与分隔符均延续，见该函数注释）。
 * '〇.5' 的 . 左侧是汉字数字（CJK 分支起点、不发起数字串），故 . 是独立符号计 1 字。
 */
function isDigitSepInsideNumberRun(text: string, index: number): boolean {
  return !isNumberSequenceStart(text, index)
}

/**
 * index 处非 CJK 字母是否为字母词序列起始。
 * 对齐 countWords 的字母分支：序列由字母 / 组合记号延续，词内符号 [''‘-] 可跨多个链式延续；
 * 符号仅在左侧仍是序列内字符时延续（'a--b' 为 1 词；'1-a' 中 a 是新序列，'-' 单独计 1 字）。
 */
function isLetterSequenceStart(text: string, index: number): boolean {
  let prevIndex = prevCharIndex(text, index)
  while (prevIndex >= 0) {
    const prev = charAt(text, prevIndex)
    if (LETTER_MARK_RE.test(prev) && !CJK_CHAR_RE.test(prev)) return false
    // 词内符号：继续向左回退，看符号左侧是否仍在字母序列内
    if (INTRA_WORD_RE.test(prev)) {
      prevIndex = prevCharIndex(text, prevIndex)
      continue
    }
    return true
  }
  return true
}

/**
 * index 处数字（含汉字数字）或数字分隔符（. 与 ,）是否为数字串序列外字符。
 * 对齐 countWords 的分支顺序与数字分支续接条件：序列只能由非 CJK 数字发起
 * （CJK 优先命中 CJK 分支按字计 1、不发起数字串，如 '〇1' 中 '1' 为新串）；
 * 但续接条件不排除 CJK——汉字数字与 [.,] 分隔符同样会被数字串吞并（'1〇5'/'1..5' 均为 1 串），
 * 故向左回退遇到二者时需继续回退（其自身可能在串内，也可能是 CJK 分支起始位），
 * 遇非 CJK 数字即判定处于串内；词内符号 [''‘-] 不延续数字（'1-2' 为 2 串）。
 *
 * 数字串的两个左侧判定（数字是否被吞并、分隔符是否在串内）共用本回退链：
 * 分隔符在串内 === 「向左走不到非 CJK 数字即非串外」。两侧各写一份曾令
 * '〇.5'（. 计 0 而 countWords 计 1）静默漂移，今收敛为单一实现。
 */
function isNumberSequenceStart(text: string, index: number): boolean {
  let prevIndex = prevCharIndex(text, index)
  while (prevIndex >= 0) {
    const prev = charAt(text, prevIndex)
    // 非 CJK 数字：必在数字串内（串起始或延续），当前字符被吞并 → 非起始
    if (NUMBER_RE.test(prev) && !CJK_CHAR_RE.test(prev)) return false
    // 汉字数字 / 数字分隔符：自身可能被更左的数字串吞并，也可能是 CJK 分支起始位，继续向左回退
    if (NUMBER_RE.test(prev) || DIGIT_SEP_RE.test(prev)) {
      prevIndex = prevCharIndex(text, prevIndex)
      continue
    }
    return true
  }
  return true
}

/**
 * 单字符的字数权重（0 或 1），与 countWords 的分支顺序及续接条件严格对齐。
 *
 * 空白 = 0；字母词 / 数字串的首字符 = 1、续接字符 = 0；其余（CJK 与标点符号）= 1。
 * 汉字数字（U+3007 〇、U+3038-303A 〸〹〺）同时命中 CJK_CHAR_RE 与 NUMBER_RE：
 * 位于序列起始位时按 CJK 优先分支计 1（'〇1'=2），
 * 位于左侧数字串续接位时被吞并计 0（'1〇'=1、'1〇5'=1、'1.〇'=1）。
 *
 * 字数里程碑（word-milestones）逐字符定位靠本函数，与 countWords 共用同一份续接判定，
 * 杜绝两处各写一份分支而静默漂移（漂移表现为里程碑行号与实际字数不一致）。
 *
 * index 越界（不在 text 内）返回 0：越界处没有可计权重的字符，不抛 RangeError
 * （本函数是导出共享面，调用方未必都像 word-milestones 那样以 i < n 保证在界）。
 *
 * 代理对的后半（前码元为高位代理的低位代理）返回 0：整码点已在高位代理处计过 1 字，
 * countWords 按码点推进永不落在此处，而按码元遍历的调用方命中时计 0 才能保持
 * 「逐字符权重之和恒等于 countWords」的不变量（孤立的低位代理是独立码点，不在其列）。
 */
export function wordWeightAt(text: string, index: number): 0 | 1 {
  if (!Number.isInteger(index) || index < 0 || index >= text.length) return 0
  if (index > 0) {
    const unit = text.charCodeAt(index)
    if (unit >= 0xdc00 && unit <= 0xdfff) {
      const prev = text.charCodeAt(index - 1)
      if (prev >= 0xd800 && prev <= 0xdbff) return 0
    }
  }
  const ch = charAt(text, index)
  if (WHITESPACE_RE.test(ch)) return 0
  // CJK：每字符计 1 字；唯一例外是命中数字串续接条件的汉字数字（被左侧数字串吞并时计 0）
  if (CJK_CHAR_RE.test(ch)) {
    return NUMBER_RE.test(ch) && !isNumberSequenceStart(text, index) ? 0 : 1
  }
  // 非 CJK 字母 / 组合记号：字母词序列（countWords 字母分支，含词内符号续接；
  // 字母续接条件排除 CJK，故本分支无需再排除汉字数字——〇 非 \p{L}，CJK 分支已处理）
  if (LETTER_MARK_RE.test(ch)) {
    return isLetterSequenceStart(text, index) ? 1 : 0
  }
  // 数字：数字串序列（countWords 数字分支，含 [.,] 分隔符续接）
  if (NUMBER_RE.test(ch)) {
    return isNumberSequenceStart(text, index) ? 1 : 0
  }
  // 序列内部的续接符号不另计一字（与 countWords 的续接消耗同源）：
  // 字母词内的撇号 / 连字符、数字串内的小数点与千分位逗号
  if (INTRA_WORD_RE.test(ch) && isIntraWordInsideLetterRun(text, index)) return 0
  if (DIGIT_SEP_RE.test(ch) && isDigitSepInsideNumberRun(text, index)) return 0
  // 其余标点与其他符号：平台口径每字符计 1 字
  return 1
}