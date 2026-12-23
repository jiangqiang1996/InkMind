/**
 * 小说平台字数统计（单一真源）
 *
 * 覆盖口径：
 * - 汉字/平假名/片假名/谚文：每字符计 1 字
 * - 英文单词（连续字母，含词内撇号/连字符）：每词计 1 字
 * - 数字（连续数字，含小数/千分位分隔符）：每串计 1 字
 * - 标点与其他符号：每字符计 1 字（与起点/番茄/七猫等平台后台一致）
 * - 全部空白：不计
 */
import { describe, it, expect } from 'vitest'
import { countWords, wordWeightAt } from '../../../src/shared/word-count'

describe('countWords', () => {
  // --- 纯中文 ---
  it('纯中文文本：每个汉字计 1 字', () => {
    expect(countWords('你好世界')).toBe(4)
  })
  it('中文含标点：标点逐字计入（与平台后台同口径）', () => {
    expect(countWords('你好，世界！')).toBe(6)
  })
  it('中文含空白：空白不计入', () => {
    expect(countWords('你好 世界\n再见')).toBe(6)
  })

  // --- 纯英文 ---
  it('纯英文单词', () => {
    expect(countWords('hello world')).toBe(2)
  })
  it('英文含词内撇号', () => {
    expect(countWords("don't go")).toBe(2)
  })
  it('英文含连字符', () => {
    expect(countWords('state-of-the-art')).toBe(1)
  })
  it('英文含标点：单词各计 1、逗号与叹号各计 1', () => {
    expect(countWords('Hello, world!')).toBe(4)
  })

  // --- 中英混合 ---
  it('中英混合', () => {
    expect(countWords('hello 世界 world')).toBe(4)
  })
  it('中英混合含标点', () => {
    expect(countWords('hello，世界！world')).toBe(6)
  })

  // --- 数字 ---
  it('纯数字', () => {
    expect(countWords('123')).toBe(1)
  })
  it('小数', () => {
    expect(countWords('3.14')).toBe(1)
  })
  it('千分位', () => {
    expect(countWords('1,000')).toBe(1)
  })
  it('中英数字混合', () => {
    expect(countWords('第1章 世界')).toBe(5)
  })

  // --- 数字序列贪婪消费小数点/逗号分隔符：无论分隔是否规范，整串计 1 词 ---
  it('数字末尾逗号并入同一词', () => {
    expect(countWords('123,')).toBe(1)
  })

  it('连续逗号并入同一数字词', () => {
    expect(countWords('1,,234')).toBe(1)
  })

  it('逗号分组不规范（4 位）仍整串计 1 词', () => {
    expect(countWords('1234,567')).toBe(1)
  })

  it('逗号分组不规范（5 位）仍整串计 1 词', () => {
    expect(countWords('12345,678')).toBe(1)
  })

  // --- 日文假名 ---
  it('平假名', () => {
    expect(countWords('こんにちは')).toBe(5)
  })
  it('片假名', () => {
    expect(countWords('コンニチハ')).toBe(5)
  })

  // --- 韩文谚文 ---
  it('谚文', () => {
    expect(countWords('안녕하세요')).toBe(5)
  })

  // --- 空白 ---
  it('空字符串', () => {
    expect(countWords('')).toBe(0)
  })
  it('仅空白不计、仅标点按符号计入', () => {
    expect(countWords('   \n   ')).toBe(0)
    expect(countWords(',.!?')).toBe(4)
  })
  it('全角空格与零宽不换行空格不计', () => {
    expect(countWords('　　你好　')).toBe(2)
    expect(countWords('你﻿好')).toBe(2)
  })

  // --- 平台口径回归：旧编辑器口径（标点不计）少算标点数 ---
  it('平台口径：中文段落含标点时标点全部计入', () => {
    const text = '你好世界，这是一个测试。'
    expect(countWords(text)).toBe(12) // 10 个汉字 + 逗号 + 句号
  })
  it('平台口径：中英混排按词计、标点逐字计', () => {
    const text = 'hello 世界 world 123'
    // hello=1, 世界=2, world=1, 123=1 → 5（无标点，与旧口径同值）
    expect(countWords(text)).toBe(5)
    expect(countWords(`${text}。`)).toBe(6)
  })

  // --- 标点与其他符号 ---
  it('中文标点逐字计入（顿号、书名号、破折号、省略号）', () => {
    expect(countWords('、。《》——…')).toBe(7)
  })
  it('引号内英文整词计 1，引号本身各计 1', () => {
    expect(countWords('“hello”')).toBe(3)
  })
  it('emoji 每字符计 1 字（代理对按单码点推进）', () => {
    expect(countWords('😀')).toBe(1)
  })

  // --- ASCII 快路径的非 ASCII 续接字符（交正则分支判定，与慢路径同口径） ---
  it('ASCII 词内延续重音字母：café 整词计 1', () => {
    expect(countWords('café')).toBe(1)
    expect(countWords('café olé')).toBe(2)
  })
  it('ASCII 词内延续非 ASCII 撇号 U+2019：don’t 整词计 1', () => {
    expect(countWords('don’t')).toBe(1)
  })
  it('ASCII 词遇 CJK 字符断开：各自独立计数', () => {
    expect(countWords('ab中')).toBe(2)
  })
  it('ASCII 数字串延续非 ASCII 数字（阿拉伯-印度数字）：整串计 1', () => {
    expect(countWords('1٣')).toBe(1)
  })

  // --- 慢路径数字串（非 ASCII 数字发起） ---
  it('慢路径数字串：分隔符延续整串计 1，遇字母断开', () => {
    expect(countWords('٣.٥')).toBe(1)
    expect(countWords('٣ab')).toBe(2)
  })

  // --- 快路径区段外的 CJK（扩展汉字/半角假名/谚文字母）走正则分支 ---
  it('快路径区段外的 CJK 每字符计 1 字（含代理对推进）', () => {
    expect(countWords('ｱｲｳ')).toBe(3) // 半角片假名
    expect(countWords('\u{20000}')).toBe(1) // 扩展 B 区汉字（代理对，按完整码点推进）
    expect(countWords('ㄱ')).toBe(1) // 谚文字母
  })

  // --- NFC 归一：分解形式的组合附加符与基字符合计 1 字 ---
  it('NFD 分解的浊点假名与 NFC 同值（不因附加符多计 1 字）', () => {
    // 源文件本身会被编辑器/仓库归一成 NFC：这里用码位显式构造，避免两个字面量其实是同一串的自证
    const nfc = '\u304C' // が（NFC）
    const nfd = '\u304B\u3099' // か + 浊点（NFD）
    expect(nfd).not.toBe(nfc)
    expect(countWords(nfd)).toBe(countWords(nfc))
  })
})

