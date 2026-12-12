// 中文数字解析（单一真源）：自然序名称比较（第十二章 排在 第三章 之后）与
// 章号前缀解析（`十二-开端` → 12）共用同一份字表与同一套算法。
// 字表真源 defaults/constants.json chineseNumerals 段（工作空间可覆盖）：
//   digits       数位字符，无单位连写按十进制位值解析（二零二四 → 2024）
//   units        节内单位（十/百/千），「十五」式省略数位按 1 计
//   sectionUnits 节单位（万/亿），结算当前节并累加到总数，支持嵌套（一万亿）
// 非法字符或空串返回 null；调用方据此判定「不是中文数字」。
import { C } from './app-config.js'

/** 全部合法字符（digits + units + sectionUnits 的键）：章号正则字符类与数字段切分共用 */
export function chineseNumeralChars(): string {
  const cfg = C().chineseNumerals
  return [...Object.keys(cfg.digits), ...Object.keys(cfg.units), ...Object.keys(cfg.sectionUnits)].join('')
}

/** 中文数字 → 阿拉伯数字；非法字符或空串返回 null。
 *  例：零→0、二三→23（无单位连写按位值）、十五→15、一百二十三→123、
 *  一万二千→12000、一万亿→1000000000000（节单位嵌套） */
export function parseChineseNumeral(text: string): number | null {
  const { digits, units, sectionUnits } = C().chineseNumerals
  const chars = [...text]
  for (const char of chars) {
    if (!(char in digits) && !(char in units) && !(char in sectionUnits)) return null
  }
  if (chars.length === 0) return null
  // 纯数位连写（二零二四 / 二三）：按十进制位值直读，不走单位算法
  if (!chars.some(char => char in units || char in sectionUnits)) {
    return chars.reduce((value, char) => value * 10 + digits[char], 0)
  }
  let total = 0            // 已结算的节单位之和
  let section = 0          // 当前节累计值
  let digit = 0            // 最近读到的数位
  let lastSectionUnit = 0  // 最近结算的节单位（万/亿 嵌套判定）
  for (const char of chars) {
    if (char in digits) {
      digit = digits[char]
      continue
    }
    if (char in units) {
      // 「十五」式开头省略数位按 1 处理
      section += (digit || 1) * units[char]
      digit = 0
      continue
    }
    // 节单位结算：更大节单位嵌套（一万亿）时乘入已结算总量，
    // 否则（一亿二千万）仅把当前节乘单位累加——否则「一万亿」会算成 10000
    const unit = sectionUnits[char]
    if (unit > lastSectionUnit && lastSectionUnit > 0) total = (total + section + digit) * unit
    else total += (section + digit) * unit
    section = 0
    digit = 0
    lastSectionUnit = unit
  }
  return total + section + digit
}
