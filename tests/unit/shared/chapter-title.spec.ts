// 章节标题域单测（真源 src/shared/chapter-title.ts）：
// 章号解析（文件名 → 章号 + 标题段）、标题行文法（第N章 标题 的判定与去序号）、
// 序号前缀剥离（导入命名与标题行装配共用）、汉字序号、标题行装配。
//
// 装配用例钉死的是曾经真实发生过的产物形态：模型照抄文件名里的零填充章号，宿主又无条件
// 补一个「第1章」，正文第 1 行于是变成「第1章 0001 我妈说他人不错」——序号重复、且每章
// 都写成第1章。修复后的契约是「序号与标题都以文件名为真源，模型只提供标题文本」。
import { afterEach, describe, expect, it } from 'vitest'
import { C, setAppConstants } from '../../../src/shared/app-config'
import type { AppConstants } from '../../../src/shared/app-constants'
import {
  CHAPTER_ORDER_PREFIX_RE,
  assembleChapterTitle,
  parseChapterNumber,
  splitChapterFileName,
  stripChapterOrderPrefix,
  toChineseNumeral,
} from '../../../src/shared/chapter-title'

const FACTORY = C()

/** 常量快照按用例临时覆盖（测试引导装载的是出厂文件），用完即归位 */
function withConstants(patch: Partial<AppConstants>): void {
  setAppConstants({ ...FACTORY, ...patch } as AppConstants)
}

afterEach(() => setAppConstants(FACTORY))

describe('chapter-title / 章号解析', () => {
  it('四位零填充文件名解析出全局章号', () => {
    expect(parseChapterNumber('0001-开端.txt')).toBe(1)
    expect(parseChapterNumber('0042-转折.md')).toBe(42)
    expect(parseChapterNumber('1234-终章.txt')).toBe(1234)
  })

  it('缺省位数不加位：三位或两位章号同样解析（作者自建文件名不由软件改写）', () => {
    expect(parseChapterNumber('001-开端.txt')).toBe(1)
    expect(parseChapterNumber('7-开端.txt')).toBe(7)
  })

  it('中文数字一并支持', () => {
    expect(parseChapterNumber('一-开端.txt')).toBe(1)
    expect(parseChapterNumber('十二-开端.txt')).toBe(12)
    expect(parseChapterNumber('一百二十三-开端.txt')).toBe(123)
    expect(parseChapterNumber('一千零一-开端.txt')).toBe(1001)
  })

  it('中文数字的两位直写与万级单位同样解析', () => {
    expect(parseChapterNumber('二三-开端.txt')).toBe(23)
    expect(parseChapterNumber('一万-开端.txt')).toBe(10000)
    expect(parseChapterNumber('一万二千-开端.txt')).toBe(12000)
  })

  it('分隔符取自配置：连字符 / 下划线 / 点 / 空格等合法形态都解析，非法形态返回 null', () => {
    expect(parseChapterNumber('0001_开端.txt')).toBe(1)
    expect(parseChapterNumber('0001.开端.txt')).toBe(1)
    expect(parseChapterNumber('0001 开端.txt')).toBe(1)
    expect(parseChapterNumber('0001开端.txt')).toBeNull()
    expect(parseChapterNumber('开端.txt')).toBeNull()
  })

  it('零号与非法值解析不出（非章节文件）', () => {
    expect(parseChapterNumber('0000-开端.txt')).toBeNull()
    expect(parseChapterNumber('正文.txt')).toBeNull()
    expect(parseChapterNumber('0001-开端.txt')).toBe(1)
  })
})

describe('chapter-title / 文件名切分', () => {
  it('章号与标题段一次切出（标题段是章节名真源）', () => {
    expect(splitChapterFileName('0001-我妈说他人不错.txt')).toEqual({ number: 1, title: '我妈说他人不错' })
    expect(splitChapterFileName('0010-嘉合动力.txt')).toEqual({ number: 10, title: '嘉合动力' })
    expect(splitChapterFileName('0001.txt')).toEqual({ number: 1, title: '' })
    expect(splitChapterFileName('0001-')).toEqual({ number: 1, title: '' })
  })

  it('非章节文件（成篇稿）章号与标题段双空', () => {
    expect(splitChapterFileName('正文.txt')).toEqual({ number: null, title: '' })
    expect(splitChapterFileName('第一章.txt')).toEqual({ number: null, title: '' })
    expect(splitChapterFileName('0000-开端.txt')).toEqual({ number: null, title: '' })
  })
})

