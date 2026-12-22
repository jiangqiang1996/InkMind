// 剧本设定解析与剧本项目路径：设计/剧本设定/00-剧本设定.md 是项目级真源，
// 全局写作参数只做缺省兜底；目录与小说同构（顶层没有 剧本/ 一层）。
import { describe, it, expect } from 'vitest'
import { C } from '../../../src/shared/app-config'
import {
  parseScreenplaySettings,
  screenplaySettingsDir,
  screenplaySettingsPath,
  screenplayCharacterPath,
  screenplayContinuityPath,
  screenplayVisualAssetsDir,
  screenplayVisualAssetsSubdir,
  screenplayVisualAssetsIndexPath,
  parseFlexibleRange,
  parseDurationSecondsRange,
} from '../../../src/shared/screenplay-settings'

const d = C().dirNames

describe('screenplay-settings / 路径', () => {
  it('默认路径与小说同构，无顶层 剧本/', () => {
    expect(screenplaySettingsDir()).toBe(`${d.design}/${d.screenplaySettingsDir}`)
    expect(screenplaySettingsPath()).toBe(`${d.design}/${d.screenplaySettingsDir}/${d.screenplaySettingsFile}`)
    expect(screenplayCharacterPath()).toBe(`${d.design}/${d.characterDesign}/${d.screenplayCharacterFile}`)
    expect(screenplayContinuityPath()).toBe(`${d.foreshadow}/${d.screenplayContinuityFile}`)
    expect(screenplayVisualAssetsDir()).toBe(`${d.design}/${d.screenplayVisualAssetsDir}`)
    expect(screenplayVisualAssetsSubdir('character')).toBe(`${d.design}/${d.screenplayVisualAssetsDir}/${d.screenplayVisualAssetsCharacterDir}`)
    expect(screenplayVisualAssetsSubdir('scene')).toBe(`${d.design}/${d.screenplayVisualAssetsDir}/${d.screenplayVisualAssetsSceneDir}`)
    expect(screenplayVisualAssetsSubdir('prop')).toBe(`${d.design}/${d.screenplayVisualAssetsDir}/${d.screenplayVisualAssetsPropDir}`)
    expect(screenplayVisualAssetsIndexPath()).toBe(`${d.design}/${d.screenplayVisualAssetsDir}/${d.screenplayVisualAssetsIndexFile}`)
  })

  it('来源剧本副本前缀：路径以参考根为前提，不出现绝对路径或前导斜杠', () => {
    const prefix = `${d.material}/来源剧本`
    expect(screenplaySettingsPath(prefix)).toBe(`${prefix}/${d.design}/${d.screenplaySettingsDir}/${d.screenplaySettingsFile}`)
    expect(screenplayCharacterPath(prefix)).toBe(`${prefix}/${d.design}/${d.characterDesign}/${d.screenplayCharacterFile}`)
    expect(screenplayContinuityPath(prefix)).toBe(`${prefix}/${d.foreshadow}/${d.screenplayContinuityFile}`)
    expect(screenplaySettingsDir('/')).toBe(`${d.design}/${d.screenplaySettingsDir}`)
  })
})

