/**
 * 单元测试：导入编码检测（BOM 探测 / 严格解码候选序列 / latin1 可逆回退 / CJK 占比闸门）。
 * 真源 src/shared/import-encoding.ts，规则全文见仓库根 AGENTS.md §3「外部小说导入」段。
 */
import { describe, it, expect } from 'vitest'
import { cjkRatio, detectAndDecode } from '../../../src/shared/import-encoding.js'

const OPTIONS = { candidates: ['utf-8', 'gb18030', 'big5', 'shift_jis'], cjkRatioFloor: 0.55 }
const NO_FLOOR = { candidates: ['utf-8', 'gb18030', 'big5', 'shift_jis'], cjkRatioFloor: 0 }

describe('import-encoding / UTF-8 往返证明', () => {
  it('纯 ASCII 文本判定为 utf-8 且可证明可逆', () => {
    const bytes = Buffer.from('第一章 起风\n他终于明白。\n', 'utf8')
    const result = detectAndDecode(bytes, OPTIONS)
    expect(result.encoding).toBe('utf-8')
    expect(result.provablyLossless).toBe(true)
    expect(result.text).toBe('第一章 起风\n他终于明白。\n')
  })

  it('含 BOM 的 UTF-8 剥离 BOM 后仍判定为 utf-8', () => {
    const body = Buffer.from('正文内容', 'utf8')
    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body])
    const result = detectAndDecode(withBom, OPTIONS)
    expect(result.encoding).toBe('utf-8')
    expect(result.text).toBe('正文内容')
    expect(result.provablyLossless).toBe(true)
  })

  it('非法 UTF-8 字节序列不通过 utf-8 闸门（不静默产出替换字符）', () => {
    // 0xC3 0x28 是典型非法 UTF-8 序列
    const bytes = Buffer.from([0xc3, 0x28, 0xa0, 0xa1])
    const result = detectAndDecode(bytes, NO_FLOOR)
    expect(result.encoding).not.toBe('utf-8')
  })
})

describe('import-encoding / UTF-16 BOM 分支', () => {
  /** 按 UTF-16 码元逐个编码（for...of 按码点迭代会丢掉代理对低位的码元，此处必须按下标走）。 */
  function utf16(text: string, little: boolean): Buffer {
    const out: number[] = []
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i)
      if (little) out.push(code & 0xff, code >> 8)
      else out.push(code >> 8, code & 0xff)
    }
    return Buffer.from(out)
  }

  it('UTF-16LE BOM 采信并剥离', () => {
    const body = utf16('第一章 起风', true)
    const withBom = Buffer.concat([Buffer.from([0xff, 0xfe]), body])
    const result = detectAndDecode(withBom, OPTIONS)
    expect(result.encoding).toBe('utf-16le')
    expect(result.text).toBe('第一章 起风')
    expect(result.provablyLossless).toBe(true)
  })

  it('UTF-16BE BOM 采信并剥离', () => {
    const body = utf16('第三章 夜访', false)
    const withBom = Buffer.concat([Buffer.from([0xfe, 0xff]), body])
    const result = detectAndDecode(withBom, OPTIONS)
    expect(result.encoding).toBe('utf-16be')
    expect(result.text).toBe('第三章 夜访')
  })

  it('UTF-16 代理对（emoji）往返一致', () => {
    const text = '第1章 🌙起风'
    const body = utf16(text, true)
    const withBom = Buffer.concat([Buffer.from([0xff, 0xfe]), body])
    const result = detectAndDecode(withBom, OPTIONS)
    expect(result.text).toBe(text)
    expect(result.provablyLossless).toBe(true)
  })

  it('BOM 前缀 + 奇数字节：fatal 解码失败不抛错，回退 latin1 双射（不中断整次导入）', () => {
    const bytes = Buffer.from([0xff, 0xfe, 0x41])
    const result = detectAndDecode(bytes, OPTIONS)
    expect(result.encoding).not.toBe('utf-16le')
    expect([...result.text].map(char => char.charCodeAt(0))).toEqual([...bytes])
  })

  it('BOM 前缀 + 孤立代理对：fatal 解码失败不抛错，回退 latin1 双射', () => {
    const bytes = Buffer.from([0xff, 0xfe, 0x00, 0xd8])
    const result = detectAndDecode(bytes, OPTIONS)
    expect(result.encoding).not.toBe('utf-16le')
    expect([...result.text].map(char => char.charCodeAt(0))).toEqual([...bytes])
  })
})

