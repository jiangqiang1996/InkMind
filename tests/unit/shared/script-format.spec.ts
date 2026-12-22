// 剧本格式（.script）解析/序列化/校验/统计单测。
// 覆盖：头部元数据、场次头、人物、动作、对白（含表演提示）、转场、备注、
// 场号补全/重复、空场、来源链接、路径判定、区间核对与归一化 round-trip。
import { describe, it, expect } from 'vitest'
import {
  parseScript,
  serializeScript,
  normalizeScriptContent,
  formatScriptBlock,
  checkScriptRanges,
  describeScriptRangeFailures,
  effectiveScriptRanges,
  isScriptFileName,
  isScriptPath,
  isScriptBodyPath,
  isScriptOutlinePath,
  isScriptOutlineBodyPath,
  scriptBodyPathForOutline,
  scriptOutlineCandidates,
  parseOutlineEpisodeRange,
  resolveOutlineForEpisode,
  formatScriptDuration,
  parseScriptUnitTitle,
  scriptDisplayTitle,
  countSpokenSyllables,
  type ScriptDocument,
} from '../../../src/shared/script-format'
import { countWords } from '../../../src/shared/word-count'

const SAMPLE = `〔集〕第1集 夜雨
〔改编自〕正文/0001-开端.txt 9f2c8a1d
〔改编自〕正文/0002-雨夜.txt a4b7e210
〔钩子〕灯亮时墙上遗像的眼睛动了一下

场1 内景 老宅书房 夜
人物：沈砚、管家

> 雨点砸在窗棂上。沈砚坐在黑暗里，指尖敲着桌面。
> 门开了一条缝，管家探进半个身子。

沈砚（低声）：把灯点上。
（停顿）
管家：是。

> 管家摸索着点灯，火苗一亮，照出墙上的遗像。

-> 外景 老宅院 夜

场2 外景 老宅院 夜
人物：沈砚

> 沈砚站在雨里，抬头看二楼那扇黑着的窗。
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
    expect(first.blocks[6]).toMatchObject({ type: 'transition', text: '外景 老宅院 夜' })

    expect(second.number).toBe(2)
    expect(second.heading).toMatchObject({ interior: '外景', location: '老宅院', time: '夜' })
    expect(doc.issues.filter(item => item.severity === 'error')).toEqual([])
  })

  it('人物表带身份注释时按角色名匹配对白，人物表保留身份且角色统计用角色名', () => {
    const doc = parseScript(`〔集〕第1集 身份

