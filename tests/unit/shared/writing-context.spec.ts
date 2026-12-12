// 写作上下文「四件」纯路径推导单测（章号约定 + 四件推导 + 缺省语义）
// 覆盖：四件推导（命中与各自缺省）、章号空洞取法、下一章现算、章纲↔正文同构映射。
// 章号解析本身迁到 chapter-title.spec.ts（真源与标题行装配同一处）。
import { describe, it, expect } from 'vitest'
import {
  bodyChapterEntry,
  planWritingContext,
  type FourItemKind,
} from '../../../src/shared/writing-context'
import { C } from '../../../src/shared/app-config'

const dirs = C().dirNames

/** 全部缺省的四件输入：用例只覆盖自己关心的那几项 */
function plan(overrides: Partial<Parameters<typeof planWritingContext>[0]> = {}) {
  return planWritingContext({
    anchorRelPath: '',
    bodyFiles: [],
    mainOutlineFiles: [],
    volumeOutlineFiles: [],
    volumeOutlineEntryNames: [],
    chapterOutlineFiles: [],
    ...overrides,
  })
}

/** 按标识取一件（缺件即用例数据写错，直接抛出而非静默 undefined） */
function itemOf(result: ReturnType<typeof plan>, kind: FourItemKind) {
  const found = result.items.find(item => item.kind === kind)
  if (!found) throw new Error(`缺件: ${kind}`)
  return found
}

describe('writing-context / 章节条目', () => {
  it('成篇稿等无章号文件不是章节', () => {
    expect(bodyChapterEntry(`${dirs.mainText}/正文.txt`)).toEqual({ relPath: `${dirs.mainText}/正文.txt`, volume: '', number: null })
    expect(bodyChapterEntry(`${dirs.mainText}/第一章.txt`)).toEqual({ relPath: `${dirs.mainText}/第一章.txt`, volume: '', number: null })
  })
})

describe('writing-context / 卷名推导', () => {
  it('正文/<卷名>/<文件名> 取中间段为卷名', () => {
    expect(bodyChapterEntry(`${dirs.mainText}/第一卷/0001-开端.txt`)).toEqual({
      relPath: `${dirs.mainText}/第一卷/0001-开端.txt`,
      volume: '第一卷',
      number: 1,
    })
  })

  it('无卷（章节直放 正文/ 下）卷名为空', () => {
    expect(bodyChapterEntry(`${dirs.mainText}/0001-开端.txt`).volume).toBe('')
  })

  it('非 正文/ 下的文件不是章节条目', () => {
    expect(bodyChapterEntry(`${dirs.chapterOutline}/0001-开端.md`)).toEqual({
      relPath: `${dirs.chapterOutline}/0001-开端.md`,
      volume: '',
      number: null,
    })
  })
})

describe('writing-context / 同构路径映射', () => {
  it('正文 → 章纲：章纲/ 下与正文同相对路径（章纲是正文的计划层，同 stem 同卷子目录）', () => {
    const planResult = plan({
      anchorRelPath: `${dirs.mainText}/第一卷/0001-开端.txt`,
      chapterOutlineFiles: [`${dirs.chapterOutline}/第一卷/0001-开端.md`],
    })
    const chapterOutline = planResult.items.find(item => item.kind === 'chapterOutline')
    expect(chapterOutline?.paths).toEqual([`${dirs.chapterOutline}/第一卷/0001-开端.md`])
  })
})

