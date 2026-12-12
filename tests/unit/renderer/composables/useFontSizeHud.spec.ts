/**
 * useFontSizeHud 单元测试
 * 覆盖契约：flashFontSizeHud 即时读取 store 内存字号浮出 HUD（只含数字，无区域标签）、
 * 停留时长真源 C().editor.fontSizeHudDurationMs 到期自动消失、连续缩放重置停留计时、
 * clearFontSizeHudTimer 主动取消且不污染后续 flash。
 * HUD 的唯一可观察契约是「停留时长」：沿用同目录 usePomodoro.spec 的假定时器口径做确定性推进。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { C } from '@shared/app-config'
import { useFontSizeHud } from '@/renderer/composables/useFontSizeHud'
import { useFontSizeStore } from '@/renderer/stores/fontSize'

const HUD_DURATION = C().editor.fontSizeHudDurationMs

describe('useFontSizeHud', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('初始 HUD 为空（未缩放不占位）', () => {
    const { fontSizeHud } = useFontSizeHud()

    expect(fontSizeHud.value).toBeNull()
  })

  it('flashFontSizeHud：展示区域与 store 当前字号（不缓存旧值）', () => {
    const fontSizeStore = useFontSizeStore()
    const { fontSizeHud, flashFontSizeHud } = useFontSizeHud()
    const before = fontSizeStore.fontSizes.editor

    flashFontSizeHud('editor')
    expect(fontSizeHud.value).toEqual({ area: 'editor', size: before })

    // 缩放后再触发：读取的是 store 内存最新值，而非上一次快照
    fontSizeStore.fontSizes.editor = before + 2
    flashFontSizeHud('editor')
    expect(fontSizeHud.value).toEqual({ area: 'editor', size: before + 2 })
  })

  it('停留时长到期自动消失（到期前一刻仍在）', () => {
    const { fontSizeHud, flashFontSizeHud } = useFontSizeHud()

    flashFontSizeHud('sidebar')
    vi.advanceTimersByTime(HUD_DURATION - 1)
    expect(fontSizeHud.value).toEqual({ area: 'sidebar', size: expect.any(Number) })

    vi.advanceTimersByTime(1)
    expect(fontSizeHud.value).toBeNull()
  })

  it('连续缩放：内容切到最新区域且停留计时从最后一次重新起算', () => {
    const { fontSizeHud, flashFontSizeHud } = useFontSizeHud()

    flashFontSizeHud('editor')
    vi.advanceTimersByTime(HUD_DURATION - 1)
    flashFontSizeHud('timeline')
    expect(fontSizeHud.value?.area).toBe('timeline')

    // 首次计时已被清理：越过首次到期点仍可见
    vi.advanceTimersByTime(1)
    expect(fontSizeHud.value?.area).toBe('timeline')

    vi.advanceTimersByTime(HUD_DURATION - 1)
    expect(fontSizeHud.value).toBeNull()
  })

  it('clearFontSizeHudTimer：取消停留计时（HUD 保持）且后续 flash 照常自动消失', () => {
    const { fontSizeHud, flashFontSizeHud, clearFontSizeHudTimer } = useFontSizeHud()

    // 无在途计时（尚未 flash）时调用为无操作
    clearFontSizeHudTimer()
    expect(fontSizeHud.value).toBeNull()

    flashFontSizeHud('editor')
    clearFontSizeHudTimer()
    vi.advanceTimersByTime(HUD_DURATION * 2)
    expect(fontSizeHud.value?.area).toBe('editor')

    // 计时槽位未被残留句柄污染：再次 flash 仍能到期清空
    flashFontSizeHud('editor')
    vi.advanceTimersByTime(HUD_DURATION)
    expect(fontSizeHud.value).toBeNull()
  })
})