describe('import-encoding / 严格解码候选序列', () => {
  /** 用 TextEncoder 的反向能力手工造 GBK 字节（Node 无 gb18030 编码器，故只造可解的最小样本）。 */
  it('候选序列全部失败时回退 latin1 且证明不丢字节（空候选序列是确定性构造）', () => {
    // 实测：0x80-0xFE 各字节在 gb18030/big5 中至少有一个可解，单字节无法构造「全候选非法」；
    // 故以空候选序列驱动到回退分支，断言双射性质
    const bytes = Buffer.from([0x41, 0x80, 0xfe, 0xff, 0x42])
    const result = detectAndDecode(bytes, { candidates: [], cjkRatioFloor: 0 })
    expect(result.encoding).toBe('latin1')
    expect(result.provablyLossless).toBe(true)
    // 关键：0x80 必须映射到 U+0080（0x81）。用 TextDecoder('latin1') 会得到 U+20AC（windows-1252 的欧元）
    expect([...result.text].map(char => char.charCodeAt(0))).toEqual([0x41, 0x80, 0xfe, 0xff, 0x42])
  })

  it('latin1 回退是真正的字节双射（0x80-0x9F 不被重映射）', () => {
    const bytes = Buffer.from([...Array.from({ length: 32 }, (_, index) => 0x80 + index)])
    const result = detectAndDecode(bytes, { candidates: [], cjkRatioFloor: 0 })
    expect([...result.text].map(char => char.charCodeAt(0))).toEqual([...bytes])
    // 与 WHATWG latin1（即 windows-1252）对照：本实现不得把 0x80 变成欧元
    const whatwg = new TextDecoder('latin1').decode(bytes)
    expect(result.text).not.toBe(whatwg)
  })

  it('UTF-8 往返证明优先于 CJK 占比闸门（证明成立的文本不被占比拒）', () => {
    // 1 个汉字 + 99 个 ASCII：CJK 占比 0.01。若闸门先于往返判定，此例会被误拒为乱码
    const payload = Buffer.from(`中${'a'.repeat(99)}`, 'utf8')
    const strict = detectAndDecode(payload, { ...OPTIONS, cjkRatioFloor: 0.99 })
    expect(strict.encoding).toBe('utf-8')
    expect(strict.provablyLossless).toBe(true)
    expect(strict.text).toBe(payload.toString('utf8'))
  })

  it('CJK 占比闸门把低占比解码结果判为乱码并继续下一候选', () => {
    // 实测：0x80 在 gb18030 下逐字节解为 U+20AC（欧元符号），CJK 占比 0/20。
    // 该载荷在 utf-8 下非法（0x80 是非法续字节），只能进候选序列——闸门在此起作用。
    const bytes = Buffer.alloc(20, 0x80)
    const withFloor = detectAndDecode(bytes, { candidates: ['gb18030'], cjkRatioFloor: 0.55 })
    const withoutFloor = detectAndDecode(bytes, { candidates: ['gb18030'], cjkRatioFloor: 0 })
    expect(withoutFloor.encoding).toBe('gb18030')
    expect(withFloor.encoding).not.toBe('gb18030')
    // 被闸门跳过后不回退到别的候选，直接进 latin1 双射回退（码点一一对应原字节）
    expect([...withFloor.text].map(char => char.charCodeAt(0))).toEqual([...bytes])
  })

  it('闸门只影响候选选择，不改变已判定文本的码点', () => {
    const chinese = Buffer.from('第一章 起风 他终于明白那枚玉佩并不是信物', 'utf8')
    const high = detectAndDecode(chinese, { ...OPTIONS, cjkRatioFloor: 0.99 })
    expect(high.encoding).toBe('utf-8')
    expect(high.provablyLossless).toBe(true)
  })

  it('shift_jis 候选：日文正文过 CJK 占比闸门并被采信（假名计入 CJK 族）', () => {
    // 0x94 0x4C 是「猫」的 SHIFT_JIS 码（不是 0x94 0xAA——那是「八」）；
    // 整句 = 日本語の猫が好き。gb18030 也能严格解出，故候选序只给 shift_jis 以隔离该候选的能力
    const bytes = Buffer.from([
      0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea, 0x82, 0xcc, 0x94, 0x4c, 0x82, 0xaa, 0x8d, 0x44, 0x82, 0xab,
    ])
    const result = detectAndDecode(bytes, { candidates: ['shift_jis'], cjkRatioFloor: 0.55 })
    expect(result.encoding).toBe('shift_jis')
    expect(result.text).toBe('日本語の猫が好き')
    expect(result.provablyLossless).toBe(false)
  })
})

describe('import-encoding / 边界与统计', () => {
  it('空输入直接返回空文本（不触发任何候选）', () => {
    const result = detectAndDecode(Buffer.alloc(0), OPTIONS)
    expect(result.text).toBe('')
    expect(result.encoding).toBe('utf-8')
    expect(result.provablyLossless).toBe(true)
  })

  it('CJK 占比：中文近 1，纯 ASCII 1，符号串 0', () => {
    expect(cjkRatio('第一章起风他明白')).toBe(1)
    expect(cjkRatio('abc')).toBe(1)
    expect(cjkRatio('♪♫※§')).toBe(0)
    expect(cjkRatio('   ')).toBe(0)
  })

  it('CJK 占比：假名与谚文同属 CJK 族（日文/韩文正文不被当乱码）', () => {
    expect(cjkRatio('ひらがなとカタカナ')).toBe(1)
    expect(cjkRatio('한국어 문장입니다')).toBe(1)
    expect(cjkRatio('中文かなハングルABC')).toBe(1)
    // 非 CJK 的西里尔字母与 emoji 仍不计入——闸门的判别力不因放宽语种而失效
    // （ASCII 可见字符照旧计入，那里是正常英文正文，不是乱码特征）
    expect(cjkRatio('Привет 🌙')).toBe(0)
    expect(cjkRatio('é')).toBe(0)
  })
})
