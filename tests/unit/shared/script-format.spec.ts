// 剧本格式（.script）解析/序列化/校验/统计单测。
// 覆盖：头部元数据、场次头、人物、动作、对白（含表演提示）、转场、备注、
// 场号补全/重复、空场、来源链接、路径判定、区间核对与归一化 round-trip。
import { describe, it, expect } from 'vitest'
import {
  parseScript,
  serializeScript,
  normalizeScriptContent,
  checkScriptRanges,
  effectiveScriptRanges,
  isScriptFileName,
  isScriptPath,
  isScriptOutlinePath,
  scriptBodyPathForOutline,
  scriptOutlineCandidates,
  formatScriptDuration,
  parseScriptUnitTitle,
  scriptDisplayTitle,
  type ScriptDocument,
} from '../../../src/shared/script-format'

const SAMPLE = `〔集〕第1集 夜雨
〔改编自〕正文/0001-开端.txt 9f2c8a1d
〔改编自〕正文/0002-雨夜.txt a4b7e210
〔钩子〕灯亮时墙上遗像的眼睛动了一下

场1 内景 老宅书房 夜
人物：沈砚、管家

△ 雨点砸在窗棂上。沈砚坐在黑暗里，指尖敲着桌面。
△ 门开了一条缝，管家探进半个身子。

沈砚（低声）：把灯点上。
（停顿）
管家：是。

△ 管家摸索着点灯，火苗一亮，照出墙上的遗像。

→ 切至：外景 老宅院 夜

场2 外景 老宅院 夜
人物：沈砚

△ 沈砚站在雨里，抬头看二楼那扇黑着的窗。
`

