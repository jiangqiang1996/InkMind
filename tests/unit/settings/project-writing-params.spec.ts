// 项目级写作参数：项目覆盖 > 00-剧本设定.md > 全局 > 出厂默认（按字段独立）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const state = vi.hoisted(() => ({
  chapterWords: '2000-3000',
  script: { seconds: '60-120', words: '300-600', scenes: '3-6', sceneSeconds: '1-30' },
}))

vi.mock('../../../src/main/settings/runtime-settings', () => ({
  getChapterWordsSetting: async () => state.chapterWords,
  getScreenplayRangesSetting: async () => state.script,
}))

const {
  projectWritingParamsPath,
  readProjectWritingOverrides,
  saveProjectWritingOverrides,
  resolveProjectWritingParams,
  resolveChapterWordRange,
  resolveScriptRanges,
} = await import('../../../src/main/settings/project-writing-params.js')

let cwd: string

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'project-writing-params-'))
  state.chapterWords = '2000-3000'
  state.script = { seconds: '60-120', words: '300-600', scenes: '3-6', sceneSeconds: '1-30' }
})

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})

describe('项目写作参数', () => {
  it('未设置项目参数时回退全局写作参数', async () => {
    const payload = await resolveProjectWritingParams(cwd, 'novel')
    expect(payload.project).toEqual({})
    expect(payload.effective.chapterWords).toBe('2000-3000')
    expect(payload.sources.chapterWords).toBe('global')
    expect(payload.effective.screenplay.sceneSeconds).toBe('1-30')
    expect(payload.sources.screenplay.sceneSeconds).toBe('global')
    expect(await resolveChapterWordRange(cwd)).toEqual({ min: 2000, max: 3000 })
  })

  it('小说项目覆盖章节字数；未覆盖字段回退全局', async () => {
    await saveProjectWritingOverrides(cwd, { chapterWords: '2200-2800' })
    const payload = await resolveProjectWritingParams(cwd, 'novel')
    expect(payload.effective.chapterWords).toBe('2200-2800')
    expect(payload.sources.chapterWords).toBe('project')
    expect(await resolveChapterWordRange(cwd)).toEqual({ min: 2200, max: 2800 })
  })

  it('剧本：项目覆盖优先于 00-剧本设定.md，未覆盖字段由设定文件再回退全局', async () => {
    const settingsRel = join('设计', '剧本设定', '00-剧本设定.md')
    await mkdir(join(cwd, '设计', '剧本设定'), { recursive: true })
    await writeFile(join(cwd, settingsRel), '- 单集时长：90-150 秒\n- 单集字数：400-800\n- 每集场数：4-8\n- 单场时长：1-20 秒\n', 'utf-8')
    await saveProjectWritingOverrides(cwd, { screenplay: { seconds: '45-60', sceneSeconds: '1-12' } })
    const payload = await resolveProjectWritingParams(cwd, 'screenplay')
    expect(payload.effective.screenplay).toEqual({
      seconds: '45-60',
      words: '400-800',
      scenes: '4-8',
      sceneSeconds: '1-12',
    })
    expect(payload.sources.screenplay).toEqual({
      seconds: 'project',
      words: 'project-file',
      scenes: 'project-file',
      sceneSeconds: 'project',
    })
    expect(payload.projectFile).toMatchObject({ seconds: '90-150', words: '400-800' })
    expect(await resolveScriptRanges(cwd)).toEqual({
      seconds: { min: 45, max: 60 },
      words: { min: 400, max: 800 },
      scenes: { min: 4, max: 8 },
      sceneSeconds: { min: 1, max: 12 },
    })
  })

  it('仅修改项目覆盖字段，清除字段删除覆盖文件；非法值拒绝保存', async () => {
    await saveProjectWritingOverrides(cwd, { chapterWords: '2100-2600' })
    expect(existsSync(projectWritingParamsPath(cwd))).toBe(true)
    await saveProjectWritingOverrides(cwd, { chapterWords: null })
    expect(existsSync(projectWritingParamsPath(cwd))).toBe(false)
    await expect(saveProjectWritingOverrides(cwd, { chapterWords: '3000-2000' })).rejects.toThrow('合法区间')
    await expect(saveProjectWritingOverrides(cwd, { screenplay: { seconds: 'bad' } })).rejects.toThrow('合法区间')
    expect(await readProjectWritingOverrides(cwd)).toEqual({})
  })

  it('损坏或含非法字段的项目文件按字段忽略并回退', async () => {
    await mkdir(join(cwd, '.inkmind'), { recursive: true })
    await writeFile(projectWritingParamsPath(cwd), '{broken', 'utf-8')
    expect(await readProjectWritingOverrides(cwd)).toEqual({})
    await writeFile(projectWritingParamsPath(cwd), JSON.stringify({
      chapterWords: '2100-2500',
      screenplay: { seconds: 'invalid', sceneSeconds: '1-25' },
    }), 'utf-8')
    const overrides = await readProjectWritingOverrides(cwd)
    expect(overrides).toEqual({ chapterWords: '2100-2500', screenplay: { sceneSeconds: '1-25' } })
    const raw = await readFile(projectWritingParamsPath(cwd), 'utf-8')
    expect(raw).toContain('sceneSeconds')
  })
})
