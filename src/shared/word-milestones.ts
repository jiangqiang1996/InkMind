// 字数里程碑标记：找出每 N 字所在的行（出厂 N = 500）。
// 用于 CodeMirror 行号槽的里程碑标记（“第 5 行某字使累计字数过 500 → 第 5 行行号特殊标记”）。
//
// 计数规则不在本文件实现：单字符权重取 shared/word-count 的 wordWeightAt，与编辑器
// 状态栏、模型侧字数工具读同一个 countWords 是同一份规则（平台口径），改口径只改一处。
import { wordWeightAt } from './word-count.js'
import { C } from './app-config.js'

export interface WordMilestone {
  /** 里程碑字数（步长的整数倍） */
  words: number
  /** 1-based 行号：该行内首次达到此字数 */
  line: number
}

/**
 * 逐行扫描累计字数，返回每个步长里程碑首次到达时所在的行。
 *
 * 语义与“某个字以及这个字之前的字数之后为 500 字”一致：以字符粒度累计，
 * 里程碑落在字符 i 上时，标记该字符所在的行。行间换行符不计字数。
 */
export function computeWordMilestones(input: string): WordMilestone[] {
  const milestones: WordMilestone[] = []
  if (!input) return milestones
  // 与 countWords 相同的 NFC 归一化，保证分解形式的组合附加符不会拆成两个字
  const text = input.normalize('NFC')
  let cumulative = 0
  // 步长来自可被工作空间覆盖的常量（覆盖层只校验「非负有限数」）：0/1/0.5 会让
  // nextMilestone 不再有效前进（每字一条 0 里程碑），非整数则产出 2.5 之类标记。
  // 读取处钳制为整数且 ≥2（与 fs/json-ops.ts 的可覆盖常量兜底同口径，不引入硬编码业务值）
  const step = Math.max(2, Math.floor(C().limits.wordMilestoneStep))
  let nextMilestone = step
  let line = 1
  let i = 0
  const n = text.length
  while (i < n) {
    // 按字符推进（保持与 countWords 的“字”粒度一致：本函数只做定位，计数复用其规则）
    const cp = text.codePointAt(i)!
    const ch = String.fromCodePoint(cp)
    // 换行判定与 CodeMirror 行分割口径对齐：\n 与独立 \r（\r\n 只计一次换行）
    if (ch === '\n' || (ch === '\r' && text[i + 1] !== '\n')) {
      line += 1
      i += ch.length
      continue
    }
    const weight = wordWeightAt(text, i)
    if (weight > 0 && cumulative + weight >= nextMilestone) {
      milestones.push({ words: nextMilestone, line })
      nextMilestone += step
      // 同一长字符序列不可能一次跨越多个步长（weight ≤ 1），无需循环。
      // 依赖不变量：wordWeightAt ≤ 1 且 step > 1；调整二者时需改为 while 循环
    }
    cumulative += weight
    i += ch.length
  }
  return milestones
}