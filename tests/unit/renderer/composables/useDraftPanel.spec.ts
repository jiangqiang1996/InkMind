/**
 * useDraftPanel 单元测试（保存期间在途输入保护回归）
 *
 * 覆盖契约：
 * - 加载同步：draft 未被编辑时跟随 store 字段的外部变更（loadGlobal/重试）
 * - 在途输入保护：保存回写（store 字段变为提交值）时若用户已继续编辑 draft，
 *   watch(field) 不得用提交值覆写 draft（MCP 保存重连窗口可达秒级，覆写即静默丢弃在途输入）
 * - dirty：draft 与 store 字段不一致时置脏（导航守卫拦截），一致时转净
 *
 * 说明：组合式函数在 effectScope 中直调（无组件实例）：onMounted/onUnmounted 不注册、
 * loadGlobal 不触发——测试聚焦 watch(field) 的同步/保护语义；Vue 对无实例生命周期钩子的
 * warn 属预期噪音，统一静默
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { effectScope, nextTick, type EffectScope } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { useSettingsStore } from '@/renderer/stores/settings'
import { useDraftPanel } from '@/renderer/components/settings/useDraftPanel'

let store: ReturnType<typeof useSettingsStore>

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  setActivePinia(createPinia())
  store = useSettingsStore()
})

afterEach(() => {
  vi.restoreAllMocks()
})

/** 在独立 effectScope 中挂载草稿实例（store 字段以 globalInstructions 为例） */
function setup(): { draft: { value: string }; dirty: { readonly value: boolean }; scope: EffectScope } {
  const scope = effectScope()
  const panel = scope.run(() => useDraftPanel('global', () => store.globalInstructions))!
  return { ...panel, scope }
}

describe('useDraftPanel', () => {
  it('draft 未被编辑时跟随 store 字段外部变更（加载同步）', async () => {
    store.globalInstructions = ''
    const { draft, scope } = setup()
    try {
      expect(draft.value).toBe('')
      // loadGlobal 完成 / 重试：字段从空值变为加载内容，draft 同步
      store.globalInstructions = '# 工作空间基线指令'
      await nextTick()
      expect(draft.value).toBe('# 工作空间基线指令')
    } finally {
      scope.stop()
    }
  })

  it('保存回写期间用户继续编辑：draft 不被提交值覆写（在途输入保护）', async () => {
    store.globalInstructions = 'A'
    const { draft, dirty, scope } = setup()
    try {
      // 用户编辑后点击保存：提交值为 'AB'，保存（MCP 重连等）在途
      draft.value = 'AB'
      await nextTick()
      expect(dirty.value).toBe(true)
      // 在途期间用户继续输入；随后保存成功，store 回写为提交值 'AB'
      draft.value = 'ABC'
      store.globalInstructions = 'AB'
      await nextTick()
      // 修复前：watch(field) 无条件覆写 draft='AB'，静默丢弃在途输入 'C'
      expect(draft.value).toBe('ABC')
      // 'ABC' ≠ store 'AB'：仍为脏，导航守卫继续拦截，用户可再次保存
      expect(dirty.value).toBe(true)
    } finally {
      scope.stop()
    }
  })

  it('保存回写且无在途输入：draft 保持提交值并转净', async () => {
    store.globalInstructions = 'A'
    const { draft, dirty, scope } = setup()
    try {
      draft.value = 'AB'
      await nextTick()
      expect(dirty.value).toBe(true)
      // 保存成功回写提交值，用户未在途输入：draft 与字段一致，dirty 转净
      store.globalInstructions = 'AB'
      await nextTick()
      expect(draft.value).toBe('AB')
      expect(dirty.value).toBe(false)
    } finally {
      scope.stop()
    }
  })
})