describe('chapter-title / 剥除章号前缀', () => {
  it('中文数字与阿拉伯数字的「章/节/回/话/幕/折/篇」七族量词全部剥除', () => {
    const cases: Array<[string, string]> = [
      ['第一章 起风', '起风'],
      ['第1章 起风', '起风'],
      ['第 12 节 起风', '起风'],
      ['第三回 起风', '起风'],
      ['第7话 起风', '起风'],
      ['第4幕 起风', '起风'],
      ['第五折 起风', '起风'],
      ['第9篇 起风', '起风'],
    ]
    for (const [input, expected] of cases) {
      expect(stripChapterOrderPrefix(input), input).toBe(expected)
    }
  })

  it('全角数字与零〇两形态', () => {
    expect(stripChapterOrderPrefix('第１２章 起风')).toBe('起风')
    expect(stripChapterOrderPrefix('第一百零二章 起风')).toBe('起风')
    expect(stripChapterOrderPrefix('第〇章 起风')).toBe('起风')
    expect(stripChapterOrderPrefix('第二两章 起风')).toBe('起风')
  })

  it('英文族（大小写不敏感）与罗马数字', () => {
    expect(stripChapterOrderPrefix('Chapter 1 Rise')).toBe('Rise')
    expect(stripChapterOrderPrefix('CHAPTER IV Rise')).toBe('Rise')
    expect(stripChapterOrderPrefix('Ch. III Rise')).toBe('Rise')
    expect(stripChapterOrderPrefix('chapter xi Rise')).toBe('Rise')
  })

  it('编号族三种收尾符号', () => {
    expect(stripChapterOrderPrefix('1. 起风')).toBe('起风')
    expect(stripChapterOrderPrefix('1、起风')).toBe('起风')
    expect(stripChapterOrderPrefix('１．起风')).toBe('起风')
  })

  it('剥空时回落原标题（纯序号标题无更短可读名，章号仍由文件名承担）', () => {
    expect(stripChapterOrderPrefix('第一章')).toBe('第一章')
    expect(stripChapterOrderPrefix('Chapter 5')).toBe('Chapter 5')
    expect(stripChapterOrderPrefix('1.')).toBe('1.')
    expect(stripChapterOrderPrefix('第250章')).toBe('第250章')
  })

  it('非前缀形态与空串原样返回', () => {
    expect(stripChapterOrderPrefix('起风')).toBe('起风')
    expect(stripChapterOrderPrefix('第X章 起风')).toBe('第X章 起风')
    expect(stripChapterOrderPrefix('')).toBe('')
  })

  it('章号前缀必须有分隔边界：正文语词的「第一章的故事 / 第一回合 / 第一节课」不得被截断', () => {
    for (const input of ['第一章的故事', '第一回合的较量', '第一节课的约定', 'Chapter 1的故事', 'Chapter 1st Place']) {
      expect(stripChapterOrderPrefix(input), input).toBe(input)
    }
    expect(CHAPTER_ORDER_PREFIX_RE.test('第一章的故事')).toBe(false)
    expect(CHAPTER_ORDER_PREFIX_RE.test('第一章，起风')).toBe(true)
    // 小数不是编号列表的「1.」前缀
    expect(stripChapterOrderPrefix('1.5公里')).toBe('1.5公里')
  })

  it('正则只锚定行首（不误剥标题中部的序号）', () => {
    expect(CHAPTER_ORDER_PREFIX_RE.test('起风第一章')).toBe(false)
  })
})

describe('chapter-title / 汉字序号', () => {
  it('十位起按中文读法（一十 → 十）', () => {
    expect(toChineseNumeral(1)).toBe('一')
    expect(toChineseNumeral(9)).toBe('九')
    expect(toChineseNumeral(10)).toBe('十')
    expect(toChineseNumeral(11)).toBe('十一')
    expect(toChineseNumeral(20)).toBe('二十')
    expect(toChineseNumeral(99)).toBe('九十九')
  })

  it('百位与千位的中间断零（连续零只留一个）', () => {
    expect(toChineseNumeral(100)).toBe('一百')
    expect(toChineseNumeral(101)).toBe('一百零一')
    expect(toChineseNumeral(110)).toBe('一百一十')
    expect(toChineseNumeral(1005)).toBe('一千零五')
    expect(toChineseNumeral(1010)).toBe('一千零一十')
    expect(toChineseNumeral(9999)).toBe('九千九百九十九')
  })

  it('节单位（万 / 亿）与跨节补零', () => {
    expect(toChineseNumeral(10000)).toBe('一万')
    expect(toChineseNumeral(100000)).toBe('十万')
    expect(toChineseNumeral(1000000)).toBe('一百万')
    expect(toChineseNumeral(10000000)).toBe('一千万')
    expect(toChineseNumeral(100000000)).toBe('一亿')
    expect(toChineseNumeral(100010000)).toBe('一亿零一万')
    expect(toChineseNumeral(12345)).toBe('一万二千三百四十五')
  })

  it('字表表达不了的量级与非正整数回落原值（章节序号到不了那一步）', () => {
    expect(toChineseNumeral(1000000000000)).toBe('1000000000000')
    expect(toChineseNumeral(0)).toBe('0')
    expect(toChineseNumeral(-3)).toBe('-3')
  })
})

