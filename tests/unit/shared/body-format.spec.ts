// 正文装配器（AI 写入正文唯一出口）单测：完整性闸门 fail-closed、空行归一、缩进与标题行装配。
// 标题行的序号文法在 chapter-title.spec.ts（真源 shared/chapter-title.ts），此处只断言
// 「装配器把第 1 行交给标题装配器、其余行按段落装配」这一层的契约。
import { describe, expect, it } from 'vitest'
import { prepareBodyText } from '../../../src/shared/body-format'

const BODY = '正文/第1章.txt'
const OTHER = '资料库/摘要/第1章.md'

describe('prepareBodyText', () => {
  it('字符完整性命中即拒收，且不返回任何内容（fail-closed）', () => {
    const prepared = prepareBodyText(BODY, '第1章 起\n\n　　段一有�坏点。')
    expect(prepared.ok).toBe(false)
    if (prepared.ok) throw new Error('不应通过完整性闸门')
    expect(prepared.findings[0].code).toBe('replacement-char')
  })

  it('完整性优先于规范：坏内容不会被「顺手修好」后放行', () => {
    const prepared = prepareBodyText(BODY, '��')
    expect(prepared.ok).toBe(false)
  })

  it('装配：补标题行、第 2 行唯一空行、段首两个全角空格、尾随换行', () => {
    const prepared = prepareBodyText(BODY, '第1章 起\n第一段。\n第二段。')
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) throw new Error('应通过')
    expect(prepared.content).toBe('第1章 起\n\n　　第一段。\n　　第二段。\n')
  })

  it('装配幂等：模型自带缩进与空行也被收敛成同一形态', () => {
    const messy = '第1章 起\n\n　　第一段。\n\n\n第二段。\n'
    const once = prepareBodyText(BODY, messy)
    const twice = once.ok ? prepareBodyText(BODY, once.content) : { ok: false as const }
    expect(twice.ok).toBe(true)
    if (!once.ok || !twice.ok) throw new Error('应通过')
    expect(twice.content).toBe(once.content)
    expect(once.content).toBe('第1章 起\n\n　　第一段。\n　　第二段。\n')
  })

  it('全空白内容装配为空串（无标题行可产出）', () => {
    const prepared = prepareBodyText('正文/0001-开端.txt', '\n\n   \n')
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) throw new Error('应通过')
    expect(prepared.content).toBe('')
  })

  it('非正文路径只过完整性闸门，不装配', () => {
    const prepared = prepareBodyText(OTHER, '任意内容，不装配')
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) throw new Error('应通过')
    expect(prepared.content).toBe('任意内容，不装配')
  })

  it('非正文路径同样受完整性闸门约束', () => {
    expect(prepareBodyText(OTHER, '摘要里的�坏点').ok).toBe(false)
  })

  it('CRLF 与 BOM 被装配器清除（模型不必输出规范编码）', () => {
    const prepared = prepareBodyText(BODY, '﻿第1章 起\r\n\r\n第一段。\r\n')
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) throw new Error('应通过')
    expect(prepared.content).toBe('第1章 起\n\n　　第一段。\n')
  })
})

