// 剧本导出装配单测：TXT 可读性、HTML 转义、标题页与场次块。
import { describe, it, expect } from 'vitest'
import { parseScript } from '../../../src/shared/script-format'
import { scriptToText, scriptToHtml } from '../../../src/shared/script-export'

const SAMPLE = `〔集〕第1集 夜雨
〔改编自〕正文/0001-开端.txt 9f2c8a1d

场1 内景 老宅书房 夜
人物：沈砚、管家

> 雨点砸在窗棂上。

沈砚（低声）：把灯点上。
（停顿）
管家：是。

〔注〕这场戏的灯要真的灭一次
-> 外景 老宅院 夜
`

describe('script-export / TXT', () => {
  it('输出标题页、场次、人物与块，不输出元数据', () => {
    const doc = parseScript(SAMPLE, { fileName: '0001-夜雨.script' })
    const text = scriptToText(doc, { author: '作者甲' })
    expect(text).toContain('第1集 夜雨')
    expect(text).toContain('作者甲')
    expect(text).toContain('场1 内景 老宅书房 夜')
    expect(text).toContain('人物：沈砚、管家')
    expect(text).toContain('> 雨点砸在窗棂上。')
    expect(text).toContain('沈砚（低声）：把灯点上。')
    expect(text).toContain('（停顿）')
    expect(text).toContain('-> 外景 老宅院 夜')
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

  it('完整元素（场次修饰/旁白/字幕/音效/音乐/镜头）在 TXT 与 HTML 中按各自版式输出', () => {
    const doc = parseScript(`〔集〕第1集 夜雨

场1 闪回 内景 老宅书房 夜
人物：沈砚
> 雨点砸在窗棂上。
旁白：三年前，他还住在这里。
（停顿）
字幕：三年后
音效：雷声
音乐：低沉钢琴
镜头：特写 掌心断木屑
-> 外景 老宅院 夜
`)
    const text = scriptToText(doc)
    expect(text).toContain('场1 闪回 内景 老宅书房 夜')
    expect(text).toContain('旁白：三年前，他还住在这里。')
    expect(text).toContain('字幕：三年后')
    expect(text).toContain('音效：雷声')
    expect(text).toContain('音乐：低沉钢琴')
    expect(text).toContain('镜头：特写 掌心断木屑')
    expect(text).toContain('> 雨点砸在窗棂上。')
    expect(text).toContain('-> 外景 老宅院 夜')

    const html = scriptToHtml(doc, { titlePage: false })
    expect(html).toContain('<p class="narration">旁白：三年前，他还住在这里。</p>')
    expect(html).toContain('<p class="subtitle">字幕：三年后</p>')
    expect(html).toContain('<p class="sfx">音效：雷声</p>')
    expect(html).toContain('<p class="music">音乐：低沉钢琴</p>')
    expect(html).toContain('<p class="shot">镜头：特写 掌心断木屑</p>')
    expect(html).toContain('场1 闪回 内景 老宅书房 夜')
  })

  it('titlePage=false 不输出标题页', () => {
    const doc = parseScript(SAMPLE)
    const html = scriptToHtml(doc, { titlePage: false })
    expect(html).not.toContain('class="title-page"')
    expect(html).toContain('class="scene"')
  })
})