describe('writing-context / 四件推导', () => {
  const anchor = `${dirs.mainText}/第一卷/0002-转折.txt`

  it('四件齐备时各自命中（总纲全部文件 + 本卷卷纲 + 本章章纲 + 前后各一章）', () => {
    const result = plan({
      anchorRelPath: anchor,
      bodyFiles: [anchor, `${dirs.mainText}/第一卷/0001-开端.txt`, `${dirs.mainText}/第一卷/0003-收束.txt`],
      mainOutlineFiles: [`${dirs.mainOutline}/a.md`, `${dirs.mainOutline}/b.md`],
      volumeOutlineFiles: [`${dirs.volumeOutline}/第一卷.md`],
      volumeOutlineEntryNames: ['第一卷'],
      chapterOutlineFiles: [`${dirs.chapterOutline}/第一卷/0002-转折.md`],
    })
    expect(result.anchorNumber).toBe(2)
    expect(result.volume).toBe('第一卷')
    expect(itemOf(result, 'mainOutline').paths).toEqual([`${dirs.mainOutline}/a.md`, `${dirs.mainOutline}/b.md`])
    expect(itemOf(result, 'volumeOutline').paths).toEqual([`${dirs.volumeOutline}/第一卷.md`])
    expect(itemOf(result, 'chapterOutline').paths).toEqual([`${dirs.chapterOutline}/第一卷/0002-转折.md`])
    expect(itemOf(result, 'bodyNeighbors').paths).toEqual([
      `${dirs.mainText}/第一卷/0001-开端.txt`,
      `${dirs.mainText}/第一卷/0003-收束.txt`,
    ])
  })

  it('卷纲条目是目录形态时取整棵子树', () => {
    const result = plan({
      anchorRelPath: anchor,
      volumeOutlineFiles: [`${dirs.volumeOutline}/第一卷/结构.md`, `${dirs.volumeOutline}/第一卷/人物.md`],
      volumeOutlineEntryNames: ['第一卷'],
    })
    expect(itemOf(result, 'volumeOutline').paths).toEqual([
      `${dirs.volumeOutline}/第一卷/人物.md`,
      `${dirs.volumeOutline}/第一卷/结构.md`,
    ])
  })

  it('卷子目录名与卷纲条目名不同名时该件缺省（不猜、不提示、不补）', () => {
    const result = plan({
      anchorRelPath: anchor,
      volumeOutlineFiles: [`${dirs.volumeOutline}/第二卷.md`],
      volumeOutlineEntryNames: ['第二卷'],
    })
    expect(itemOf(result, 'volumeOutline').paths).toEqual([])
    expect(itemOf(result, 'volumeOutline').note).toContain('无同名条目')
  })

  it('无卷形态不推导卷纲', () => {
    const result = plan({ anchorRelPath: `${dirs.mainText}/0001-开端.txt`, volumeOutlineEntryNames: ['0001-开端'] })
    expect(itemOf(result, 'volumeOutline').paths).toEqual([])
    expect(itemOf(result, 'volumeOutline').note).toContain('无卷子目录')
  })

  it('总纲目录为空即缺省（缺省即缺省，不生成占位内容）', () => {
    const result = plan({ anchorRelPath: anchor })
    expect(itemOf(result, 'mainOutline').paths).toEqual([])
    expect(itemOf(result, 'mainOutline').note).toContain('缺省')
  })

  it('章纲按同 stem 同卷子目录换扩展名匹配；缺章纲即缺省', () => {
    const withOutline = plan({
      anchorRelPath: anchor,
      chapterOutlineFiles: [`${dirs.chapterOutline}/第一卷/0002-转折.md`, `${dirs.chapterOutline}/第一卷/0009-其它.md`],
    })
    expect(itemOf(withOutline, 'chapterOutline').paths).toEqual([`${dirs.chapterOutline}/第一卷/0002-转折.md`])
    const withoutOutline = plan({ anchorRelPath: anchor })
    expect(itemOf(withoutOutline, 'chapterOutline').paths).toEqual([])
    expect(itemOf(withoutOutline, 'chapterOutline').note).toContain('无同名同卷章纲')
  })

  it('章纲在另一卷下不算本章章纲（同名不同卷即缺省）', () => {
    const result = plan({
      anchorRelPath: anchor,
      chapterOutlineFiles: [`${dirs.chapterOutline}/第二卷/0002-转折.md`],
    })
    expect(itemOf(result, 'chapterOutline').paths).toEqual([])
  })

  it('四件各自独立缺省，互不影响', () => {
    const result = plan({
      anchorRelPath: anchor,
      bodyFiles: [anchor, `${dirs.mainText}/第一卷/0001-开端.txt`],
      chapterOutlineFiles: [`${dirs.chapterOutline}/第一卷/0002-转折.md`],
    })
    expect(itemOf(result, 'mainOutline').paths).toEqual([])
    expect(itemOf(result, 'volumeOutline').paths).toEqual([])
    expect(itemOf(result, 'chapterOutline').paths).toHaveLength(1)
    // 0001 有、0003 没有 → 只命中一侧
    expect(itemOf(result, 'bodyNeighbors').paths).toEqual([`${dirs.mainText}/第一卷/0001-开端.txt`])
    expect(itemOf(result, 'bodyNeighbors').note).toContain('缺省：无后章')
  })
})

