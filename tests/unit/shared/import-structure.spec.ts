/**
 * 单元测试：导入结构识别（六个标题族 / 目录页排除 / 前置非正文段 / 卷级归属）。
 * 真源 src/shared/import-structure.ts，规则全文见仓库根 AGENTS.md §3「外部小说导入」段。
 */
import { describe, it, expect } from 'vitest'
import { assignVolumes, hasStrongTitle, scanStructure, type StructureOptions } from '../../../src/shared/import-structure.js'

const OPTIONS: StructureOptions = {
  headFraction: 0.3,
  minRunLength: 5,
  minTrailingChars: 200,
  trailingLookbackLines: 3,
  prefaceKeywords: ['序', '前言', '版权', '目录', '勘误', '致谢', '后记', '番外', '作者按', '自序'],
  prefaceScanLines: 60,
  bareShortMaxChars: 20,
}

function lines(...values: string[]): string[] {
  return values
}

describe('import-structure / 标题族判别', () => {
  it('chapter-cn 七个量词全部命中', () => {
    const result = scanStructure(lines('第一章 起风', '正文内容。'.repeat(30)), OPTIONS)
    expect(result.titles).toHaveLength(1)
    expect(result.titles[0]!.kind).toBe('chapter-cn')
    expect(result.titles[0]!.text).toBe('起风')
  })

  it('chapter-cn 支持阿拉伯数字 / 全角 / 中文数字', () => {
    const result = scanStructure(lines('第1章 甲', '第２章 乙', '第十二章 丙'), OPTIONS)
    expect(result.titles.map(item => item.text)).toEqual(['甲', '乙', '丙'])
  })

  it('chapter-en 族独立成族（英文章节参与章节边界），Part/Volume 仍归卷族', () => {
    const result = scanStructure(lines('Chapter 1 Rise', 'Part 2 Fall', 'Volume 3 End', '第一卷 开端'), OPTIONS)
    const byLine = new Map(result.titles.map(item => [item.line, item]))
    expect(byLine.get(1)!.kind).toBe('chapter-en')
    expect(byLine.get(1)!.text).toBe('Rise')
    expect(byLine.get(2)!.kind).toBe('volume')
    expect(byLine.get(3)!.kind).toBe('volume')
    // 卷名保留作者原始整行（不剥「第N卷」前缀）：作者写的「第一卷 风起」即卷名本身，
    // 只取序号会丢掉作者给卷起的名字
    expect(byLine.get(4)!.text).toBe('第一卷 开端')
  })

  it('numbered 族要求短标题且不句读收尾', () => {
    const hit = scanStructure(lines('1. 起风', '2. 夜访'), OPTIONS)
    expect(hit.titles.map(item => item.text)).toEqual(['起风', '夜访'])
    const miss = scanStructure(lines('1. 起风了。'), OPTIONS)
    expect(miss.titles.filter(item => item.kind === 'numbered')).toHaveLength(0)
  })

  it('decorated 族覆盖 Markdown / 书名号 / 方括号 / 冒号四种装饰', () => {
    const result = scanStructure(
      lines('## 第一章 起风', '【第二章 夜访】', '《第三章 归途》', '第四章：登高'),
      OPTIONS,
    )
    expect(result.titles.map(item => item.text)).toEqual(['起风', '夜访', '归途', '登高'])
  })

  it('bare-short 降权族只在独立成段时命中', () => {
    const result = scanStructure(lines('', '起风', '', '正文句子。'), OPTIONS)
    const bare = result.titles.filter(item => item.kind === 'bare-short')
    expect(bare).toHaveLength(1)
    expect(bare[0]!.text).toBe('起风')
  })

  it('bare-short 不在强族命中时被 hasStrongTitle 排除', () => {
    const result = scanStructure(lines('', '起风', ''), OPTIONS)
    expect(hasStrongTitle(result.titles)).toBe(false)
  })

  it('正文长句不误判为标题', () => {
    const result = scanStructure(lines('他终于明白那枚玉佩并不是信物而是钥匙。'.repeat(3)), OPTIONS)
    expect(result.titles).toHaveLength(0)
  })
})

describe('import-structure / 目录页排除', () => {
  it('头部连续 5 个标题行 + 后接长段落 → 整段判为目录页并排除', () => {
    const body = '长段落内容。'.repeat(40)
    // 目录页处在真实长文的头部：目录在前，其后是足量正文使前 30% 窗口覆盖目录区
    const toc = ['目录', '第一章 起风', '第二章 夜访', '第三章 归途', '第四章 登高', '第五章 长夜', '第六章 破晓']
    const after: string[] = []
    for (let i = 0; i < 20; i += 1) after.push(body)
    const result = scanStructure(
      lines(...toc, body, '第一章 正章一', body, '第二章 正章二', body, ...after),
      OPTIONS,
    )
    // 连续段含「目录」标题行本身（bare-short 弱族，与 6 条条目相邻成段），故为 7
    expect(result.tocExcludedLines).toBe(7)
    // 被排除的目录行不产生章节候选
    const texts = result.titles.map(item => item.text)
    expect(texts).not.toContain('第一章')
    expect(texts.filter(text => text === '正章一' || text === '正章二')).toHaveLength(2)
  })

  it('连续段后紧跟短文本时不判为目录页（避免误排真实章节）', () => {
    const result = scanStructure(
      lines('第一章 甲', '第二章 乙', '第三章 丙', '第四章 丁', '第五章 戊', '短。'),
      OPTIONS,
    )
    expect(result.tocExcludedLines).toBe(0)
  })

  it('头部连续数不足下限时不做排除', () => {
    const result = scanStructure(
      lines('第一章 甲', '第二章 乙', '第三章 丙', '长段落。'.repeat(40), '第四章 丁', '长段落。'.repeat(40)),
      OPTIONS,
    )
    expect(result.tocExcludedLines).toBe(0)
  })

  it('只在前 30% 区间内查找目录页（正文后段的连续标题不排除）', () => {
    const filler: string[] = []
    for (let i = 0; i < 40; i += 1) filler.push('长段落。'.repeat(40))
    const result = scanStructure(
      lines(...filler, '第一章 甲', '第二章 乙', '第三章 丙', '第四章 丁', '第五章 戊', ...filler),
      OPTIONS,
    )
    expect(result.tocExcludedLines).toBe(0)
  })
})