describe('chapter-title / 标题行装配', () => {
  it('序号与标题都以文件名为真源：模型照抄零填充章号不再重复', () => {
    expect(assembleChapterTitle('正文/0001-我妈说他人不错.txt', '0001 我妈说他人不错')).toBe('第1章 我妈说他人不错')
    expect(assembleChapterTitle('正文/0001-我妈说他人不错.txt', '第1章 我妈说他人不错')).toBe('第1章 我妈说他人不错')
    expect(assembleChapterTitle('正文/0001-我妈说他人不错.txt', '我妈说他人不错')).toBe('第1章 我妈说他人不错')
  })

  it('模型自拟序号不覆盖文件名章号（每章都写第1章的老问题）', () => {
    expect(assembleChapterTitle('正文/0006-一场雨.txt', '第1章 一场雨')).toBe('第6章 一场雨')
    expect(assembleChapterTitle('正文/0006-一场雨.txt', '0006 一场雨')).toBe('第6章 一场雨')
  })

  it('文件名没有标题段时取模型首行，并剥掉与本章章号重复的序号', () => {
    expect(assembleChapterTitle('正文/0006.txt', '一场雨')).toBe('第6章 一场雨')
    expect(assembleChapterTitle('正文/0006.txt', '第6章 一场雨')).toBe('第6章 一场雨')
    expect(assembleChapterTitle('正文/0006.txt', '0006 一场雨')).toBe('第6章 一场雨')
  })

  it('以数字开头的正当标题不误剥（数值不等于本章章号）', () => {
    expect(assembleChapterTitle('正文/0006.txt', '1988 我想和这个世界谈谈')).toBe('第6章 1988 我想和这个世界谈谈')
  })

  it('卷子目录里的章节同样按文件名装配（取路径末段）', () => {
    expect(assembleChapterTitle('正文/第一卷/0002-雨夜.txt', '第一章 雨夜')).toBe('第2章 雨夜')
  })

  it('标题文本全缺时只留序号行（不产出「第1章 第1章」这种双序号）', () => {
    expect(assembleChapterTitle('正文/0006.txt', '第6章')).toBe('第6章')
    expect(assembleChapterTitle('正文/0006.txt', '0006')).toBe('第6章')
    expect(assembleChapterTitle('正文/0006-一场雨.txt', '第1章')).toBe('第6章 一场雨')
  })

  it('成篇稿等非章节文件不排序号（短篇单篇按原标题行落地）', () => {
    expect(assembleChapterTitle('正文/正文.txt', '雨夜')).toBe('雨夜')
    expect(assembleChapterTitle('正文/正文.txt', '第一章 雨夜')).toBe('第一章 雨夜')
  })

  it('手编的非约定文件名（解析不出章号）原标题行保留', () => {
    expect(assembleChapterTitle('正文/第一章.txt', '第一章 雨夜')).toBe('第一章 雨夜')
  })

  it('numberStyle=chinese 时装配成「第N章」的汉字形态', () => {
    withConstants({ writing: { ...FACTORY.writing, chapterTitle: { ...FACTORY.writing.chapterTitle, numberStyle: 'chinese' } } })
    expect(assembleChapterTitle('正文/0003-雨夜.txt', '第1章 雨夜')).toBe('第三章 雨夜')
    expect(assembleChapterTitle('正文/1024-远行.txt', '远行')).toBe('第一千零二十四章 远行')
  })

  it('分隔符与前缀后缀可配置（真源 constants writing.chapterTitle）', () => {
    withConstants({ writing: { ...FACTORY.writing, chapterTitle: { ...FACTORY.writing.chapterTitle, separator: '　' } } })
    expect(assembleChapterTitle('正文/0002-雨夜.txt', '雨夜')).toBe('第2章　雨夜')
  })
})
