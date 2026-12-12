/**
 * useOrderedDraftList 单元测试（jsdom 真实组件挂载，覆盖 onMounted/onUnmounted 生命周期）
 * 覆盖契约：
 * - 挂载按需加载：loadedOnce=false 先 load 再重建草稿；loadedOnce=true 跳过 load
 * - 草稿深改即置脏（flush:'sync' 同步）并同步 settings store 脏面板标记；resetDraft 重建转净（suppressWatch 不误置脏）
 * - source 引用变更统一重建草稿；retryLoad 清 error 重新加载并重建
 * - moveUp/moveDown 边界守卫（越界/端点不动，正常交换）；removeAt 过滤
 * - takeSaveError 取出并清空 store.error（null 回退 fallback）；newItemId 格式与唯一性
 * - 卸载清除面板脏标记
 */
// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest'
import { createApp, defineComponent, nextTick, ref, type Ref } from 'vue'
import { createPinia } from 'pinia'
import { useSettingsStore } from '@/renderer/stores/settings'
import { useOrderedDraftList, type DraftListStore } from '@/renderer/components/settings/useOrderedDraftList'

interface Item { id: string; text: string }
interface Draft { items: Item[] }

const PANEL = 'selection-actions'

function item(id: string): Item {
  return { id, text: `文本-${id}` }
}

/** 挂载消费 useOrderedDraftList 的最小组件（草稿为 { items: Item[] }，列表适配器指向 items） */
function setupHarness(opts: { loadedOnce?: boolean; error?: string | null; initial?: Item[]; rebuild?: () => Draft } = {}) {
  const pinia = createPinia()
  const settings = useSettingsStore(pinia)
  const load = vi.fn(async () => {})
  const store: DraftListStore = { loadedOnce: opts.loadedOnce ?? false, error: opts.error ?? null, load }
  const sourceRef = ref({ items: opts.initial ?? [item('a'), item('b'), item('c')] })
  const draft: Ref<Draft> = ref({ items: [] })
  let api!: ReturnType<typeof useOrderedDraftList<Draft, Item>>
  const app = createApp(defineComponent({
    setup() {
      api = useOrderedDraftList<Draft, Item>({
        panel: PANEL,
        store,
        draft,
        source: () => sourceRef.value,
        rebuild: opts.rebuild ?? (() => ({ items: sourceRef.value.items.map(i => ({ ...i })) })),
        getList: () => draft.value.items,
        setList: list => { draft.value.items = list },
      })
      return () => null
    },
  }))
  app.use(pinia)
  app.mount(document.createElement('div'))
  return {
    app, settings, store, load, draft,
    api: () => api,
    ids: () => draft.value.items.map(i => i.id),
    source: () => sourceRef.value,
    setSource: (items: Item[]) => { sourceRef.value = { items } },
  }
}

