import { describe, expect, it } from 'vitest'
import { C } from '../../../src/shared/app-config.js'
import { chapterTitleOf, isUnderChapterOutline, summarizeChapterTitleUniqueness } from '../../../src/shared/chapter-title-uniqueness.js'

const outline = C().dirNames.chapterOutline
const body = C().dirNames.mainText

describe('isUnderChapterOutline', () => {
  it('识别章纲域目录与文件（含反斜杠与 ./ 归一），拒绝域外路径与越界形态', () => {
    expect(isUnderChapterOutline(`${outline}`)).toBe(true)
    expect(isUnderChapterOutline(`${outline}/第一卷/0001-起风.md`)).toBe(true)
    expect(isUnderChapterOutline(`${outline}\\第一卷`)).toBe(true)
    expect(isUnderChapterOutline(`./${outline}/卷/0001-起风.md`)).toBe(true)
    expect(isUnderChapterOutline(`${body}/0001-起风.txt`)).toBe(false)
    expect(isUnderChapterOutline(`${outline}/../${body}/0001-起风.txt`)).toBe(false)
    expect(isUnderChapterOutline('')).toBe(false)
  })
})

describe('chapterTitleOf', () => {
  it('按 splitChapterFileName 取标题并剥除标题前导章号', () => {
    expect(chapterTitleOf(`${outline}/第一卷/0001-第一章 起风.md`)).toBe('起风')
    expect(chapterTitleOf(`${outline}/第二卷/0012-Chapter 12 归乡.mind`)).toBe('归乡')
    expect(chapterTitleOf(`${body}/0003-第三章 雨夜.txt`)).toBe('雨夜')
  })

  it('标题含「第一章的故事」等语词开头时保留完整标题，不误判重名', () => {
    const paths = [`${outline}/0001-第一章的故事.md`, `${outline}/0002-第二章的故事.md`]
    expect(chapterTitleOf(paths[0]!)).toBe('第一章的故事')
    expect(chapterTitleOf(paths[1]!)).toBe('第二章的故事')
    expect(summarizeChapterTitleUniqueness(paths)).toMatchObject({ total: 2, unique: 2, hasDuplicates: false })
  })

  it('空标题、非章节文件、非目标目录与错误扩展名均忽略', () => {
    expect(chapterTitleOf(`${outline}/0001-.md`)).toBeNull()
    expect(chapterTitleOf(`${outline}/0002-   .mind`)).toBeNull()
    expect(chapterTitleOf(`${outline}/说明.md`)).toBeNull()
    expect(chapterTitleOf(`${outline}/0003-同章.txt`)).toBeNull()
    expect(chapterTitleOf(`${body}/0004-同章.md`)).toBeNull()
    expect(chapterTitleOf(`设计/角色设计/0005-同章.md`)).toBeNull()
    expect(chapterTitleOf('0006-无目录.md')).toBeNull()
  })
})

describe('summarizeChapterTitleUniqueness', () => {
  it('唯一标题：去重数等于有效章节数', () => {
    const report = summarizeChapterTitleUniqueness([
      `${outline}/0001-开端.md`,
      `${outline}/第一卷/0002-第二章 转折.mind`,
      `${body}/0003-第三章 归乡.txt`,
    ])
    expect(report).toEqual({ scope: 'all', total: 3, unique: 3, hasDuplicates: false, duplicates: [] })
  })

  it('跨卷、跨大纲格式同名：返回标题与全部文件路径', () => {
    const paths = [
      `${outline}/0001-起风.md`,
      `${outline}/第一卷/0002-第二章 起风.mind`,
      `${outline}/第二卷/0011-第十一章 起风.tl`,
      `${outline}/0012-归乡.md`,
    ]
    expect(summarizeChapterTitleUniqueness(paths, 'outline')).toEqual({
      scope: 'outline',
      total: 4,
      unique: 2,
      hasDuplicates: true,
      duplicates: [{ title: '起风', paths: paths.slice(0, 3) }],
    })
  })

  it('正文只统计 .txt，章纲只统计 .md/.mind/.tl', () => {
    const files = [
      `${outline}/0001-同章.md`,
      `${outline}/0002-同章.txt`,
      `${body}/0003-同章.txt`,
      `${body}/0004-同章.mind`,
    ]
    expect(summarizeChapterTitleUniqueness(files, 'outline')).toMatchObject({ total: 1, unique: 1, hasDuplicates: false })
    expect(summarizeChapterTitleUniqueness(files, 'body')).toMatchObject({ total: 1, unique: 1, hasDuplicates: false })
  })

  it('空标题与非章节文件不计入 total，也不会互相组成重复组', () => {
    const report = summarizeChapterTitleUniqueness([
      `${outline}/0001-.md`,
      `${outline}/0002-   .mind`,
      `${outline}/0000-无效章号.md`,
      `${outline}/说明.md`,
      `${body}/草稿.txt`,
    ], 'all')
    expect(report).toEqual({ scope: 'all', total: 0, unique: 0, hasDuplicates: false, duplicates: [] })
  })

  it('all 分域查重：章纲与正文同章同名不算重复', () => {
    const report = summarizeChapterTitleUniqueness([
      `${outline}/0001-开端.md`,
      `${body}/0001-开端.txt`,
    ], 'all')
    expect(report).toEqual({ scope: 'all', total: 2, unique: 2, hasDuplicates: false, duplicates: [] })
  })

  it('all 任一域出现重复即报告，且不把另一域的同名文件混进重复组', () => {
    const outlinePaths = [`${outline}/0001-雨夜.md`, `${outline}/第二卷/0009-第九章 雨夜.tl`]
    const report = summarizeChapterTitleUniqueness([
      ...outlinePaths,
      `${body}/0001-雨夜.txt`,
      `${body}/0002-晴天.txt`,
    ], 'all')
    expect(report).toEqual({
      scope: 'all',
      total: 4,
      unique: 3,
      hasDuplicates: true,
      duplicates: [{ title: '雨夜', paths: outlinePaths }],
    })
  })
})
