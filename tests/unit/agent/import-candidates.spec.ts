/**
 * 单元测试：章节候选表（程序按标题族抽候选边界 + 每文件摘要，交模型裁决）。
 * 真源 src/main/agent/import-candidates.ts，规则全文见仓库根 AGENTS.md §3「外部小说导入」段。
 * 候选表是「模型裁决、程序搬运」的第一步：程序只给候选，不替模型决定章节。
 */
import { describe, it, expect, afterEach } from 'vitest'
import { buildCandidateTable, candidatesOfText, structureOptions } from '../../../src/main/agent/import-candidates.js'
import { C, setAppConstants } from '../../../src/shared/app-config.js'

const factoryConstants = C()

function item(relPath: string, text: string, lineCount = text.split('\n').length) {
  return { relPath, sourcePath: relPath, sourceRoot: '整本稿', text, encoding: 'utf-8', lineCount }
}

afterEach(() => {
  setAppConstants(factoryConstants)
})

describe('import-candidates / 单文件候选', () => {
  it('中文章族：剥装饰与序号后给标题，行号为 1 基', () => {
    const text = '# 第1章 起风\n\n正文一。\n\n## 第2章 落雨\n\n正文二。\n'
    const result = candidatesOfText(text)
    expect(result.strongTitleHit).toBe(true)
    expect(result.candidates.map(item => [item.line, item.text])).toEqual([[1, '起风'], [5, '落雨']])
  })

  it('卷头行不作为章节边界，但归属卷名回填给后续标题', () => {
    const text = '第一卷 风起\n\n第1章 起风\n\n正文。\n\n第2章 落雨\n\n正文。\n'
    const result = candidatesOfText(text)
    const chapters = result.candidates.filter(item => item.kind !== 'volume')
    expect(chapters).toHaveLength(2)
    expect(chapters.every(item => item.volume === '第一卷 风起')).toBe(true)
  })

  it('目录页：文件头部的连续标题行被排除且只记数，不产生空章', () => {
    const toc = ['第1章 起风', '第2章 落雨', '第3章 长夜', '第4章 破晓', '第5章 归途']
    // 目录页判定取文件头部比例（出厂 0.3）+ 连续 5 行 + 其后须接长段落（出厂 200 字符）
    const longLine = '目录到此为止，后面是正文段落。'.repeat(8)
    const filler = Array.from({ length: 40 }, (_item, index) => `${longLine}${index}`).join('\n')
    const text = `${toc.join('\n')}\n${filler}\n第1章 起风\n\n正文。\n`
    const result = candidatesOfText(text)
    expect(result.tocExcludedLines).toBe(toc.length)
    expect(result.candidates.some(item => item.line <= toc.length)).toBe(false)
    expect(result.candidates.map(item => item.line)).toContain(toc.length + 40 + 1)
  })

  it('序 / 前言等前置段单列，不混进章节边界', () => {
    const text = '序\n\n这是前言。\n\n第1章 起风\n\n正文。\n'
    const result = candidatesOfText(text)
    expect(result.prefaceLines).toContain(1)
    expect(result.candidates.map(item => item.text)).toEqual(['起风'])
  })

  it('无标题族的纯正文：只给裸短行候选并标记 strongTitleHit=false（交给模型判）', () => {
    const text = '他推开门。\n\n屋里没人。\n'
    const result = candidatesOfText(text)
    expect(result.strongTitleHit).toBe(false)
    expect(result.candidates.every(item => item.kind === 'bare-short')).toBe(true)
  })
})

describe('import-candidates / 候选表', () => {
  it('每文件给出摘要、行数、候选 id 全表唯一；候选 id 可被搬运计划直接引用', () => {
    const table = buildCandidateTable([
      item('整本稿/a.txt', '第1章 起风\n\n正文。\n第2章 落雨\n\n正文。\n'),
      item('整本稿/b.txt', '第一章 排位\n\n正文。\n'),
    ])
    expect(table.version).toBe(1)
    expect(table.files.map(file => file.text)).toEqual(['整本稿/a.txt', '整本稿/b.txt'])
    expect(table.files[0]!.candidates.map(item => item.id)).toEqual(['f0c0', 'f0c1'])
    expect(table.files[1]!.candidates.map(item => item.id)).toEqual(['f1c0'])
    expect(table.files[0]!.head).toContain('第1章 起风')
    expect(table.files[0]!.lines).toBe(7)
  })

  it('候选数超上限时截断并置 candidateTruncated（模型须读文件补判，不静默丢候选）', () => {
    const many = Array.from({ length: 6 }, (_item, index) => `第${index + 1}章 起风${index}`).join('\n\n')
    setAppConstants({
      ...factoryConstants,
      novelImport: { ...factoryConstants.novelImport, structure: { ...factoryConstants.novelImport.structure, candidateLinesPerFile: 2 } },
    })
    const table = buildCandidateTable([item('整本稿/a.txt', `${many}\n`)])
    expect(table.files[0]!.candidates).toHaveLength(2)
    expect(table.files[0]!.candidateTruncated).toBe(true)
  })

  it('结构参数全部取自 novelImport 常量（无出厂阈值残留在代码里）', () => {
    const options = structureOptions()
    expect(options.bareShortMaxChars).toBe(factoryConstants.novelImport.structure.bareShortMaxChars)
    expect(options.headFraction).toBe(factoryConstants.novelImport.tocDetect.headFraction)
    expect(options.prefaceScanLines).toBe(factoryConstants.novelImport.preface.scanLines)
    expect(options.prefaceKeywords).toEqual(factoryConstants.novelImport.prefaceKeywords)
  })

  it('前置段行号随候选表给出（模型据此区分序 / 前言与正文章节）', () => {
    const table = buildCandidateTable([item('整本稿/a.txt', '序\n\n前言正文。\n\n第1章 起风\n\n正文。\n')])
    expect(table.files[0]!.prefaceLines).toContain(1)
    expect(table.files[0]!.candidates.some(candidate => candidate.title === '起风')).toBe(true)
  })

  it('目录页排除数随候选表给出（模型知道规则排除了多少行，可据此决定是否复核原文）', () => {
    const toc = ['第1章 起风', '第2章 落雨', '第3章 长夜', '第4章 破晓', '第5章 归途']
    const longLine = '目录到此为止，后面是正文段落。'.repeat(8)
    const filler = Array.from({ length: 40 }, (_item, index) => `${longLine}${index}`).join('\n')
    const table = buildCandidateTable([item('整本稿/a.txt', `${toc.join('\n')}\n${filler}\n第1章 起风\n\n正文。\n`)])
    expect(table.files[0]!.tocExcludedLines).toBe(toc.length)
  })
})