// 剧本导出装配单测：TXT 可读性、HTML 转义、标题页与场次块。
import { describe, it, expect } from 'vitest'
import { parseScript } from '../../../src/shared/script-format'
import { scriptToText, scriptToHtml, scriptsToText, scriptsToHtml } from '../../../src/shared/script-export'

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

  it('完整元素（场次修饰/旁白/字幕/音效/音乐/镜头/美术/造型/道具/特效）在 TXT 与 HTML 中按各自版式输出', () => {
    const doc = parseScript(`〔集〕第1集 夜雨

场1 闪回 内景 老宅书房 夜
人物：沈砚
美术：民国书房，煤油灯暖黄侧光，雨夜冷灰窗影
造型：沈砚，二十多岁，深灰长衫，声线低沉克制
道具：煤油灯，铜座玻璃罩，灯芯半干
镜头：特写 掌心断木屑
> 雨点砸在窗棂上。
旁白：三年前，他还住在这里。
（停顿）
字幕：三年后
音效：雷声
音乐：低沉钢琴
特效：灯焰骤亮，火星四散
-> 外景 老宅院 夜
`)
    const text = scriptToText(doc)
    expect(text).toContain('场1 闪回 内景 老宅书房 夜')
    expect(text).toContain('美术：民国书房，煤油灯暖黄侧光，雨夜冷灰窗影')
    expect(text).toContain('造型：沈砚，二十多岁，深灰长衫，声线低沉克制')
    expect(text).toContain('道具：煤油灯，铜座玻璃罩，灯芯半干')
    expect(text).toContain('旁白：三年前，他还住在这里。')
    expect(text).toContain('字幕：三年后')
    expect(text).toContain('音效：雷声')
    expect(text).toContain('音乐：低沉钢琴')
    expect(text).toContain('镜头：特写 掌心断木屑')
    expect(text).toContain('特效：灯焰骤亮，火星四散')
    expect(text).toContain('> 雨点砸在窗棂上。')
    expect(text).toContain('-> 外景 老宅院 夜')

    const html = scriptToHtml(doc, { titlePage: false })
    expect(html).toContain('<p class="art">美术：民国书房，煤油灯暖黄侧光，雨夜冷灰窗影</p>')
    expect(html).toContain('<p class="styling">造型：沈砚，二十多岁，深灰长衫，声线低沉克制</p>')
    expect(html).toContain('<p class="prop">道具：煤油灯，铜座玻璃罩，灯芯半干</p>')
    expect(html).toContain('<p class="narration">旁白：三年前，他还住在这里。</p>')
    expect(html).toContain('<p class="subtitle">字幕：三年后</p>')
    expect(html).toContain('<p class="sfx">音效：雷声</p>')
    expect(html).toContain('<p class="music">音乐：低沉钢琴</p>')
    expect(html).toContain('<p class="shot">镜头：特写 掌心断木屑</p>')
    expect(html).toContain('<p class="vfx">特效：灯焰骤亮，火星四散</p>')
    expect(html).toContain('.art, .styling, .prop, .vfx {')
    expect(html).toContain('场1 闪回 内景 老宅书房 夜')
  })

  it('titlePage=false 不输出标题页', () => {
    const doc = parseScript(SAMPLE)
    const html = scriptToHtml(doc, { titlePage: false })
    expect(html).not.toContain('class="title-page"')
    expect(html).toContain('class="scene"')
  })

  it('屏幕预览/导出 HTML 按 A4 版心居中，打印时交还 @page 边距', () => {
    const html = scriptToHtml(parseScript(SAMPLE))
    expect(html).toMatch(/body \{ width: 100%; max-width: 210mm; margin: 0 auto; padding: 22mm 18mm 20mm;/)
    expect(html).toMatch(/@media print \{ body \{ max-width: none; margin: 0; padding: 0;/)
  })
})

describe('script-export / 多集（全剧导出）', () => {
  const FIRST = `〔集〕第1集 开端
〔改编自〕正文/0001-开端.txt 9f2c8a1d

场1 内景 书房 夜
人物：甲

甲：第一集。

场2 内景 走廊 夜

> 灯灭。

`
  const SECOND = `〔集〕第2集 转折
〔改编自〕正文/0002-转折.txt a4b7e210

场1 外景 街头 日
人物：乙

乙：第二集。

`
  const units = [
    { doc: parseScript(FIRST, { fileName: '0001-开端.script' }), title: '第1集 开端' },
    { doc: parseScript(SECOND, { fileName: '0002-转折.script' }) },
  ]

  it('TXT：一个总标题页 + 每集分节，按传入顺序，不重复逐集标题页', () => {
    const text = scriptsToText(units, { title: '雨夜', author: '作者甲' })
    expect(text).toContain('雨夜')
    expect(text).toContain('作者甲')
    expect(text).toContain('共 2 集 · 3 场')
    expect(text).toContain('第1集 开端')
    expect(text).toContain('第2集 转折')
    expect(text.indexOf('第1集 开端')).toBeLessThan(text.indexOf('第2集 转折'))
    expect(text.indexOf('甲：第一集。')).toBeLessThan(text.indexOf('乙：第二集。'))
    expect(text.match(/作者甲/g)).toHaveLength(1)
    expect(text).not.toContain('〔改编自〕')
  })

  it('HTML：总标题页 + 每集 episode 分节与集间分页，来源去重汇总', () => {
    const html = scriptsToHtml(units, { title: '雨夜', author: '作者<甲>' })
    expect(html).toContain('class="title-page"')
    expect(html).toContain('作者&lt;甲&gt;')
    expect(html.match(/class="episode"/g)).toHaveLength(2)
    expect(html).toContain('class="episode-title"')
    expect(html).toContain('.episode + .episode { page-break-before: always; }')
    expect(html).toContain('共 2 集 · 3 场')
    expect(html).toContain('第2集 转折')
    expect(html).toContain('改编自：正文/0001-开端.txt、正文/0002-转折.txt')
  })

  it('titlePage=false：不输出总标题页，集分节仍保留', () => {
    const html = scriptsToHtml(units, { titlePage: false })
    expect(html).not.toContain('class="title-page"')
    expect(html.match(/class="episode"/g)).toHaveLength(2)
  })
})