describe('wordWeightAt', () => {
  const weightSum = (text: string): number => {
    let total = 0
    for (let i = 0; i < text.length;) {
      const cp = text.codePointAt(i)!
      const ch = String.fromCodePoint(cp)
      total += wordWeightAt(text, i)
      i += ch.length
    }
    return total
  }

  it('逐字符权重之和恒等于 countWords（里程碑与字数不会漂移）', () => {
    for (const text of [
      '你好世界，这是一段测试。',
      "don't-know 1..5 1-2 Hello, world!",
      '〇1\n1〇5',
      '😀　你﻿好 abc 123',
      '안녕하세요 こんにちは ｱｲｳ',
    ]) {
      expect(weightSum(text)).toBe(countWords(text))
    }
  })

  it('按码元遍历（含代理对后半）求和仍恒等于 countWords', () => {
    // 现有 weightSum 按码点推进永不落进代理对后半；按码元逐位求和才能覆盖该形态——
    // 低位代理计 0（整码点已在高位代理处计 1），孤立低位代理是独立码点照常计 1
    const unitSum = (text: string): number => {
      let total = 0
      for (let i = 0; i < text.length; i += 1) total += wordWeightAt(text, i)
      return total
    }
    for (const text of ['😀', '👨‍👩‍👧‍👦', 'a😀b\u{20000}c', '\uDE00孤', '😀😀']) {
      expect(unitSum(text)).toBe(countWords(text))
    }
  })

  it('空白权重 0、标点权重 1', () => {
    expect(wordWeightAt('　', 0)).toBe(0)
    expect(wordWeightAt('，', 0)).toBe(1)
    expect(wordWeightAt('\n', 0)).toBe(0)
  })

  it('汉字数字「〇」在序列起始位计 1、被左侧数字串吞并计 0', () => {
    expect(wordWeightAt('〇1', 0)).toBe(1)
    expect(wordWeightAt('1〇5', 1)).toBe(0)
  })

  it('词内符号跨多个同类符号回退仍判在字母词内（a--b 的第二个 - 权重 0）', () => {
    expect(wordWeightAt('a--b', 2)).toBe(0)
    expect(weightSum('a--b')).toBe(countWords('a--b'))
  })

  it('左侧无字母的词内符号按独立符号计 1 字', () => {
    expect(wordWeightAt('-a', 0)).toBe(1)
    expect(countWords('-a')).toBe(2)
  })

  it('左侧无数字的分隔符按独立符号计 1 字（含跨多个分隔符回退到文首）', () => {
    expect(wordWeightAt('.x', 0)).toBe(1)
    expect(weightSum('..')).toBe(countWords('..'))
    expect(countWords('..')).toBe(2)
  })

  it('越界下标返回 0 不抛 RangeError（导出共享面，调用方未必保证在界）', () => {
    expect(wordWeightAt('你好', 2)).toBe(0)
    expect(wordWeightAt('你好', -1)).toBe(0)
    expect(wordWeightAt('你好', 99)).toBe(0)
    expect(wordWeightAt('', 0)).toBe(0)
    expect(wordWeightAt('你好', Number.NaN)).toBe(0)
  })

  it('汉字数字左侧的 ASCII 分隔符是独立符号（不发起数字串，与 countWords 同口径）', () => {
    // 汉字数字走 CJK 分支不发起数字串：其右侧的 . / , 是独立标点，
    // 与「数字串内分隔符权重 0」两侧判定共用同一条回退链，权重和不得漂移
    expect(weightSum('〇.5')).toBe(countWords('〇.5'))
    expect(weightSum('〸,')).toBe(countWords('〸,'))
    expect(weightSum('〇..5')).toBe(countWords('〇..5'))
    expect(weightSum('1〇.5')).toBe(countWords('1〇.5'))
  })

})