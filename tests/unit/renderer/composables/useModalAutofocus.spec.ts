// useModalAutofocus 单测（纯逻辑，node 环境）：after-enter 处理器在 nextTick 后聚焦目标，
// 目标未渲染（null/undefined，条件分支/降级视图）时静默跳过
import { describe, expect, it, vi } from 'vitest'
import { nextTick, ref } from 'vue'
import { useModalAutofocus } from '../../../../src/renderer/composables/useModalAutofocus.js'

describe('useModalAutofocus', () => {
  it('目标在场：nextTick 后调用 focus()', async () => {
    const target = ref<{ focus: () => void } | null>(null)
    const focus = vi.fn()
    const onFocusEnter = useModalAutofocus(target)
    onFocusEnter()
    // 挂载完成（after-enter 后 ref 已绑定）再触发聚焦
    target.value = { focus }
    await nextTick()
    await Promise.resolve()
    expect(focus).toHaveBeenCalledTimes(1)
  })

  it('目标未渲染：静默跳过不抛错', async () => {
    const onFocusEnter = useModalAutofocus(ref<{ focus: () => void } | null>(null))
    expect(() => onFocusEnter()).not.toThrow()
    await nextTick()
  })

  it('处理器可重复调用（弹窗反复打开）：每次 after-enter 各聚焦一次', async () => {
    const target = ref<{ focus: () => void } | null>({ focus: vi.fn() })
    const onFocusEnter = useModalAutofocus(target)
    onFocusEnter()
    await nextTick()
    onFocusEnter()
    await nextTick()
    expect(target.value?.focus).toHaveBeenCalledTimes(2)
  })
})