// 标题行由文件名装配（回归）：曾经的产物形态是「第1章 0001 我妈说他人不错」——模型照抄
// 文件名里的零填充章号，宿主又无条件补一个「第1章」，且每章都写成第1章。
describe('prepareBodyText / 标题行按文件名装配', () => {
  it('模型首行照抄零填充章号：序号与标题各出现一次', () => {
    const prepared = prepareBodyText('正文/0001-我妈说他人不错.txt', '0001 我妈说他人不错\n　　“你要是再推，我下周就上门。”\n　　电话那头是陈秀云的声音。')
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) throw new Error('应通过')
    expect(prepared.content).toBe('第1章 我妈说他人不错\n\n　　“你要是再推，我下周就上门。”\n　　电话那头是陈秀云的声音。\n')
  })

  it('章号取文件名的，不取模型自拟的（第6章不再是第1章）', () => {
    const prepared = prepareBodyText('正文/0006-一场雨.txt', '第1章 一场雨\n　　雨落在铁皮棚上。')
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) throw new Error('应通过')
    expect(prepared.content).toBe('第6章 一场雨\n\n　　雨落在铁皮棚上。\n')
  })

  it('文件名已有标题而模型漏写标题行：首个自然段必须保留为正文，不得被当作标题吞掉', () => {
    const prepared = prepareBodyText('正文/0004-二十六.txt', '雨落在铁皮棚上。\n他抬头看了一眼。')
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) throw new Error('应通过')
    expect(prepared.content).toBe('第4章 二十六\n\n　　雨落在铁皮棚上。\n　　他抬头看了一眼。\n')
  })

  it('文件名已有标题且模型只写了一遍同名标题：标题行被消费，不重复进正文', () => {
    const prepared = prepareBodyText('正文/0004-二十六.txt', '二十六\n　　雨落在铁皮棚上。')
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) throw new Error('应通过')
    expect(prepared.content).toBe('第4章 二十六\n\n　　雨落在铁皮棚上。\n')
  })

  it('正文首段以数字开头（年份）且不等于章号：不得被当作标题吞掉', () => {
    const prepared = prepareBodyText('正文/0004-二十六.txt', '1988 年夏天，雨落在铁皮棚上。')
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) throw new Error('应通过')
    expect(prepared.content).toBe('第4章 二十六\n\n　　1988 年夏天，雨落在铁皮棚上。\n')
  })

  it('正文首段以「第一章的故事」等语词开头且文件名已有标题：不是标题行，整段保留', () => {
    const prepared = prepareBodyText('正文/0001-开端.txt', '第一章的故事从一座小城开始。\n第二段。')
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) throw new Error('应通过')
    expect(prepared.content).toBe('第1章 开端\n\n　　第一章的故事从一座小城开始。\n　　第二段。\n')
  })

  it('正文首段是 N. / N、编号形态且数值不等于章号：不得被当作标题吞掉（与裸数字同尺）', () => {
    const prepared = prepareBodyText('正文/0005-开端.txt', '3. 那年夏天，雨落在铁皮棚上。')
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) throw new Error('应通过')
    expect(prepared.content).toBe('第5章 开端\n\n　　3. 那年夏天，雨落在铁皮棚上。\n')
    const punct = prepareBodyText('正文/0005-开端.txt', '1988. 冬天来得早。')
    expect(punct.ok).toBe(true)
    if (!punct.ok) throw new Error('应通过')
    expect(punct.content).toBe('第5章 开端\n\n　　1988. 冬天来得早。\n')
  })

  it('首行编号形态的数值等于章号：视为模型照抄的序号行并消费', () => {
    const prepared = prepareBodyText('正文/0004-二十六.txt', '4. 二十六\n　　雨落在铁皮棚上。')
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) throw new Error('应通过')
    expect(prepared.content).toBe('第4章 二十六\n\n　　雨落在铁皮棚上。\n')
  })

  it('文件名标题本身以数字开头：模型回抄的「N 空格 标题」仍是标题行（数值不等于章号时按同文判定）', () => {
    const prepared = prepareBodyText('正文/0004-1988年夏天.txt', '1988 年夏天\n　　雨落在铁皮棚上。')
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) throw new Error('应通过')
    expect(prepared.content).toBe('第4章 1988年夏天\n\n　　雨落在铁皮棚上。\n')
  })

  it('成篇稿（文件名无章号）不排序号，原标题行落地', () => {
    const prepared = prepareBodyText('正文/正文.txt', '雨夜\n　　雨落在铁皮棚上。')
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) throw new Error('应通过')
    expect(prepared.content).toBe('雨夜\n\n　　雨落在铁皮棚上。\n')
  })
})
