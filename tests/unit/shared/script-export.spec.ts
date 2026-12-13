// 剧本导出装配单测：TXT 可读性、HTML 转义、标题页与场次块。
import { describe, it, expect } from 'vitest'
import { parseScript } from '../../../src/shared/script-format'
import { scriptToText, scriptToHtml } from '../../../src/shared/script-export'

const SAMPLE = `〔集〕第1集 夜雨
〔改编自〕正文/0001-开端.txt 9f2c8a1d

场1 内景 老宅书房 夜
人物：沈砚、管家

△ 雨点砸在窗棂上。

沈砚（低声）：把灯点上。
（停顿）
管家：是。

〔注〕这场戏的灯要真的灭一次
→ 切至：外景 老宅院 夜
`

describe('script-export / TXT', () => {
  it('输出标题页、场次、人物与块，不输出元数据', () => {
    const doc = parseScript(SAMPLE, { fileName: '0001-夜雨.script' })
    const text = scriptToText(doc, { author: '作者甲' })
    expect(text).toContain('第1集 夜雨')
    expect(text).toContain('作者甲')
    expect(text).toContain('场1 内景 老宅书房 夜')
    expect(text).toContain('人物：沈砚、管家')
    expect(text).toContain('△ 雨点砸在窗棂上。')
    expect(text).toContain('沈砚（低声）：把灯点上。')
    expect(text).toContain('（停顿）')
    expect(text).toContain('→ 切至：外景 老宅院 夜')
    expect(text).toContain('〔注〕这场戏的灯要真的灭一次')
    expect(text).not.toContain('〔改编自〕')
    expect(text.endsWith('\n')).toBe(true)
  })
})

describe('script-export / HTML', () => {
  it('转义 HTML 特殊字符并保留场次结构', () => {
    const doc = parseScript(SAMPLE.replace('雨点砸在窗棂上。', '<script>alert(1)</script> 雨点。'), { fileName: '0001-夜雨.script' })
    const html = scriptToHtml(doc, { author: '作者<甲>' })
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('作者&lt;甲&gt;')
    expect(html).toContain('class="scene-heading"')
    expect(html).toContain('class="dialogue"')
    expect(html).toContain('class="note"')
    expect(html).toContain('class="title-page"')
    expect(html).toContain('第1集 夜雨')
  })

  it('titlePage=false 不输出标题页', () => {
    const doc = parseScript(SAMPLE)
    const html = scriptToHtml(doc, { titlePage: false })
    expect(html).not.toContain('class="title-page"')
    expect(html).toContain('class="scene"')
  })
})
