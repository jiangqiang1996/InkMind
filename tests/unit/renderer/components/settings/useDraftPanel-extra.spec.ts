/**
 * useDraftPanel 组件生命周期补充测试（既有 composables/useDraftPanel.spec.ts 以
 * effectScope 直调，onMounted/onUnmounted 不注册——本文件用真实组件挂载补齐生命周期钩子路径）
 * 覆盖契约：
 * - 挂载触发 store.loadGlobal（globalGet IPC 发起）
 * - dirty 后卸载：本实例脏标记贡献清除（settings store dirtyPanels 转净，导航守卫放行）
 * - usePanelDirtyFlag：布尔脏源 immediate 同步、卸载清除，且与文本草稿同面板聚合互不误清
 */
// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createApp, defineComponent, nextTick, ref, type Ref } from 'vue'
import { createPinia } from 'pinia'
import { useSettingsStore } from '@/renderer/stores/settings'
import { useDraftPanel, usePanelDirtyFlag } from '@/renderer/components/settings/useDraftPanel'

let globalGet: ReturnType<typeof vi.fn>

beforeEach(() => {
  globalGet = vi.fn().mockResolvedValue({
    instructions: '', mcp: '', instructionsPath: '/a/AGENTS.md', mcpPath: '/a/.inkmind/settings.yaml',
  })
  // jsdom 已提供 window：直接补挂 preload 注入的 inkmind API 桩
  ;(window as unknown as Record<string, unknown>).inkmind = { settings: { globalGet } }
})

afterEach(() => {
  vi.restoreAllMocks()
})

/** 挂载一个消费 useDraftPanel 的最小组件，返回 pinia/store/卸载句柄 */
function mountPanel() {
  const pinia = createPinia()
  let panel!: ReturnType<typeof useDraftPanel>
  const app = createApp(defineComponent({
    setup() {
      const store = useSettingsStore()
      panel = useDraftPanel('global', () => store.globalInstructions)
      return () => null
    },
  }))
  app.use(pinia)
  app.mount(document.createElement('div'))
  return { app, store: useSettingsStore(pinia), panel: () => panel }
}

describe('useDraftPanel（组件生命周期）', () => {
  it('挂载触发 store.loadGlobal（发起 globalGet IPC）', async () => {
    const { app } = mountPanel()
    try {
      await vi.waitFor(() => expect(globalGet).toHaveBeenCalledTimes(1))
    } finally {
      app.unmount()
    }
  })

  it('dirty 后卸载：面板脏标记清除（守卫放行）', async () => {
    const { app, store, panel } = mountPanel()
    try {
      // 用户编辑草稿 → dirty 经实例注册表同步到 settings store
      panel().draft.value = '未保存的输入'
      await nextTick()
      expect(store.dirtyPanels['global']).toBe(true)
    } finally {
      app.unmount()
    }
    // onUnmounted：本实例贡献从 dirtyRegistry 移除，面板转净
    expect(store.dirtyPanels['global']).toBe(false)
  })

  it('同面板多实例：一方卸载不误清另一方脏标记（注册表按实例聚合）', async () => {
    const pinia = createPinia()
    const panels: Array<ReturnType<typeof useDraftPanel>> = []
    const mk = () => createApp(defineComponent({
      setup() {
        const store = useSettingsStore()
        panels.push(useDraftPanel('global', () => store.globalInstructions))
        return () => null
      },
    }))
    const appA = mk()
    const appB = mk()
    appA.use(pinia)
    appB.use(pinia)
    appA.mount(document.createElement('div'))
    appB.mount(document.createElement('div'))
    const store = useSettingsStore(pinia)
    let unmounted = 0
    try {
      panels[0]!.draft.value = '实例 A 的输入'
      panels[1]!.draft.value = '实例 B 的输入'
      await nextTick()
      expect(store.dirtyPanels['global']).toBe(true)
      // A 卸载：B 仍脏，面板标记保持
      appA.unmount()
      unmounted = 1
      expect(store.dirtyPanels['global']).toBe(true)
      // B 也卸载：面板转净
      appB.unmount()
      unmounted = 2
      expect(store.dirtyPanels['global']).toBe(false)
    } finally {
      if (unmounted < 1) appA.unmount()
      if (unmounted < 2) appB.unmount()
    }
  })
})

describe('usePanelDirtyFlag（面板级布尔脏源）', () => {
  /** 挂载只注册布尔脏源的最小组件：flag 由外部 ref 驱动 */
  function mountFlag(flag: Ref<boolean>) {
    const pinia = createPinia()
    const app = createApp(defineComponent({
      setup() {
        usePanelDirtyFlag('global', () => flag.value)
        return () => null
      },
    }))
    app.use(pinia)
    app.mount(document.createElement('div'))
    return { app, store: useSettingsStore(pinia) }
  }

  it('flag 为真即置脏（immediate 首帧同步），转假转净', async () => {
    const flag = ref(true)
    const { app, store } = mountFlag(flag)
    try {
      expect(store.dirtyPanels['global']).toBe(true)

      flag.value = false
      await nextTick()
      expect(store.dirtyPanels['global']).toBe(false)

      flag.value = true
      await nextTick()
      expect(store.dirtyPanels['global']).toBe(true)
    } finally {
      app.unmount()
    }
  })

  it('卸载清除本实例脏标记（导航守卫放行）', () => {
    const { app, store } = mountFlag(ref(true))
    expect(store.dirtyPanels['global']).toBe(true)

    app.unmount()

    expect(store.dirtyPanels['global']).toBe(false)
  })

  it('同面板多路脏源聚合：单方转净、单方卸载均不误清另一方的脏标记', async () => {
    const flag = ref(true)
    const pinia = createPinia()
    let draft!: ReturnType<typeof useDraftPanel>
    const draftApp = createApp(defineComponent({
      setup() {
        const store = useSettingsStore()
        draft = useDraftPanel('global', () => store.globalInstructions)
        return () => null
      },
    }))
    const flagApp = createApp(defineComponent({
      setup() {
        usePanelDirtyFlag('global', () => flag.value)
        return () => null
      },
    }))
    draftApp.use(pinia)
    flagApp.use(pinia)
    draftApp.mount(document.createElement('div'))
    flagApp.mount(document.createElement('div'))
    const store = useSettingsStore(pinia)
    let draftUnmounted = false
    let flagUnmounted = false
    try {
      draft.draft.value = '未保存的草稿'
      await nextTick()
      expect(store.dirtyPanels['global']).toBe(true)

      // 开关转净：文本草稿仍脏 → 面板保持脏
      flag.value = false
      await nextTick()
      expect(draft.dirty.value).toBe(true)
      expect(store.dirtyPanels['global']).toBe(true)

      // 草稿卸载：开关转脏 → 面板仍脏（注册表按实例聚合，互不误清）
      flag.value = true
      await nextTick()
      draftApp.unmount()
      draftUnmounted = true
      expect(store.dirtyPanels['global']).toBe(true)

      // 开关也卸载：面板转净
      flagApp.unmount()
      flagUnmounted = true
      expect(store.dirtyPanels['global']).toBe(false)
    } finally {
      if (!draftUnmounted) draftApp.unmount()
      if (!flagUnmounted) flagApp.unmount()
    }
  })
})
