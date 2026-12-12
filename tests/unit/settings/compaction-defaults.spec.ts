// 上下文压缩相关常量契约（真源 defaults/constants.json）：
// 设置页面板、消息流检查点卡片与失败文案都按这些键取文案/开关，缺键会在渲染期才炸；
// 这里把「新段齐备 + 旧键已删」钉成一条快速单测。
import { describe, expect, it } from 'vitest'
import { C } from '../../../src/shared/app-config.js'

describe('上下文压缩常量段', () => {
  it('摘要目标设置段与设置页文案齐备', () => {
    expect(C().compaction.settingsNamespace).toBe('inkmind-compaction')
    const ui = C().compaction.ui
    const keys = [
      'subtitle',
      'followLabel',
      'followHint',
      'customLabel',
      'modelPlaceholder',
      'needModel',
      'save',
      'saved',
      'loadFailed',
      'saveFailed',
      'reloadFailed',
    ] as const
    for (const key of keys) {
      expect(ui[key], key).toBeTypeOf('string')
      expect(ui[key].trim(), key).not.toBe('')
    }
  })

  it('设置页导航项 / 区块标题 / 副标题三处同源', () => {
    const settingsUi = C().settings.ui
    expect(settingsUi.nav.items.compaction).toBe('上下文压缩')
    expect(settingsUi.sections.compaction).toBe('上下文压缩')
    expect(settingsUi.subtitles.compaction).toBeTruthy()
  })

  it('检查点卡片文案保留占位符，窗口溢出提示可执行', () => {
    const card = C().ui.compactionCard
    expect(card.title).toBeTruthy()
    expect(card.detail).toContain('{count}')
    expect(card.detail).toContain('{tokens}')
    expect(card.modelLabel).toContain('{model}')
    expect(card.hint).toBeTruthy()
    expect(C().uiMessages.contextWindowExceeded).toContain('/compact')
  })

  it('工具结果溢出预算使用官方字段 maxInlineTokens（旧 maxInlineBytes 已删除）', () => {
    expect(C().dsh.spill.maxInlineTokens).toBeGreaterThan(0)
    expect(C().dsh.spill).not.toHaveProperty('maxInlineBytes')
  })

  it('上下文压缩 IPC 频道与事件频道命名就位', () => {
    expect(C().ipcChannels.SETTINGS_COMPACTION_GET).toBe('settings:compaction:get')
    expect(C().ipcChannels.SETTINGS_COMPACTION_SAVE).toBe('settings:compaction:save')
    expect(C().ipcChannels.AGENT_COMPACTION).toBe('agent:compaction')
  })
})