describe('script-format / 解析', () => {
  it('解析头部、场次、人物、动作、对白、提示、转场', () => {
    const doc = parseScript(SAMPLE, { fileName: '0001-夜雨.script' })
    expect(doc.header.unitKind).toBe('集')
    expect(doc.header.title).toBe('第1集 夜雨')
    expect(doc.header.sources).toEqual([
      { path: '正文/0001-开端.txt', hash: '9f2c8a1d' },
      { path: '正文/0002-雨夜.txt', hash: 'a4b7e210' },
    ])
    expect(doc.header.hooks).toEqual(['灯亮时墙上遗像的眼睛动了一下'])
    expect(doc.scenes).toHaveLength(2)

    const [first, second] = doc.scenes
    expect(first.number).toBe(1)
    expect(first.heading).toMatchObject({ interior: '内景', location: '老宅书房', time: '夜' })
    expect(first.cast).toEqual(['沈砚', '管家'])
    expect(first.blocks.map(block => block.type)).toEqual([
      'action', 'action', 'dialogue', 'parenthetical', 'dialogue', 'action', 'transition',
    ])
    expect(first.blocks[2]).toMatchObject({ type: 'dialogue', character: '沈砚', parenthetical: '低声', text: '把灯点上。' })
    // 独立表演提示保留为独立块，不与对白内联提示互相覆盖
    expect(first.blocks[3]).toMatchObject({ type: 'parenthetical', text: '停顿' })
    expect(first.blocks[4]).toMatchObject({ type: 'dialogue', character: '管家', text: '是。' })
    expect(first.blocks[6]).toMatchObject({ type: 'transition', text: '切至：外景 老宅院 夜' })

    expect(second.number).toBe(2)
    expect(second.heading).toMatchObject({ interior: '外景', location: '老宅院', time: '夜' })
    expect(doc.issues.filter(item => item.severity === 'error')).toEqual([])
  })

  it('地点为空时场次头的时间不被误读为地点', () => {
    const doc = parseScript('〔集〕第1集 无地点\n\n场1 内景 夜\n△ 灯亮。\n', { fileName: '0001-无地点.script' })
    expect(doc.scenes[0].heading).toMatchObject({ interior: '内景', location: '', time: '夜' })
    const roundTrip = parseScript(serializeScript(doc), { fileName: '0001-无地点.script' })
    expect(roundTrip.scenes[0].heading).toMatchObject({ interior: '内景', location: '', time: '夜' })
  })

  it('统计场数、字数、角色、地点、内外景与估算时长', () => {
    const doc = parseScript(SAMPLE, { fileName: '0001-夜雨.script' })
    expect(doc.stats.scenes).toBe(2)
    expect(doc.stats.words).toBeGreaterThan(0)
    expect(doc.stats.dialogueWords).toBeGreaterThan(0)
    expect(doc.stats.actionWords).toBeGreaterThan(0)
    expect(doc.stats.characters).toEqual(['管家', '沈砚'])
    expect(doc.stats.locations).toEqual(['老宅书房', '老宅院'])
    expect(doc.stats.interiorScenes).toBe(1)
    expect(doc.stats.exteriorScenes).toBe(1)
    expect(doc.stats.estimatedSeconds).toBeGreaterThan(0)
  })

  it('缺场号自动补号；重复场号报错；空场告警', () => {
    const doc = parseScript(`〔集〕第1集 测试

场 内景 房间 日
△ 甲。

场1 外景 街道 夜
△ 乙。

场3 内景 空屋 夜
`, { fileName: '0001-测试.script' })
    expect(doc.scenes.map(scene => scene.number)).toEqual([1, 1, 3])
    expect(doc.issues.some(item => item.code === 'scene-number-duplicate')).toBe(true)
    expect(doc.issues.some(item => item.code === 'scene-empty')).toBe(true)
  })

  it('场次头格式错误、无场次、缺标题都进入 issues', () => {
    const invalid = parseScript('〔集〕\n\n场X 内景 房间 夜\n△ 内容。\n')
    expect(invalid.issues.some(item => item.code === 'scene-heading-invalid')).toBe(true)
    expect(invalid.issues.some(item => item.code === 'no-scenes')).toBe(true)

    const noTitle = parseScript('场1 内景 房间 日\n△ 内容。\n', { fileName: '0001-无题.script' })
    expect(noTitle.header.title).toBe('无题')
    expect(noTitle.issues.some(item => item.code === 'missing-title')).toBe(false)
  })

  it('角色不在本场人物表时给告警，但不拒绝解析', () => {
    const doc = parseScript(`〔集〕第1集 测试

场1 内景 房间 日
人物：甲

乙：我不在名单里。
`)
    expect(doc.scenes[0].blocks[0]).toMatchObject({ type: 'dialogue', character: '乙' })
    expect(doc.issues.some(item => item.code === 'dialogue-character-not-in-cast')).toBe(true)
  })
})

describe('script-format / 序列化与归一化', () => {
  it('解析 → 序列化 → 再解析保持结构一致', () => {
    const doc = parseScript(SAMPLE, { fileName: '0001-夜雨.script' })
    const text = serializeScript(doc)
    const again = parseScript(text, { fileName: '0001-夜雨.script' })
    expect(again.header).toEqual(doc.header)
    expect(again.scenes.map(scene => ({
      number: scene.number,
      heading: scene.heading,
      cast: scene.cast,
      blocks: scene.blocks.map(block => ({ type: block.type, text: block.text, character: block.character, parenthetical: block.parenthetical })),
    }))).toEqual(doc.scenes.map(scene => ({
      number: scene.number,
      heading: scene.heading,
      cast: scene.cast,
      blocks: scene.blocks.map(block => ({ type: block.type, text: block.text, character: block.character, parenthetical: block.parenthetical })),
    })))
  })

  it('归一化重排场号并幂等', () => {
    const source = `〔集〕第1集 测试

场5 内景 房间 日
△ 甲。

场9 外景 街道 夜
△ 乙。
`
    const normalized = normalizeScriptContent(source)
    const doc = parseScript(normalized)
    expect(doc.scenes.map(scene => scene.number)).toEqual([1, 2])
    expect(normalizeScriptContent(normalized)).toBe(normalized)
  })

})

