// 导入落盘规范：单一来源决定章节正文的最终文件名。
// 章号四位零填充、卷子目录与章纲同构同名（正文第 1 行的「第N章 标题」标题行由
// shared/chapter-title.ts 装配，序号与标题都以文件名为真源）。
// 纯函数：与被导入的具体小说、真实目录、磁盘 IO 无关，可直接单测。
// 模块内不缓存 C()，需要的取值必须每次读取，避免进程启动或覆盖层替换后读到陈旧值。
import { C } from './app-config.js'
// 章号前缀的四族文法与正文标题行装配、整书导出去序号共用同一份（单一真源在 chapter-title.ts）
import { stripChapterOrderPrefix } from './chapter-title.js'

/** 路径非法字符与控制字符 → _（与旧 import-audit.ts safeStem 同口径）。win32 保留字符集全覆盖。 */
const ILLEGAL_PATH_CHARS = /[\\/:*?"<>|\u0000-\u001f\u007f]/g

/** 标题长度上限（safeStem 截断，按 UTF-16 码元计且不得截断代理对）。 */
export const STEM_MAX_LENGTH = 60

/** 非法字符换 _ + 长度截断（不切开代理对、去掉截断产生的段尾点/空格）+ 空值回落 null。全空返回 null（调用方决定回落策略）。 */
export function safeStem(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const replaced = trimmed.replace(ILLEGAL_PATH_CHARS, '_')
  const sliced = replaced.slice(0, STEM_MAX_LENGTH)
  const lastCode = sliced.charCodeAt(sliced.length - 1)
  // 末码元是高位代理时其配对的低位代理已被截掉：回退一位，避免落盘孤代理非法文件名
  const truncated = lastCode >= 0xd800 && lastCode <= 0xdbff ? sliced.slice(0, -1) : sliced
  const safe = truncated.replace(/[ .]+$/u, '')
  return safe || null
}

/**
 * 章节文件 stem：`NNNN-标题`（章号零填充位数取 chapterLayout.numberDigits，出厂四位）。
 * 步骤：剥章号前缀 → safeStem → 定长补零章号（index 为 0 基）。
 */
export function importChapterFileStem(index: number, title: string): string {
  const safe = safeStem(stripChapterOrderPrefix(title)) ?? '_'
  const digits = C().chapterLayout.numberDigits
  return `${String(index + 1).padStart(digits, '0')}-${safe}`
}

/**
 * 派生命名去重：同名时追加 `-2` / `-3` 后缀，直到不与 used 冲突并登记。
 * used 为可变集合（本函数会写入），调用方负责持久化集合内容。
 */
export function deriveUniqueStem(base: string, used: Set<string>): string {
  let candidate = base
  let suffix = 2
  while (used.has(candidate.toLowerCase())) {
    candidate = `${base}-${suffix}`
    suffix += 1
  }
  used.add(candidate.toLowerCase())
  return candidate
}
