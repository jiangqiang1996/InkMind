// 剧本项目设定读取（main/agent/screenplay-settings.ts）：
// 读取/解析失败一律降级 null（由调用方回退全局写作参数），不得把 IO 异常掀翻给工具调用。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'

const { mockReadTextIfExists } = vi.hoisted(() => ({
  mockReadTextIfExists: vi.fn(),
}))

vi.mock('../../../src/main/fs/read-text.js', () => ({
  readTextIfExists: mockReadTextIfExists,
}))

import { loadScreenplayProjectSettings } from '../../../src/main/agent/screenplay-settings.js'
import { screenplaySettingsPath } from '../../../src/shared/screenplay-settings.js'

beforeEach(() => {
  mockReadTextIfExists.mockReset()
})

describe('loadScreenplayProjectSettings', () => {
  it('读取项目 设计/剧本设定/00-剧本设定.md 并解析为设定对象', async () => {
    mockReadTextIfExists.mockResolvedValue('- 形态：短剧\n- 总集数：12\n- 单集时长：2-3 分钟\n')
    const cwd = '/workspace/novel-a'
    const settings = await loadScreenplayProjectSettings(cwd)
    expect(mockReadTextIfExists).toHaveBeenCalledWith(join(cwd, ...screenplaySettingsPath().split('/')))
    expect(settings).not.toBeNull()
    expect(settings!.form).toBe('短剧')
    expect(settings!.episodeCount).toBe('12')
    expect(settings!.episodeSeconds).toEqual({ min: 120, max: 180 })
  })

  it('文件不存在（readTextIfExists 返回 null）返回 null', async () => {
    mockReadTextIfExists.mockResolvedValue(null)
    await expect(loadScreenplayProjectSettings('/workspace/novel-b')).resolves.toBeNull()
  })

  it('读取抛错（权限/句柄故障等）被 catch 吞掉并返回 null，不阻断工具调用', async () => {
    mockReadTextIfExists.mockRejectedValue(Object.assign(new Error('EACCES: 读取被拒绝'), { code: 'EACCES' }))
    await expect(loadScreenplayProjectSettings('/workspace/novel-c')).resolves.toBeNull()
  })
})