describe('script-format / 路径与区间', () => {
  it('识别剧本文件与剧本/正文路径', () => {
    expect(isScriptFileName('0001-夜雨.script')).toBe(true)
    expect(isScriptFileName('0001-夜雨.SCRIPT')).toBe(true)
    expect(isScriptPath('剧本/正文/0001-夜雨.script')).toBe(true)
    expect(isScriptPath('剧本/正文/第一幕/0001-夜雨.script')).toBe(true)
    expect(isScriptPath('正文/0001-夜雨.script')).toBe(false)
    expect(isScriptPath('剧本/正文/0001-夜雨.md')).toBe(false)
    expect(isScriptPath('0001-夜雨.script')).toBe(false)
    expect(isScriptOutlinePath('剧本/大纲/0001-夜雨.md')).toBe(true)
  })

  it('剧本正文 ↔ 大纲同构映射', () => {
    expect(scriptOutlineCandidates('剧本/正文/0001-夜雨.script')).toEqual([
      '剧本/大纲/0001-夜雨.md',
      '剧本/大纲/0001-夜雨.mind',
      '剧本/大纲/0001-夜雨.tl',
    ])
    expect(scriptBodyPathForOutline('剧本/大纲/0001-夜雨.md')).toBe('剧本/正文/0001-夜雨.script')
    expect(scriptBodyPathForOutline('剧本/大纲/第一卷/0001-夜雨.mind')).toBe('剧本/正文/第一卷/0001-夜雨.script')
    expect(scriptBodyPathForOutline('正文/0001-夜雨.md')).toBeNull()
  })

  it('区间核对：字数/时长/场数各自判定', () => {
    const doc = parseScript(SAMPLE, { fileName: '0001-夜雨.script' })
    const ranges = effectiveScriptRanges('1-20000', '1-20000', '1-100')
    const result = checkScriptRanges(doc.stats, ranges)
    expect(result.ok).toBe(true)
    expect(result.words.actual).toBe(doc.stats.words)

    const tooShort = checkScriptRanges(doc.stats, { words: { min: 99999, max: 100000 } })
    expect(tooShort.ok).toBe(false)
    expect(tooShort.words.ok).toBe(false)
    expect(tooShort.seconds.ok).toBe(true)
  })

  it('时长展示', () => {
    expect(formatScriptDuration(0)).toBe('0 秒')
    expect(formatScriptDuration(45)).toBe('45 秒')
    expect(formatScriptDuration(60)).toBe('1 分钟')
    expect(formatScriptDuration(90)).toBe('1 分 30 秒')
  })

  it('导出类型可被消费（防止类型漂移）', () => {
    const doc: ScriptDocument = parseScript(SAMPLE)
    expect(doc.header.sources.length).toBe(2)
  })

  it('区间展示、集标题与显示标题的缺省装配', () => {
    expect(parseScriptUnitTitle('0001-夜雨.script')).toBe('夜雨')
    expect(parseScriptUnitTitle('番外.script')).toBe('')
    const doc = parseScript(SAMPLE)
    expect(scriptDisplayTitle(doc)).toBe('第1集 夜雨')
    const untitledDoc = parseScript('场1 内景 房间 日\n△ 甲。')
    const untitled = { ...untitledDoc, header: { ...untitledDoc.header, title: '' } }
    expect(scriptDisplayTitle(untitled, '0007-无名.script')).toBe('第7集 无名')
    expect(scriptDisplayTitle(untitled)).toBe('')
  })

  it('首个场次前的多余自由文本给出忽略提示（不静默丢弃）', () => {
    const doc = parseScript('第一集\n这段是场次前的说明\n\n场1 内景 房间 夜\n△ 甲。\n')
    expect(doc.header.title).toBe('第一集')
    expect(doc.issues.some(item => item.code === 'preamble-ignored')).toBe(true)
  })

  it('空角色对白块序列化后仍回读为对白（结构编辑器新块往返）', () => {
    const doc = parseScript('〔集〕第1集 空对白\n\n场1 内景 房间 夜\n：\n（低声）：待填台词\n△ 甲。\n')
    expect(doc.scenes[0].blocks.map(block => block.type)).toEqual(['dialogue', 'dialogue', 'action'])
    expect(doc.scenes[0].blocks[0]).toMatchObject({ type: 'dialogue', character: '', text: '' })
    expect(doc.scenes[0].blocks[1]).toMatchObject({ type: 'dialogue', character: '', parenthetical: '低声', text: '待填台词' })
  })

  it('短路径不推导大纲候选', () => {
    expect(scriptOutlineCandidates('0001-夜雨.script')).toEqual([])
  })

  it('来源链接不带指纹时 hash 为空，〔已小说化〕与自定义头部字段可解析', () => {
    const doc = parseScript(`〔集〕第1集 夜雨
〔改编自〕正文/0001-开端.txt
〔已小说化〕正文/0001-开端.txt
〔平台〕竖屏短剧
〔钩子〕灯灭

场1 内景 房间 夜
△ 甲。
`)
    expect(doc.header.sources).toEqual([{ path: '正文/0001-开端.txt', hash: '' }])
    expect(doc.header.novelized).toEqual([{ path: '正文/0001-开端.txt', hash: '' }])
    expect(doc.header.fields).toEqual({ 平台: '竖屏短剧' })
    expect(doc.header.hooks).toEqual(['灯灭'])
  })

  it('数字编号/点分隔场次头与中文内外景', () => {
    const doc = parseScript(`〔集〕第1集 测试

1. 内景 老宅 夜
△ 甲。

场2 外景·街道·日
△ 乙。

场3 内 房间 日
△ 丙。

场4 外 院子 夜
△ 丁。
`)
    expect(doc.scenes.map(scene => scene.number)).toEqual([1, 2, 3, 4])
    expect(doc.scenes[0].heading).toMatchObject({ interior: '内景', location: '老宅', time: '夜' })
    expect(doc.scenes[1].heading).toMatchObject({ interior: '外景', location: '街道', time: '日' })
    expect(doc.scenes[2].heading.interior).toBe('内景')
    expect(doc.scenes[3].heading.interior).toBe('外景')
  })

  it('场次内〔注〕与其它元数据按备注处理；切至/转场、无标记动作、超长对白都进入解析', () => {
    const doc = parseScript(`〔集〕第1集 测试

场1 内景 房间 夜
〔注〕灯要灭一次
〔平台〕短剧
△ 甲。
切至：外景 街道 日
乙：${'长'.repeat(301)}
这是一段没有 △ 的动作。
`)
    expect(doc.issues.some(item => item.code === 'metadata-after-scene')).toBe(true)
    expect(doc.issues.some(item => item.code === 'dialogue-too-long')).toBe(true)
    expect(doc.scenes[0].blocks.map(block => block.type)).toEqual(['note', 'note', 'action', 'transition', 'dialogue', 'action'])
  })

  it('结构标签/标点/场次前缀不会被误判为对白角色', () => {
    const doc = parseScript(`〔集〕第1集 测试

场1 内景 房间 夜
备注：这是备注不是对白
人物甲，乙：不是对白
场记：不是对白
正常角色：是对白
`)
    expect(doc.scenes[0].blocks.map(block => block.type)).toEqual(['action', 'action', 'action', 'dialogue'])
    expect(doc.scenes[0].blocks[3]).toMatchObject({ character: '正常角色', text: '是对白' })
  })

  it('头部无单元类型、带已小说化/自定义字段与备注时序列化仍可回读', () => {
    const source = `第1集 无单元头
〔已小说化〕正文/0001-开端.txt abc12345
〔平台〕短剧

场1 内景 房间 夜
△ 甲。
〔注〕备注
`
    const doc = parseScript(source)
    const text = serializeScript(doc)
    expect(text).toContain('第1集 无单元头')
    expect(text).toContain('〔已小说化〕正文/0001-开端.txt abc12345')
    expect(text).toContain('〔平台〕短剧')
    expect(text).toContain('〔注〕备注')
    const again = parseScript(text)
    expect(again.header.title).toBe('第1集 无单元头')
    expect(again.header.novelized).toEqual([{ path: '正文/0001-开端.txt', hash: 'abc12345' }])
  })
})
