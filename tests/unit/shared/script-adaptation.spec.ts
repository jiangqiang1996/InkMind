// 小说改编/剧本小说化指令装配单测：参数、来源、默认值与「先大纲再写」约束。
import { describe, it, expect } from 'vitest'
import { buildAdaptationPrompt, buildNovelizePrompt } from '../../../src/shared/script-adaptation'
import { C } from '../../../src/shared/app-config'

const base = {
  form: 'shortDrama' as const,
  totalEpisodes: 80,
  episodeSeconds: '60-120',
  episodeWords: '300-600',
  scenesPerEpisode: '3-6',
  sourceScope: 'chapters' as const,
  sources: ['正文/0001-开端.txt', '正文/0002-雨夜.txt'],
  scale: 'moderate' as const,
  keep: '主线复仇与结局反转',
  cut: '商战支线',
  audience: '下沉市场女性观众',
  notes: '不要旁白',
  generation: 'outline' as const,
}

describe('script-adaptation / 改编指令', () => {
  it('包含目标形态、集数、单集参数、来源与保留/删减', () => {
    const prompt = buildAdaptationPrompt(base)
    expect(prompt).toContain('竖屏短剧')
    expect(prompt).toContain('80 集')
    expect(prompt).toContain('60-120 秒')
    expect(prompt).toContain('300-600 字')
    expect(prompt).toContain('3-6 场')
    expect(prompt).toContain('正文/0001-开端.txt')
    expect(prompt).toContain('主线复仇与结局反转')
    expect(prompt).toContain('商战支线')
    expect(prompt).toContain('不要旁白')
  })

  it('默认先出大纲并停下，不在大纲阶段批量写剧本', () => {
    const prompt = buildAdaptationPrompt(base)
    expect(prompt).toContain('不要直接批量写完全部剧本')
    expect(prompt).toContain('大纲落盘后停下')
    expect(prompt).not.toContain('先写前 3–5 集剧本')
  })

  it('firstBatch 模式明确先写 3–5 集再停', () => {
    const prompt = buildAdaptationPrompt({ ...base, generation: 'firstBatch' })
    expect(prompt).toContain('前 3–5 集剧本')
  })

  it('空参数回退出厂短剧区间', () => {
    const prompt = buildAdaptationPrompt({ ...base, episodeSeconds: '', episodeWords: '', scenesPerEpisode: '' })
    expect(prompt).toContain(C().writing.screenplay.defaultEpisodeSeconds)
    expect(prompt).toContain(C().writing.screenplay.defaultEpisodeWords)
    expect(prompt).toContain(C().writing.screenplay.defaultSceneCount)
  })
})

describe('script-adaptation / 小说化指令', () => {
  it('包含来源、目标章节、叙述要求与章节化顺序', () => {
    const prompt = buildNovelizePrompt({
      sources: ['剧本/正文/0001-夜雨.script'],
      targetRange: '接续正文最大章号',
      voice: '第一人称过去时',
      chaptersPerEpisode: '2 章',
      notes: '保留原台词',
    })
    expect(prompt).toContain('剧本/正文/0001-夜雨.script')
    expect(prompt).toContain('接续正文最大章号')
    expect(prompt).toContain('第一人称过去时')
    expect(prompt).toContain('2 章')
    expect(prompt).toContain('2. 章节化：一集拆 2 章')
    expect(prompt).toContain('chapter_write')
    expect(prompt).toContain('〔已小说化〕')
  })
})