describe('import-structure / 前置非正文段', () => {
  it('序 / 前言 / 版权 / 致谢 命中后不进入章节候选', () => {
    const result = scanStructure(
      lines('自序', '长段落。'.repeat(40), '第一章 甲', '长段落。'.repeat(40), '第二章 乙', '长段落。'.repeat(40)),
      OPTIONS,
    )
    expect(result.prefaceLines).toContain(1)
    expect(result.titles.map(item => item.line)).not.toContain(1)
  })

  it('章节标题本身不算前置非正文段', () => {
    const result = scanStructure(
      lines('第一章 起风', '长段落。'.repeat(40), '第二章 夜访', '长段落。'.repeat(40)),
      OPTIONS,
    )
    expect(result.prefaceLines).toHaveLength(0)
  })

  it('「目录」字样出现在正文中间不作前置段（只在文件开头 60 行内判）', () => {
    const filler: string[] = []
    for (let i = 0; i < 70; i += 1) filler.push('长段落。'.repeat(30))
    const result = scanStructure(lines(...filler, '目录', '第一章 甲', '长段落。'.repeat(40)), OPTIONS)
    expect(result.prefaceLines).not.toContain(71)
  })

  it('两处前置段各自带正文时都收进清单（行号升序，前置行不进章节候选）', () => {
    const body = '长段落内容。'.repeat(40)
    const result = scanStructure(
      lines('序一', body, '自序', body, '第一章 甲', body, '第二章 乙', body),
      OPTIONS,
    )
    // 「序一」与「自序」都命中 prefaceKeywords 的「序」前缀，各自后接足量正文 → 两行都进清单
    expect(result.prefaceLines).toEqual([1, 3])
    // 前置行即便自身是裸短行候选也不进章节候选
    expect(result.titles.map(item => item.line)).toEqual([5, 7])
    expect(result.titles.map(item => item.text)).toEqual(['甲', '乙'])
    expect(result.tocExcludedLines).toBe(0)
  })

  it('关键词行后紧跟空行 → 前置段扫描就地停断，断点之后的关键词行不再收进清单', () => {
    const result = scanStructure(
      lines('目录', '', '', '', '自序', '长段落内容。'.repeat(40), '第一章 甲', '长段落内容。'.repeat(40)),
      OPTIONS,
    )
    // 第 1 行「目录」后三行皆空 → 无正文可依，就地停断
    expect(result.prefaceLines).toEqual([1])
    // 第 5 行的「自序」落在断点之后，仍按裸短行候选进标题清单
    expect(result.titles.map(item => item.line)).toEqual([5, 7])
    expect(result.titles.map(item => item.text)).toEqual(['自序', '甲'])
  })

  it('标题文本恒非空：裸短行、纯章号行、空行都不产出空 text 条目', () => {
    const body = '长段落内容。'.repeat(40)
    const result = scanStructure(
      lines('', '第一章', '正文 第1章', '【第二章】', '1.', '1、起风', '第四章：', '短。', body),
      OPTIONS,
    )
    // 纯章号行被剥到空后回落原串（stripChapterOrderPrefix 的 || original 兜底）
    expect(result.titles.length).toBeGreaterThan(0)
    expect(result.titles.every(item => item.text.trim().length > 0)).toBe(true)
    expect(result.titles.map(item => item.text)).toContain('第一章')
    expect(result.titles.map(item => item.text)).toContain('起风')
  })
})

describe('import-structure / 卷级归属', () => {
  it('卷头行划界，其后章节继承该卷（卷名保留作者原始整行）', () => {
    const body = '长段落。'.repeat(40)
    const scanned = assignVolumes(
      scanStructure(
        lines(
          '第一章 甲', body,
          '第一卷 开端', body,
          '第二章 乙', body,
          '第二章 丙', body,
          '第二卷 收束', body,
          '第三章 丁', body,
        ),
        OPTIONS,
      ).titles,
    )
    const volumeOf = (text: string): string | undefined => scanned.find(item => item.text === text)?.volume
    expect(volumeOf('甲')).toBeUndefined()
    expect(volumeOf('乙')).toBe('第一卷 开端')
    expect(volumeOf('丙')).toBe('第一卷 开端')
    expect(volumeOf('丁')).toBe('第二卷 收束')
  })

  it('无卷头时 volume 全部为 undefined（调用方归根卷）', () => {
    const scanned = assignVolumes(scanStructure(lines('第一章 甲', '第二章 乙'), OPTIONS).titles)
    expect(scanned.every(item => item.volume === undefined)).toBe(true)
  })
})