场1 内景 老宅书房 夜
人物：沈砚（修表学徒）、管家（老宅管家）
沈砚（低声）：把灯点上。
管家：是。
`, { fileName: '0001-身份.script' })
    expect(doc.scenes[0].cast).toEqual(['沈砚（修表学徒）', '管家（老宅管家）'])
    expect(doc.scenes[0].blocks[0]).toMatchObject({ type: 'dialogue', character: '沈砚', parenthetical: '低声', text: '把灯点上。' })
    expect(doc.stats.characters).toEqual(['管家', '沈砚'])
    expect(doc.issues.some(item => item.code === 'dialogue-character-not-in-cast')).toBe(false)
    const normalized = normalizeScriptContent(serializeScript(doc))
    expect(normalized).toContain('人物：沈砚（修表学徒）、管家（老宅管家）')
    expect(normalized).toContain('沈砚（低声）：把灯点上。')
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
    // 字数与平台口径同源：全文含元数据头/标题行/人物表，与 count_words 对同一内容的结果一致
    expect(doc.stats.words).toBe(countWords(SAMPLE))
    expect(doc.stats.words).toBe(countWords(serializeScript(doc)))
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
  it('识别剧本文件与正文路径', () => {
    expect(isScriptFileName('0001-夜雨.script')).toBe(true)
    expect(isScriptFileName('0001-夜雨.SCRIPT')).toBe(true)
    expect(isScriptPath('剧本/0001-夜雨.script')).toBe(true)
    expect(isScriptPath('剧本/第一幕/0001-夜雨.script')).toBe(true)
    expect(isScriptPath('作品/剧本/0001-夜雨.script')).toBe(false)
    expect(isScriptPath('正文/0001-夜雨.script')).toBe(false)
    expect(isScriptPath('剧本/0001-夜雨.md')).toBe(false)
    expect(isScriptPath('0001-夜雨.script')).toBe(false)
    expect(isScriptOutlinePath('集纲/0001-夜雨.md')).toBe(true)
    // 规格许可：读取/来源副本/工作空间相对路径用 isScriptBodyPath（写入闸门仍只认顶层 剧本/）
    expect(isScriptBodyPath('资料库/来源剧本/剧本/0001-夜雨.script')).toBe(true)
    expect(isScriptBodyPath('作品甲/剧本/0001-夜雨.script')).toBe(true)
    expect(isScriptBodyPath('剧本/0001-夜雨.script')).toBe(true)
    expect(isScriptBodyPath('正文/0001-夜雨.script')).toBe(false)
    expect(isScriptBodyPath('集纲/0001-夜雨.script')).toBe(false)
    expect(isScriptOutlineBodyPath('资料库/来源剧本/集纲/0001-夜雨.md')).toBe(true)
    expect(isScriptOutlineBodyPath('集纲/0001-夜雨.md')).toBe(true)
  })

  it('剧本正文 ↔ 大纲同构映射', () => {
    expect(scriptOutlineCandidates('剧本/0001-夜雨.script')).toEqual([
      '集纲/0001-夜雨.md',
      '集纲/0001-夜雨.mind',
      '集纲/0001-夜雨.tl',
    ])
    expect(scriptBodyPathForOutline('集纲/0001-夜雨.md')).toBe('剧本/0001-夜雨.script')
    expect(scriptBodyPathForOutline('集纲/第一卷/0001-夜雨.mind')).toBe('剧本/第一卷/0001-夜雨.script')
    expect(scriptBodyPathForOutline('剧本/0001-夜雨.md')).toBeNull()
  })

  it('分组集纲：范围解析与按集号覆盖解析（同名优先、跨度最小）', () => {
    expect(parseOutlineEpisodeRange('0001-0010.md')).toEqual({ start: 1, end: 10 })
    expect(parseOutlineEpisodeRange('集纲/0001-0010-第一卷.md')).toEqual({ start: 1, end: 10 })
    expect(parseOutlineEpisodeRange('0001-夜雨.md')).toBeNull()
    expect(parseOutlineEpisodeRange('0005-0005.md')).toBeNull()
    expect(parseOutlineEpisodeRange('0010-0001.md')).toBeNull()
    expect(parseOutlineEpisodeRange('0001-2012末日.md')).toBeNull()
    expect(scriptBodyPathForOutline('集纲/0001-0010.md')).toBeNull()
    const files = ['集纲/0001-0010.md', '集纲/0005-0008.md', '集纲/0005-夜雨.md', '集纲/0011-0020.md']
    expect(resolveOutlineForEpisode('剧本/0005-夜雨.script', files)).toBe('集纲/0005-夜雨.md')
    expect(resolveOutlineForEpisode('剧本/0006-转折.script', files)).toBe('集纲/0005-0008.md')
    expect(resolveOutlineForEpisode('剧本/0002-开端.script', files)).toBe('集纲/0001-0010.md')
    expect(resolveOutlineForEpisode('剧本/0015-反转.script', files)).toBe('集纲/0011-0020.md')
    expect(resolveOutlineForEpisode('剧本/0021-未知.script', files)).toBeNull()
  })

  it('区间核对：唯一门槛是单集总时长（各场估算之和）；字数与场数只统计、单场时长不设门槛', () => {
    const doc = parseScript(SAMPLE, { fileName: '0001-夜雨.script' })
    const ranges = effectiveScriptRanges()
    const result = checkScriptRanges(doc.stats, ranges)
    expect(ranges).toEqual({ seconds: { min: 60, max: 120 } })
    expect(result.seconds.actual).toBe(doc.stats.estimatedSeconds)
    expect(result).not.toHaveProperty('words')
    expect(result).not.toHaveProperty('scenes')
    expect('sceneSeconds' in ranges).toBe(false)
    expect(doc.stats.sceneDurations.length).toBeGreaterThan(0)
    expect(doc.stats.sceneDurations.every(item =>
      Math.abs(item.speechSeconds + item.pauseSeconds + item.actionSeconds + item.transitionSeconds + item.subtitleSeconds - item.seconds) < 1e-9,
    )).toBe(true)
    // 单值区间（min=max）同样参与核对：整集时长等于目标值即通过
    expect(checkScriptRanges({ ...doc.stats, estimatedSeconds: 90 }, { seconds: { min: 90, max: 90 } }).ok).toBe(true)
  })

  it('单场时长只展示不校验；整集总时长越界才失败', () => {
    const stats = parseScript(SAMPLE, { fileName: '0001-夜雨.script' }).stats
    expect('sceneSeconds' in effectiveScriptRanges()).toBe(false)
    // 任意单场时长都只是展示，不参与判定
    const longScene = {
      ...stats,
      sceneDurations: stats.sceneDurations.map((item, index) => ({
        ...item,
        ...(index === 0 ? { seconds: 999 } : {}),
      })),
    }
    expect(checkScriptRanges(stats, { seconds: { min: 1, max: 10000 } }).ok).toBe(true)
    expect(checkScriptRanges(longScene, { seconds: { min: 1, max: 10000 } }).ok).toBe(true)
    // 整集总时长是唯一门槛
    expect(checkScriptRanges({ ...stats, estimatedSeconds: 60 }, { seconds: { min: 60, max: 120 } }).ok).toBe(true)
    expect(checkScriptRanges({ ...stats, estimatedSeconds: 121 }, { seconds: { min: 60, max: 120 } }).ok).toBe(false)
    expect(checkScriptRanges({ ...stats, estimatedSeconds: 59.5 }, { seconds: { min: 60, max: 120 } }).ok).toBe(false)
    const failures = describeScriptRangeFailures(checkScriptRanges({ ...stats, estimatedSeconds: 121 }, { seconds: { min: 60, max: 120 } }))
    expect(failures).toHaveLength(1)
    expect(failures[0]).toContain('单集时长')
    expect(failures[0]).toContain('高于上限 1 秒')
  })

  it('分块时长估算：语音音节/停顿、动作节拍、独立字幕与转场；制作说明不额外计时', () => {
    const base = `〔集〕第1集 计时