describe('screenplay-settings / 解析', () => {
  it('出厂模板的占位括号不构成有效设定：缺项留 null，不覆盖全局区间', () => {
    const parsed = parseScreenplaySettings(C().screenplay.settingsTemplate)
    expect(parsed.form).toBe('')
    expect(parsed.aspect).toBe('')
    expect(parsed.episodeCount).toBe('')
    expect(parsed.episodeSeconds).toBeNull()
    expect(parsed.episodeWords).toBeNull()
    expect(parsed.sceneCount).toBeNull()
    expect(parsed).not.toHaveProperty('sceneSeconds')
    expect(parsed.outlineBatch).toBeNull()
    expect(parsed.outlineFileMode).toBeNull()
  })

  it('宽容中英文冒号、强调、列表前缀与全角数字', () => {
    const parsed = parseScreenplaySettings([
      '# 剧本设定',
      '',
      '- 形态：剧集',
      '- **画幅/呈现**：横屏16:9',
      '- 季数：（按需）',
      '- 总集数：12',
      '- 单集时长：３０-45 分钟',
      '- 单集字数：800~1200',
      '- 每集场数：4 至 8 场',
      '- 大纲分组：每 3 集一纲（可按需修改）',
    ].join('\n'))
    expect(parsed.form).toBe('剧集')
    expect(parsed.aspect).toBe('横屏16:9')
    expect(parsed.episodeCount).toBe('12')
    expect(parsed.episodeSeconds).toEqual({ min: 1800, max: 2700 })
    expect(parsed.episodeWords).toEqual({ min: 800, max: 1200 })
    expect(parsed.sceneCount).toEqual({ min: 4, max: 8 })
    expect(parsed.outlineBatch).toBe(3)
  })

  it('单场时长已取消：旧设定里的单场时长不再解析，也不参与区间合并', () => {
    const parsed = parseScreenplaySettings('- 单集时长：90-150 秒\n- 每集场数：4-8\n- 单场时长：1-15 秒\n')
    expect(parsed.episodeSeconds).toEqual({ min: 90, max: 150 })
    expect(parsed.sceneCount).toEqual({ min: 4, max: 8 })
    expect(parsed).not.toHaveProperty('sceneSeconds')
    expect(parsed.fields['单场时长']).toBe('1-15 秒')
  })

  it('时长为秒/分钟与单值；非法/反向区间回退 null', () => {
    expect(parseDurationSecondsRange('90 秒')).toEqual({ min: 90, max: 90 })
    expect(parseDurationSecondsRange('1分30秒-2分')).toEqual({ min: 90, max: 120 })
    expect(parseDurationSecondsRange('1-2 分钟')).toEqual({ min: 60, max: 120 })
    expect(parseDurationSecondsRange('60秒-120秒')).toEqual({ min: 60, max: 120 })
    expect(parseDurationSecondsRange('45分钟-60分钟')).toEqual({ min: 2700, max: 3600 })
    expect(parseDurationSecondsRange('1.5分钟')).toEqual({ min: 90, max: 90 })
    expect(parseDurationSecondsRange('0.7分钟')).toEqual({ min: 42, max: 42 })
    expect(parseDurationSecondsRange('（60-120 秒）')).toEqual({ min: 60, max: 120 })
    expect(parseScreenplaySettings('- 单集时长：（60-120 秒）').episodeSeconds).toEqual({ min: 60, max: 120 })
    expect(parseDurationSecondsRange('90秒（按平台要求）')).toEqual({ min: 90, max: 90 })
    expect(parseDurationSecondsRange('60秒-')).toBeNull()
    expect(parseDurationSecondsRange('')).toBeNull()
    expect(parseDurationSecondsRange('（秒区间，如 1-15 秒）')).toBeNull()
    expect(parseDurationSecondsRange('30-10 秒')).toBeNull()
    expect(parseFlexibleRange('abc')).toBeNull()
    expect(parseFlexibleRange('3-6 场')).toEqual({ min: 3, max: 6 })
  })

  it('大纲分组：任意正整数；占位/零/非数字回退 null', () => {
    expect(parseScreenplaySettings('- 大纲分组：每 10 集一纲').outlineBatch).toBe(10)
    expect(parseScreenplaySettings('- 大纲分组：２集').outlineBatch).toBe(2)
    expect(parseScreenplaySettings('- 大纲分组：（每 x 集一纲，x 可为任意正整数，缺省 1）').outlineBatch).toBeNull()
    expect(parseScreenplaySettings('- 大纲分组：每 0 集一纲').outlineBatch).toBeNull()
    expect(parseScreenplaySettings('- 大纲分组：按批次').outlineBatch).toBeNull()
  })

  it('集纲文件布局：每集一个 / 每批一个；缺省与占位回退 null（按每集一个处理）', () => {
    expect(parseScreenplaySettings('- 集纲文件：每集一个').outlineFileMode).toBe('per-episode')
    expect(parseScreenplaySettings('- 集纲文件：一个文件多集').outlineFileMode).toBe('per-batch')
    expect(parseScreenplaySettings('- 集纲文件：每 10 集一个文件').outlineFileMode).toBe('per-batch')
    expect(parseScreenplaySettings('- 集纲落点：分组').outlineFileMode).toBe('per-batch')
    expect(parseScreenplaySettings('- 集纲文件：（每集一个或每批一个）').outlineFileMode).toBeNull()
    expect(parseScreenplaySettings('- 集纲文件：按需').outlineFileMode).toBeNull()
    expect(parseScreenplaySettings('').outlineFileMode).toBeNull()
  })
})