describe('writing-context / 章号空洞与下一章', () => {
  it('章号有空洞时按最近已写章取（不等于 ±1）', () => {
    const anchor = `${dirs.mainText}/0005-中.txt`
    const result = plan({
      anchorRelPath: anchor,
      bodyFiles: [`${dirs.mainText}/0001-一.txt`, `${dirs.mainText}/0003-三.txt`, anchor, `${dirs.mainText}/0009-九.txt`],
    })
    expect(itemOf(result, 'bodyNeighbors').paths).toEqual([
      `${dirs.mainText}/0003-三.txt`,
      `${dirs.mainText}/0009-九.txt`,
    ])
  })

  it('首章没有前章', () => {
    const result = plan({ anchorRelPath: `${dirs.mainText}/0001-一.txt`, bodyFiles: [`${dirs.mainText}/0001-一.txt`, `${dirs.mainText}/0002-二.txt`] })
    expect(itemOf(result, 'bodyNeighbors').paths).toEqual([`${dirs.mainText}/0002-二.txt`])
    expect(itemOf(result, 'bodyNeighbors').note).toContain('缺省：无前章')
  })

  it('同方向多章候选时取章号最近的一章（遍历比较）', () => {
    // 前后两侧各留两章候选：遍历比较后才收敛到最近章，不取清单首项
    const result = plan({
      anchorRelPath: `${dirs.mainText}/0005-五.txt`,
      bodyFiles: [
        `${dirs.mainText}/0001-一.txt`, `${dirs.mainText}/0004-四.txt`,
        `${dirs.mainText}/0005-五.txt`,
        `${dirs.mainText}/0006-六.txt`, `${dirs.mainText}/0009-九.txt`,
      ],
    })
    expect(itemOf(result, 'bodyNeighbors').paths).toEqual([
      `${dirs.mainText}/0004-四.txt`,
      `${dirs.mainText}/0006-六.txt`,
    ])
  })

  it('非章节文件不参与前后推导', () => {
    const result = plan({
      anchorRelPath: `${dirs.mainText}/正文.txt`,
      bodyFiles: [`${dirs.mainText}/正文.txt`, `${dirs.mainText}/0001-一.txt`],
    })
    expect(result.anchorNumber).toBeNull()
    expect(itemOf(result, 'bodyNeighbors').paths).toEqual([])
    expect(itemOf(result, 'bodyNeighbors').note).toContain('不是章节')
  })

  it('下一章 = 正文/ 下最大章号 +1（现算，不落盘）', () => {
    expect(plan({ bodyFiles: [`${dirs.mainText}/0001-一.txt`, `${dirs.mainText}/0042-四十二.txt`] }).nextChapterNumber).toBe(43)
    expect(plan({ bodyFiles: [`${dirs.mainText}/正文.txt`] }).nextChapterNumber).toBe(1)
    expect(plan().nextChapterNumber).toBe(1)
  })

  it('无锚点时四件全部缺省且不留异常', () => {
    const result = plan()
    expect(result.anchorNumber).toBeNull()
    expect(result.items.every(item => item.paths.length === 0)).toBe(true)
  })
})

describe('writing-context / 章纲多格式扩展名', () => {
  const anchor = `${dirs.mainText}/第一卷/0002-转折.txt`

  it('章纲扩展名为 .mind 时同 stem 同卷命中', () => {
    const result = plan({
      anchorRelPath: anchor,
      chapterOutlineFiles: [`${dirs.chapterOutline}/第一卷/0002-转折.mind`],
    })
    expect(itemOf(result, 'chapterOutline').paths).toEqual([`${dirs.chapterOutline}/第一卷/0002-转折.mind`])
    expect(itemOf(result, 'chapterOutline').note).toContain('0002-转折.mind')
  })

  it('章纲扩展名为 .tl 时同 stem 同卷命中', () => {
    const result = plan({
      anchorRelPath: anchor,
      chapterOutlineFiles: [`${dirs.chapterOutline}/第一卷/0002-转折.tl`],
    })
    expect(itemOf(result, 'chapterOutline').paths).toEqual([`${dirs.chapterOutline}/第一卷/0002-转折.tl`])
    expect(itemOf(result, 'chapterOutline').note).toContain('0002-转折.tl')
  })

  it('另一卷下的同名 .mind 章纲不算本章章纲', () => {
    const result = plan({
      anchorRelPath: anchor,
      chapterOutlineFiles: [`${dirs.chapterOutline}/第二卷/0002-转折.mind`],
    })
    expect(itemOf(result, 'chapterOutline').paths).toEqual([])
    expect(itemOf(result, 'chapterOutline').note).toContain('无同名同卷章纲')
  })

  it('同卷同 stem 但扩展名不在大纲三格式内时不命中', () => {
    const result = plan({
      anchorRelPath: anchor,
      chapterOutlineFiles: [`${dirs.chapterOutline}/第一卷/0002-转折.txt`],
    })
    expect(itemOf(result, 'chapterOutline').paths).toEqual([])
    expect(itemOf(result, 'chapterOutline').note).toContain('无同名同卷章纲')
  })
})