场1 内景 房间 日
人物：甲

> 甲推开门，放下包，坐到椅上。
甲（慢）：你好，世界。
（停顿 2 秒）
甲：快走！
字幕：出口在左边
镜头：全景 缓慢推进
美术：墙上挂着一幅很长的油画，桌上有三本书和一只旧茶杯。
音乐：低沉鼓点渐强。
道具：一把钥匙。
特效：窗外闪电划过。
-> 硬切
`
    const doc = parseScript(base)
    const scene = doc.scenes[0]!
    // 标题、场次头、人物、镜头/美术/音乐/道具/特效制作说明均不计时
    expect(scene.timing.actionSeconds).toBeGreaterThan(0)
    expect(scene.timing.speechSeconds).toBeGreaterThan(0)
    expect(scene.timing.pauseSeconds).toBeGreaterThan(0)
    expect(scene.timing.transitionSeconds).toBe(0) // 硬切不计时
    expect(scene.timing.subtitleSeconds).toBeGreaterThan(0)
    // 同样的制作说明加料不改变时长
    const notesOnly = base.replace('美术：墙上挂着一幅很长的油画，桌上有三本书和一只旧茶杯。', '美术：墙上挂着一幅很长的油画，桌上有三本书和一只旧茶杯，窗帘、台灯、地毯、挂钟与花瓶一应俱全。')
    const changed = parseScript(notesOnly)
    expect(changed.scenes[0]!.estimatedSeconds).toBe(scene.estimatedSeconds)

    // 对白选段单独验证：中文 6 音节 + 慢速提示 + 停顿时长
    const speech = parseScript(`〔集〕第1集 仅对白\n\n场1 内景 房间 日\n甲（慢）：一二三四五六。\n`)
    const speechScene = speech.scenes[0]!
    expect(speechScene.timing.actionSeconds).toBe(0)
    expect(speechScene.timing.speechSeconds).toBeCloseTo(6 / (4 * 0.85), 1)
    expect(speechScene.timing.pauseSeconds).toBeGreaterThan(0)
    // 叠化转场计时
    const dissolve = parseScript('〔集〕第1集 转场\n\n场1 内景 房间 日\n> 甲走。\n-> 叠化\n')
    expect(dissolve.scenes[0]!.timing.transitionSeconds).toBe(0.8)
    // 数字/英文按读音估算，不复用平台字数
    const numeric = parseScript('〔集〕第1集 数字\n\n场1 内景 房间 日\n甲：2026年，OK。\n')
    expect(numeric.scenes[0]!.timing.speechSeconds).toBeGreaterThan(0)

    // 音节估算边界：万位零段、长编号逐位读、小数与百分数、英文缩写/静音 e、中文停顿数字
    expect(countSpokenSyllables('10000')).toBe(2)
    expect(countSpokenSyllables('13800138000')).toBe(11)
    expect(countSpokenSyllables('3.5')).toBe(3)
    expect(countSpokenSyllables('hello cake')).toBe(3)
    const pauses = parseScript(`〔集〕第1集 停顿

