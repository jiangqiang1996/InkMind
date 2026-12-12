// 字符完整性闸门（shared/text-integrity）：各码位族命中 + 行列定位 + 全通过路径。
// 落盘 chokepoint 与章节事务装配器共用本模块，故纯函数级用例即可覆盖行为契约；
// 集成层另有章节事务 spec 钉住「命中即拒收、磁盘不动」的端到端语义。
import { describe, it, expect } from 'vitest'
import { inspectText, textIntegrityMessage } from '../../../src/shared/text-integrity'
import { C } from '../../../src/shared/app-config'

describe('inspectText', () => {
  it('干净文本零命中', () => {
    expect(inspectText('　　他推开门，屋里没有人。')).toEqual([])
    expect(inspectText('　　正常段落，第二段。\n')).toEqual([])
  })

  it('替换字符 U+FFFD 命中并定位行列', () => {
    const findings = inspectText('第一段。\n第二段有�坏点。')
    expect(findings).toHaveLength(1)
    expect(findings[0].code).toBe('replacement-char')
    expect(findings[0].codepoint).toBe('U+FFFD')
    expect(findings[0].line).toBe(2)
    // 「第二段有」4 字之后即为命中位（1 基列号）
    expect(findings[0].column).toBe(5)
  })

  it('方框缺字符号四个码位全部命中', () => {
    for (const ch of ['□', '■', '◻', '◼']) {
      const findings = inspectText(`段落${ch}尾`)
      expect(findings.map(f => f.code)).toEqual(['box-glyph'])
      expect(findings[0].codepoint).toBe(`U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`)
    }
  })

  it('私用区字符命中（BMP 与两个扩展平面各一）', () => {
    const bmp = inspectText('字符')
    expect(bmp.map(f => f.code)).toEqual(['private-use'])
    expect(bmp[0].codepoint).toBe('U+E000')
    // 扩展平面私用区走代理对路径，码位按完整代理对解出
    const astral = inspectText('字\u{F0000}符')
    expect(astral.map(f => f.code)).toEqual(['private-use'])
    expect(astral[0].codepoint).toBe('U+F0000')
  })

  it('孤立代理项命中（高代理无后随低代理、低代理无前导高代理）', () => {
    const high = inspectText('前\ud800后')
    expect(high.map(f => f.code)).toEqual(['lone-surrogate'])
    expect(high[0].codepoint).toBe('U+D800')
    const low = inspectText('前\udc00后')
    expect(low.map(f => f.code)).toEqual(['lone-surrogate'])
    expect(low[0].codepoint).toBe('U+DC00')
  })

  it('合法代理对（emoji 平面字符）不误报', () => {
    expect(inspectText('正常😀文本')).toEqual([])
  })

  it('控制字符命中，制表与换行豁免', () => {
    expect(inspectText('前后').map(f => f.code)).toEqual(['control-char'])
    expect(inspectText('制表\t与换行\n不报')).toEqual([])
  })

  it('编码乱码片段按整串命中一次', () => {
    const findings = inspectText('前面的字锟斤拷后面的字')
    expect(findings).toHaveLength(1)
    expect(findings[0].code).toBe('encoding-mojibake')
  })

  it('多处命中全部返回（模型据此一次性修完，不必逐个试）', () => {
    const findings = inspectText('一�二�三□')
    expect(findings.map(f => f.code)).toEqual(['replacement-char', 'replacement-char', 'box-glyph'])
  })

  it('行号随换行推进', () => {
    const findings = inspectText('一\n二\n三�')
    expect(findings[0].line).toBe(3)
    expect(findings[0].column).toBe(2)
  })

  it('摘录含命中位置上下文', () => {
    const findings = inspectText('前面的文字这里有个�坏字符后面的文字')
    expect(findings[0].excerpt).toContain('�')
  })
})

describe('textIntegrityMessage', () => {
  it('单条命中渲染为「行列 + 标签 + 码位 + 摘录 + 修复建议 + 重生成提示」的可执行中文', () => {
    const [finding] = inspectText('第一段。\n第二段有�坏点。')
    const message = textIntegrityMessage(finding)
    expect(message).toContain('第 2 行第 5 列')
    expect(message).toContain(finding.codepoint)
    expect(message).toContain('�')
    // 修复后重生成是唯一出路（模型拿不到原始字节，只能重新产出该段）
    expect(message).toContain(C().uiMessages.textIntegrityRerunHint)
  })

  it('每个码位族都有可读标签与建议（逐族渲染不出现 undefined 空洞）', () => {
    // 各族代表样本：替换字符 / 方框缺字 / 私用区 / 控制字符 / 孤立高代理 / 编码乱码
    // 各族代表字符：替换字符 / 方框缺字 / 私用区 / 控制字符 / 孤立高代理 / 编码乱码
    const samples = ['\uFFFD', '\u25A1', '\uE000', '\u0007', '\uD800', '前面的字锟斤拷后面的字']
    for (const sample of samples) {
      const [finding] = inspectText(sample)
      expect(finding, JSON.stringify(sample)).toBeTruthy()
      const message = textIntegrityMessage(finding)
      expect(message.length, JSON.stringify(sample)).toBeGreaterThan(10)
      expect(message, JSON.stringify(sample)).not.toContain('undefined')
    }
  })
})