describe('useOrderedDraftList', () => {
  it('挂载时 loadedOnce=false：先 load 再按 rebuild 深拷贝重建草稿', async () => {
    const h = setupHarness({ loadedOnce: false })
    try {
      await vi.waitFor(() => expect(h.ids()).toEqual(['a', 'b', 'c']))
      expect(h.load).toHaveBeenCalledTimes(1)
      // 深拷贝：草稿条目与数据源条目不共享引用（编辑草稿不直接污染 store 数据）
      expect(h.draft.value.items[0]).not.toBe(h.source().items[0])
    } finally {
      h.app.unmount()
    }
  })

  it('挂载时 loadedOnce=true：跳过 load，直接重建草稿', async () => {
    const h = setupHarness({ loadedOnce: true })
    try {
      // onMounted 同步分支（无 await），挂载完成即已重建
      expect(h.load).not.toHaveBeenCalled()
      expect(h.ids()).toEqual(['a', 'b', 'c'])
      await nextTick()
      expect(h.load).not.toHaveBeenCalled()
    } finally {
      h.app.unmount()
    }
  })

  it('草稿深改：post-flush 置脏并写入 settings store 脏面板标记', async () => {
    const h = setupHarness({ loadedOnce: true })
    try {
      await vi.waitFor(() => expect(h.ids()).toEqual(['a', 'b', 'c']))
      h.draft.value.items[0]!.text = '被编辑'
      // deep 监听走 post：遍历移出输入事件同步段，状态在同一轮渲染内收敛
      await nextTick()
      expect(h.api().dirty.value).toBe(true)
      expect(h.settings.dirtyPanels[PANEL]).toBe(true)
    } finally {
      h.app.unmount()
    }
  })

  it('resetDraft：草稿重建为 rebuild() 结果且转净（suppressWatch 不误置脏）', async () => {
    const h = setupHarness({ loadedOnce: true })
    try {
      await vi.waitFor(() => expect(h.ids()).toEqual(['a', 'b', 'c']))
      h.draft.value.items[0]!.text = '被编辑'
      await nextTick()
      expect(h.api().dirty.value).toBe(true)
      expect(h.settings.dirtyPanels[PANEL]).toBe(true)
      h.api().resetDraft()
      expect(h.draft.value.items.map(i => i.text)).toEqual(['文本-a', '文本-b', '文本-c'])
      expect(h.api().dirty.value).toBe(false)
      await nextTick()
      expect(h.settings.dirtyPanels[PANEL]).toBe(false)
    } finally {
      h.app.unmount()
    }
  })

  it('source 引用变更：nextTick 后草稿按新数据源重建并转净', async () => {
    const h = setupHarness({ loadedOnce: true })
    try {
      await vi.waitFor(() => expect(h.ids()).toEqual(['a', 'b', 'c']))
      h.draft.value.items[0]!.text = '被编辑'
      await nextTick()
      expect(h.api().dirty.value).toBe(true)
      // 模拟 load/save 后 store 数据源换新引用
      h.setSource([item('x')])
      await nextTick()
      expect(h.ids()).toEqual(['x'])
      expect(h.api().dirty.value).toBe(false)
      await nextTick()
      expect(h.settings.dirtyPanels[PANEL]).toBe(false)
    } finally {
      h.app.unmount()
    }
  })

  it('retryLoad：清 error、再次 load、重建草稿', async () => {
    const h = setupHarness({ loadedOnce: false, error: '加载失败' })
    try {
      await vi.waitFor(() => expect(h.load).toHaveBeenCalledTimes(1))
      h.store.error = '保存失败'
      await h.api().retryLoad()
      expect(h.store.error).toBe(null)
      expect(h.load).toHaveBeenCalledTimes(2)
      expect(h.ids()).toEqual(['a', 'b', 'c'])
      await nextTick()
      expect(h.api().dirty.value).toBe(false)
    } finally {
      h.app.unmount()
    }
  })

  it('moveUp：index 0/负数/越界不动，正常位交换且不写入 undefined', async () => {
    const h = setupHarness({ loadedOnce: true })
    try {
      await vi.waitFor(() => expect(h.ids()).toEqual(['a', 'b', 'c']))
      h.api().moveUp(0)
      expect(h.ids()).toEqual(['a', 'b', 'c'])
      h.api().moveUp(-1)
      expect(h.ids()).toEqual(['a', 'b', 'c'])
      h.api().moveUp(3)
      expect(h.ids()).toEqual(['a', 'b', 'c'])
      h.api().moveUp(1)
      expect(h.ids()).toEqual(['b', 'a', 'c'])
    } finally {
      h.app.unmount()
    }
  })

  it('moveDown：末位/负数/越界不动，正常位交换', async () => {
    const h = setupHarness({ loadedOnce: true })
    try {
      await vi.waitFor(() => expect(h.ids()).toEqual(['a', 'b', 'c']))
      h.api().moveDown(2)
      expect(h.ids()).toEqual(['a', 'b', 'c'])
      h.api().moveDown(-1)
      expect(h.ids()).toEqual(['a', 'b', 'c'])
      h.api().moveDown(3)
      expect(h.ids()).toEqual(['a', 'b', 'c'])
      h.api().moveDown(0)
      expect(h.ids()).toEqual(['b', 'a', 'c'])
    } finally {
      h.app.unmount()
    }
  })

  it('removeAt：按索引过滤移除', async () => {
    const h = setupHarness({ loadedOnce: true })
    try {
      await vi.waitFor(() => expect(h.ids()).toEqual(['a', 'b', 'c']))
      h.api().removeAt(1)
      expect(h.ids()).toEqual(['a', 'c'])
    } finally {
      h.app.unmount()
    }
  })

  it('takeSaveError：store.error 非空取出并清空；null 时回退 fallback 并保持空', async () => {
    const h = setupHarness({ loadedOnce: true })
    try {
      h.store.error = '保存失败'
      expect(h.api().takeSaveError('兜底提示')).toBe('保存失败')
      expect(h.store.error).toBe(null)
      expect(h.api().takeSaveError('兜底提示')).toBe('兜底提示')
      expect(h.store.error).toBe(null)
    } finally {
      h.app.unmount()
    }
  })

  it('newItemId：custom-时间戳-随机段格式且两次生成不同', async () => {
    const h = setupHarness({ loadedOnce: true })
    try {
      const id1 = h.api().newItemId()
      const id2 = h.api().newItemId()
      expect(id1).toMatch(/^custom-\d+-[a-z0-9]{1,6}$/)
      expect(id2).toMatch(/^custom-\d+-[a-z0-9]{1,6}$/)
      expect(id1).not.toBe(id2)
    } finally {
      h.app.unmount()
    }
  })

  it('卸载：面板脏标记清除（导航守卫放行）', async () => {
    const h = setupHarness({ loadedOnce: true })
    await vi.waitFor(() => expect(h.ids()).toEqual(['a', 'b', 'c']))
    h.draft.value.items[0]!.text = '被编辑'
    await nextTick()
    expect(h.settings.dirtyPanels[PANEL]).toBe(true)
    h.app.unmount()
    expect(h.settings.dirtyPanels[PANEL]).toBe(false)
  })

  it('rebuild 写回同引用（契约违反）不再吞首次深改：抑制只靠 suppressWatch 单保险', async () => {
    // 同引用写回时 Vue 的 ref setter 因 Object.is 相等不触发 watcher；
    // 随后首次深改必须照常置脏（旧的引用比对令牌会吞掉这次改动，导航守卫形同虚设）
    const sharedRebuild: { current: Draft | null } = { current: null }
    const h = setupHarness({
      loadedOnce: true,
      rebuild: () => sharedRebuild.current ?? { items: [item('a'), item('b')] },
    })
    try {
      await vi.waitFor(() => expect(h.ids()).toEqual(['a', 'b']))

      sharedRebuild.current = h.draft.value
      h.api().resetDraft()
      expect(h.api().dirty.value).toBe(false)

      h.draft.value.items[0]!.text = '第一次改动'
      await nextTick()
      expect(h.api().dirty.value).toBe(true)
      expect(h.settings.dirtyPanels[PANEL]).toBe(true)
    } finally {
      h.app.unmount()
    }
  })

  it('循环引用草稿：快照失败按有改动置脏，不抛错', async () => {
    const h = setupHarness({ loadedOnce: true })
    try {
      await vi.waitFor(() => expect(h.ids()).toEqual(['a', 'b', 'c']))
      ;(h.draft.value as unknown as { self?: unknown }).self = h.draft.value
      await nextTick()
      expect(h.api().dirty.value).toBe(true)
      expect(h.settings.dirtyPanels[PANEL]).toBe(true)
    } finally {
      h.app.unmount()
    }
  })
})
