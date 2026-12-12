// 整书导出文本装配（纯函数）：导出形态 = 书名 + 各章「章节标题行 / 正文」，
// 相邻内容之间恰好一个空行，除书名、章节标题行、正文外没有任何标记。
import { describe, expect, it } from 'vitest'
import { assembleBookText, parseChapterContent } from '../../../src/shared/book-export'

describe('parseChapterContent', () => {
  it('标题行原样保留（含序号），其后为正文（跳标题后紧邻空行）', () => {
    const parsed = parseChapterContent('第1章 开端\n\n　　晨光落在窗台上。\n　　她推开了门。\n')
    expect(parsed).toEqual({ name: '第1章 开端', body: '　　晨光落在窗台上。\n　　她推开了门。' })
  })

  it('中文数字章号同样原样保留', () => {
    expect(parseChapterContent('第十二章 黎明\n\n　　天亮了。\n')).toEqual({ name: '第十二章 黎明', body: '　　天亮了。' })
  })

  it('非第N章形态的首行整体作为章节名', () => {
    expect(parseChapterContent('序章\n\n　　一切尚未开始。\n')).toEqual({ name: '序章', body: '　　一切尚未开始。' })
  })

  it('序号后无标题时保留整行，不给空章节名', () => {
    expect(parseChapterContent('第1章\n\n　　只有序号的标题行。\n')).toEqual({ name: '第1章', body: '　　只有序号的标题行。' })
  })

  it('标题前的空行跳过（手编文件）', () => {
    expect(parseChapterContent('\n\n\n第3章 雨\n\n　　下雨了。\n')).toEqual({ name: '第3章 雨', body: '　　下雨了。' })
  })

  it('正文尾随空行裁掉，保留段落间作者原有空行', () => {
    expect(parseChapterContent('第1章 起\n\n　　段一。\n\n　　段二。\n\n\n')).toEqual({
      name: '第1章 起',
      body: '　　段一。\n\n　　段二。'
    })
  })

  it('CRLF 与 CR 换行归一为 LF', () => {
    expect(parseChapterContent('第1章 起\r\n\r\n　　段一。\r\n　　段二。\r\n')).toEqual({
      name: '第1章 起',
      body: '　　段一。\n　　段二。'
    })
    expect(parseChapterContent('第1章 起\r\r　　段一。\r')).toEqual({ name: '第1章 起', body: '　　段一。' })
  })

  it('只有标题没有正文：正文为空串', () => {
    expect(parseChapterContent('第1章 起\n\n')).toEqual({ name: '第1章 起', body: '' })
    expect(parseChapterContent('第1章 起')).toEqual({ name: '第1章 起', body: '' })
  })

  it('全空白内容返回空章节（调用方整条跳过）', () => {
    expect(parseChapterContent('')).toEqual({ name: '', body: '' })
    expect(parseChapterContent(' \n \n\t\n')).toEqual({ name: '', body: '' })
  })
})

describe('assembleBookText', () => {
  it('书名与每章（章节标题行/正文）之间各留一个空行，文件以单个换行收尾', () => {
    const text = assembleBookText('我的书', [
      { name: '第1章 开端', body: '　　段一。\n　　段二。' },
      { name: '第2章 发展', body: '　　段三。' }
    ])
    expect(text).toBe('我的书\n\n第1章 开端\n\n　　段一。\n　　段二。\n\n第2章 发展\n\n　　段三。\n')
  })

  it('单章形态', () => {
    expect(assembleBookText('书名', [{ name: '第1章 起点', body: '　　正文。' }])).toBe('书名\n\n第1章 起点\n\n　　正文。\n')
  })

  it('标题无正文的章节只留章节名，不产生多余空行', () => {
    expect(assembleBookText('书名', [{ name: '第1章 空章', body: '' }, { name: '第2章 有正文', body: '　　正文。' }]))
      .toBe('书名\n\n第1章 空章\n\n第2章 有正文\n\n　　正文。\n')
  })

  it('空章节（全空白文件）整条跳过，书名与其余章节仍成书', () => {
    expect(assembleBookText('书名', [{ name: '', body: '' }, { name: '第1章 第一章名', body: '　　正文。' }]))
      .toBe('书名\n\n第1章 第一章名\n\n　　正文。\n')
  })

  it('无章节时只剩书名（调用方已在主进程拦下空书，不落盘）', () => {
    expect(assembleBookText('书名', [])).toBe('书名\n')
  })

  it('除书名、章节标题行、正文外无任何标记（无已完结/TODO/全书完）', () => {
    const text = assembleBookText('书名', [{ name: '第1章 终章', body: '　　结束。' }])
    expect(text).not.toMatch(/已完结|TODO|全书完|【|】/)
  })
})