场1 内景 房间 日
甲（停顿半秒）：一。
甲（停顿三秒）：二。
甲（停顿十二秒）：三。
`)
    // 三次对白各含句末停顿与轮次间隔，提示内停顿 0.5 + 3 + 12 秒必须全部计入
    expect(pauses.scenes[0]!.timing.pauseSeconds).toBeGreaterThan(17)
  })

  it('来源副本路径同样推导同集集纲与正文（保留前缀）', () => {
    expect(scriptOutlineCandidates('资料库/来源剧本/剧本/0001-夜雨.script')).toEqual([
      '资料库/来源剧本/集纲/0001-夜雨.md',
      '资料库/来源剧本/集纲/0001-夜雨.mind',
      '资料库/来源剧本/集纲/0001-夜雨.tl',
    ])
    expect(scriptBodyPathForOutline('资料库/来源剧本/集纲/0001-夜雨.md')).toBe('资料库/来源剧本/剧本/0001-夜雨.script')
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
    expect(doc.issues.some(item => item.code === 'scene-heading-invalid')).toBe(false)
  })

  it('普通「场」字头动作不产生阻断错误；多词时间与相对路径文件名归一正确', () => {
    const doc = parseScript(`〔集〕第1集 测试

场1 内景 客厅 夜 雨
场内灯光骤暗。
场景一转，众人来到院中。
场记：不是对白
场长：也不是对白
`, { fileName: '正文/0001-夜雨.script' })
    expect(doc.scenes[0].heading).toMatchObject({ location: '客厅', time: '夜 雨' })
    expect(doc.scenes[0].blocks.map(block => block.type)).toEqual(['action', 'action', 'action', 'action'])
    expect(doc.issues.some(item => item.severity === 'error')).toBe(false)
    expect(doc.header.title).toBe('第1集 测试')
    const untitled = parseScript('场1 内景 客厅 夜\n> 无标题。\n', { fileName: '正文/0006-转折.script' })
    expect(untitled.header.title).toBe('转折')
  })

  it('对白前缀括号只剥离首个表演提示，保留台词末尾括号；独立括号行不被贪婪吞并', () => {
    const doc = parseScript(`〔集〕第1集 测试

场1 内景 客厅 夜
沈砚：（低声）你来了（笑）
（甲）乙（丙）
`, { fileName: '0001-测试.script' })
    expect(doc.scenes[0].blocks[0]).toMatchObject({ type: 'dialogue', character: '沈砚', parenthetical: '低声', text: '你来了（笑）' })
    expect(doc.scenes[0].blocks[1]).toMatchObject({ type: 'action', text: '（甲）乙（丙）' })
    const normalized = normalizeScriptContent(serializeScript(doc), { fileName: '0001-测试.script' })
    expect(normalized).toContain('沈砚（低声）：你来了（笑）')
  })

  it('支持完整剧本元素：场次修饰、旁白/画外音、字幕、音效、音乐、镜头、动作与转场', () => {
    const EXTENDED = `〔集〕第1集 测试

