// writing_params 工具：零变量后模型读取章节/短剧区间的唯一入口。
import { describe, expect, it, vi } from 'vitest'
import { C } from '../../../src/shared/app-config'

const mockReadWritingParams = vi.hoisted(() => vi.fn())
vi.mock('../../../src/main/settings/runtime-settings.js', () => ({
  readWritingParams: mockReadWritingParams,
}))

const { createWritingParamsTool } = await import('../../../src/main/tools/writing-params.js')

describe('writing_params 工具', () => {
  it('返回章节与短剧四个区间的规范 JSON', async () => {
    mockReadWritingParams.mockResolvedValueOnce({
      chapterWords: '2100-2500',
      screenplay: { seconds: '60-120', words: '300-600', scenes: '3-6' },
    })
    const tool = createWritingParamsTool()
    const output = await tool.execute({}, {} as never)
    expect(tool.output.render({}, String(output))).toEqual([{ type: 'text', text: String(output) }])
    expect(JSON.parse(String(output))).toEqual({
      chapterWords: '2100-2500',
      screenplay: { seconds: '60-120', words: '300-600', scenes: '3-6' },
    })
  })

  it('读盘失败时向上抛（工具错误由官方执行管道转成模型可读文本）', async () => {
    mockReadWritingParams.mockRejectedValueOnce(new Error('settings.yaml 读取失败'))
    await expect(createWritingParamsTool().execute({}, {} as never)).rejects.toThrow('settings.yaml 读取失败')
  })

  it('工具变量声明的出厂默认值与写作参数段逐项一致（两处真源不得漂移）', () => {
    const tool = C().builtinTools.tools.find(item => item.id === 'writing_params')
    const declared = Object.fromEntries((tool?.variables ?? []).map(variable => [variable.key, variable.default]))
    const writing = C().writing
    expect(declared).toEqual({
      chapterWords: writing.defaultChapterWords,
      episodeSeconds: writing.screenplay.defaultEpisodeSeconds,
      episodeWords: writing.screenplay.defaultEpisodeWords,
      sceneCount: writing.screenplay.defaultSceneCount,
    })
  })
})
