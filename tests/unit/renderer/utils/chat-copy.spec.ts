/**
 * 消息复制单一口径（悬停操作条与右键菜单共用）：
 * 成功 = 剪贴板写入 + 成功离散提示；失败（剪贴板不可用/拒绝）= 失败离散提示，不抛出。
 * 文案真源 defaults/constants.json ui.chatMessageActions 段。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { copyMessageText } from '../../../../src/renderer/utils/chat-copy'
import { discreteMessage } from '../../../../src/renderer/composables/discrete'
import { C } from '../../../../src/shared/app-config'

vi.mock('../../../../src/renderer/composables/discrete', () => ({
  discreteMessage: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn() },
}))

describe('chat-copy 消息复制', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('成功：写入剪贴板并给成功离散提示', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })

    await copyMessageText('消息正文')

    expect(writeText).toHaveBeenCalledWith('消息正文')
    expect(discreteMessage.success).toHaveBeenCalledWith(C().ui.chatMessageActions.copyDone)
    expect(discreteMessage.warning).not.toHaveBeenCalled()
  })

  it('失败：剪贴板拒绝时给失败离散提示且不抛出', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'))
    vi.stubGlobal('navigator', { clipboard: { writeText } })

    await expect(copyMessageText('消息正文')).resolves.toBeUndefined()

    expect(discreteMessage.warning).toHaveBeenCalledWith(C().ui.chatMessageActions.copyFailed)
    expect(discreteMessage.success).not.toHaveBeenCalled()
  })
})