场1 闪回 内景 老宅书房 夜
人物：沈砚、管家
> 雨点砸在窗棂上。
> 门开了一条缝。
沈砚（画外音）：把灯点上。
（停顿）
旁白：三年前，这座宅子还亮着灯。
画外音：有人来了。
VO：远处传来钟声。
字幕：三年后
屏幕文字：旧宅
花字：注意
音效：雷声轰鸣
SFX：门轴轻响
音乐：低沉的钢琴渐入
BGM：鼓点逼近
镜头：特写 掌心断木屑
景别：全景 老宅院
-> 外景 街道 日

场2 内景 客厅 傍晚（梦境）
登场人物：沈砚
> 灯灭。

场3 内/外 院子 日/夜
> 风吹过。

场4 外/内 走廊 连续
> 脚步声。
`
    const doc = parseScript(EXTENDED, { fileName: '0001-测试.script' })
    expect(doc.scenes).toHaveLength(4)
    expect(doc.scenes[0].heading).toMatchObject({ modifier: '闪回', interior: '内景', location: '老宅书房', time: '夜' })
    expect(doc.scenes[1].heading).toMatchObject({ modifier: '梦境', interior: '内景', location: '客厅', time: '傍晚' })
    expect(doc.scenes[2].heading).toMatchObject({ modifier: '', interior: '内外景', location: '院子', time: '日/夜' })
    expect(doc.scenes[3].heading).toMatchObject({ modifier: '', interior: '内外景', location: '走廊', time: '连续' })
    expect(doc.scenes[0].cast).toEqual(['沈砚', '管家'])
    expect(doc.scenes[1].cast).toEqual(['沈砚'])
    expect(doc.scenes[0].blocks.map(block => block.type)).toEqual([
      'action', 'action', 'dialogue', 'parenthetical',
      'narration', 'narration', 'narration',
      'subtitle', 'subtitle', 'subtitle',
      'sfx', 'sfx', 'music', 'music', 'shot', 'shot', 'transition',
    ])
    expect(doc.scenes[0].blocks[2]).toMatchObject({ type: 'dialogue', character: '沈砚', parenthetical: '画外音', text: '把灯点上。' })
    expect(doc.scenes[0].blocks[4]).toMatchObject({ type: 'narration', label: '旁白', text: '三年前，这座宅子还亮着灯。' })
    expect(doc.scenes[0].blocks[5]).toMatchObject({ type: 'narration', label: '画外音', text: '有人来了。' })
    expect(doc.scenes[0].blocks[7]).toMatchObject({ type: 'subtitle', label: '字幕', text: '三年后' })
    expect(doc.scenes[0].blocks[11]).toMatchObject({ type: 'sfx', label: 'SFX', text: '门轴轻响' })
    expect(doc.scenes[0].blocks[16]).toMatchObject({ type: 'transition', text: '外景 街道 日' })
    // 旁白/字幕/音效等元素不进入人物表；对白含旁白，动作含其余非对白元素
    expect(doc.stats.characters).toEqual(['管家', '沈砚'])
    expect(doc.stats.dialogueWords).toBeGreaterThan(0)
    expect(doc.stats.actionWords).toBeGreaterThan(0)
    expect(doc.stats.words).toBeGreaterThanOrEqual(doc.stats.dialogueWords + doc.stats.actionWords)

    const text = serializeScript(doc)
    expect(text).toContain('场1 闪回 内景 老宅书房 夜')
    expect(text).toContain('场2 梦境 内景 客厅 傍晚')
    expect(text).toContain('场3 内外景 院子 日/夜')
    expect(text).toContain('旁白：三年前，这座宅子还亮着灯。')
    expect(text).toContain('画外音：有人来了。')
    expect(text).toContain('屏幕文字：旧宅')
    expect(text).toContain('SFX：门轴轻响')
    expect(text).toContain('BGM：鼓点逼近')
    expect(text).toContain('景别：全景 老宅院')
    expect(text).toContain('> 雨点砸在窗棂上。')
    expect(text).toContain('-> 外景 街道 日')
    expect(text).not.toContain('△')
    expect(text).not.toContain('→')
    const again = parseScript(text, { fileName: '0001-测试.script' })
    const shapeOf = (scene: typeof doc.scenes[number]) => ({
      number: scene.number,
      heading: {
        modifier: scene.heading.modifier,
        interior: scene.heading.interior,
        location: scene.heading.location,
        time: scene.heading.time,
      },
      cast: scene.cast,
      blocks: scene.blocks.map(block => ({
        type: block.type,
        text: block.text,
        character: block.character,
        parenthetical: block.parenthetical,
        label: block.label,
      })),
    })
    expect(again.scenes.map(shapeOf)).toEqual(doc.scenes.map(shapeOf))
  })

  it('制作级要素（美术/灯光、造型/声线、道具、特效）识别为结构化块并保留原始标签往返', () => {
    const doc = parseScript(`〔集〕第1集 夜雨

