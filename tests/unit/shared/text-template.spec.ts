/**
 * 文案模板占位符替换（单一实现）
 *
 * 核心契约：函数形式替换——值含 $&/$'/$`/$1/$$ 等 String.replace 特殊替换模式序列时
 * 按字面插入，不被二次解释（替换串语义会让用户/模型自由文本注入式篡改文案）。
 */
import { describe, it, expect } from 'vitest'
import { replacePlaceholder } from '../../../src/shared/text-template'

describe('replacePlaceholder', () => {
  it('常规占位符替换', () => {
    expect(replacePlaceholder('共 {count} 项', '{count}', '3')).toBe('共 3 项')
  })

  it('值含 $& / $` / $\' / $$ 序列时按字面插入，不被解释为替换模式', () => {
    expect(replacePlaceholder('名称：{name}', '{name}', 'a$&b')).toBe('名称：a$&b')
    expect(replacePlaceholder('名称：{name}', '{name}', "x$'y")).toBe("名称：x$'y")
    expect(replacePlaceholder('名称：{name}', '{name}', 'p$`q')).toBe('名称：p$`q')
    expect(replacePlaceholder('名称：{name}', '{name}', '$$10')).toBe('名称：$$10')
  })

  it('同名占位符全部替换（replaceAll 语义）', () => {
    expect(replacePlaceholder('{x} 与 {x}', '{x}', 'v')).toBe('v 与 v')
  })

  it('链式替换按序扫描：前一步插入的字面占位符会被后一步展开（与原链式 .replace 同语义，值里含 $ 序列仍安全）', () => {
    const step1 = replacePlaceholder('路径 {a}', '{a}', '{b} 与 $&')
    expect(step1).toBe('路径 {b} 与 $&')
    expect(replacePlaceholder(step1, '{b}', 'X')).toBe('路径 X 与 $&')
  })

  it('值含 $ 序列的链式替换同样安全', () => {
    const step1 = replacePlaceholder('原因：{reason}', '{reason}', "file '$&' missing")
    expect(step1).toBe("原因：file '$&' missing")
    const step2 = replacePlaceholder(step1, '{port}', '18998')
    expect(step2).toBe("原因：file '$&' missing")
  })
})