场1 内景 老宅书房 夜
人物：沈砚、管家
美术：民国书房，深色木窗，煤油灯暖黄侧光
灯光：雨夜冷光从窗缝透入
造型：沈砚，二十多岁，清瘦，深灰长衫，声线低沉
声线：管家，沙哑缓慢
道具：煤油灯，铜座玻璃罩，灯芯半干
特效：灯焰骤亮，火星四散后收回
镜头：中景 沈砚坐在黑暗里
> 雨点砸在窗棂上。
`)
    expect(doc.scenes[0].blocks.map(block => block.type)).toEqual(['art', 'art', 'styling', 'styling', 'prop', 'vfx', 'shot', 'action'])
    expect(doc.scenes[0].blocks[0]).toMatchObject({ type: 'art', label: '美术', text: '民国书房，深色木窗，煤油灯暖黄侧光' })
    expect(doc.scenes[0].blocks[1]).toMatchObject({ type: 'art', label: '灯光', text: '雨夜冷光从窗缝透入' })
    expect(doc.scenes[0].blocks[3]).toMatchObject({ type: 'styling', label: '声线', text: '管家，沙哑缓慢' })
    expect(doc.scenes[0].blocks[4]).toMatchObject({ type: 'prop', label: '道具', text: '煤油灯，铜座玻璃罩，灯芯半干' })
    expect(doc.scenes[0].blocks[5]).toMatchObject({ type: 'vfx', label: '特效', text: '灯焰骤亮，火星四散后收回' })
    // 制作级标签不得被误判成对白角色或触发格式警告
    expect(doc.issues.filter(issue => issue.severity === 'error')).toEqual([])
    const text = serializeScript(doc)
    expect(text).toContain('美术：民国书房，深色木窗，煤油灯暖黄侧光')
    expect(text).toContain('灯光：雨夜冷光从窗缝透入')
    expect(text).toContain('声线：管家，沙哑缓慢')
    expect(text).toContain('道具：煤油灯，铜座玻璃罩，灯芯半干')
    expect(text).toContain('特效：灯焰骤亮，火星四散后收回')
    const again = parseScript(text)
    expect(again.scenes[0].blocks.map(block => [block.type, block.label, block.text]))
      .toEqual(doc.scenes[0].blocks.map(block => [block.type, block.label, block.text]))
    expect(doc.stats.actionWords).toBeGreaterThan(0)
  })

  it('粘贴稿宽容：旧符号动作/转场仍可解析，落盘归一为文字标签', () => {
    const doc = parseScript(`〔集〕第1集 旧稿

场1 内景 房间 夜
△ 旧动作一。
▲ 旧动作二。
动作：旧动作三。
→ 切至：外景 街道 日
转场：外景 码头 夜
`)
    expect(doc.scenes[0].blocks.map(block => block.type)).toEqual(['action', 'action', 'action', 'transition', 'transition'])
    expect(doc.scenes[0].blocks[0].text).toBe('旧动作一。')
    expect(doc.scenes[0].blocks[1].text).toBe('旧动作二。')
    expect(doc.scenes[0].blocks[2].text).toBe('旧动作三。')
    expect(doc.scenes[0].blocks[3].text).toBe('外景 街道 日')
    expect(doc.scenes[0].blocks[4].text).toBe('外景 码头 夜')
    const text = serializeScript(doc)
    expect(text).toContain('> 旧动作一。')
    expect(text).toContain('> 旧动作二。')
    expect(text).toContain('> 旧动作三。')
    expect(text).toContain('-> 外景 街道 日')
    expect(text).toContain('-> 外景 码头 夜')
    expect(text).not.toContain('△')
    expect(text).not.toContain('▲')
    expect(text).not.toContain('→')
  })

  it('单块标准行格式化：缺省标签按类型规范名输出', () => {
    expect(formatScriptBlock({ type: 'action', text: '甲。', line: 1 })).toBe('> 甲。')
    expect(formatScriptBlock({ type: 'dialogue', character: '甲', parenthetical: '低声', text: '乙。', line: 2 })).toBe('甲（低声）：乙。')
    expect(formatScriptBlock({ type: 'parenthetical', text: '停顿', line: 3 })).toBe('（停顿）')
    expect(formatScriptBlock({ type: 'transition', text: '切至', line: 4 })).toBe('-> 切至')
    expect(formatScriptBlock({ type: 'note', text: '灯要灭', line: 5 })).toBe('〔注〕灯要灭')
    expect(formatScriptBlock({ type: 'narration', text: '后来。', line: 6 })).toBe('旁白：后来。')
    expect(formatScriptBlock({ type: 'subtitle', text: '三年后', line: 7 })).toBe('字幕：三年后')
    expect(formatScriptBlock({ type: 'sfx', text: '雷声', line: 8 })).toBe('音效：雷声')
    expect(formatScriptBlock({ type: 'music', text: '钢琴', line: 9 })).toBe('音乐：钢琴')
    expect(formatScriptBlock({ type: 'shot', text: '特写', line: 10 })).toBe('镜头：特写')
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

  it('结构编辑自由修饰与任意时间可往返（不会把时间并进地点）', () => {
    const doc = parseScript(`〔集〕第1集 测试

场1 长镜头 内景 老宅 傍晚时分
> 甲。

场2 梦境·内景·走廊·午夜后
> 乙。
`)
    expect(doc.scenes[0].heading).toMatchObject({ modifier: '长镜头', interior: '内景', location: '老宅', time: '傍晚时分' })
    expect(doc.scenes[1].heading).toMatchObject({ modifier: '梦境', interior: '内景', location: '走廊', time: '午夜后' })
    const again = parseScript(serializeScript(doc))
    expect(again.scenes.map(scene => scene.heading)).toMatchObject([
      { modifier: '长镜头', interior: '内景', location: '老宅', time: '傍晚时分' },
      { modifier: '梦境', interior: '内景', location: '走廊', time: '午夜后' },
    ])
  })

  it('单元类型无标题时保留单元头，不被重开丢失', () => {
    const doc = parseScript('〔集〕\n\n场1 内景 夜\n> 甲。\n')
    const text = serializeScript(doc)
    expect(text).toContain('〔集〕')
    expect(parseScript(text).header.unitKind).toBe('集')
  })

  it('自由文本中的换行在块/头部序列化时压成单行，不污染行式结构', () => {
    const block = formatScriptBlock({
      type: 'dialogue',
      character: '甲\n乙',
      parenthetical: '低声\r\n停顿',
      text: '第一行\n第二行',
      line: 1,
    })
    expect(block).toBe('甲 乙（低声 停顿）：第一行 第二行')
    const doc = parseScript('〔集〕第1集 测试\n\n场1 内景 夜\n> 甲。\n', { fileName: '0001-夜雨.script' })
    doc.header.title = '第1集\n夜雨'
    doc.header.hooks = ['钩子\n一']
    doc.scenes[0].blocks[0]!.text = '动作\n二'
    const text = serializeScript(doc)
    expect(text).toContain('〔集〕第1集 夜雨')
    expect(text).toContain('〔钩子〕钩子 一')
    expect(text).toContain('> 动作 二')
    const roundTrip = parseScript(text)
    expect(roundTrip.header.title).toBe('第1集 夜雨')
    expect(roundTrip.header.hooks).toEqual(['钩子 一'])
    expect(roundTrip.scenes[0].blocks[0]!.text).toBe('动作 二')
  })
})
