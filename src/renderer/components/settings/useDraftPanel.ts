// 全局设置面板共享的文本草稿机制（P2-8 消重）：
// 草稿与 store 分离（加载完成同步、保存成功才回写）、dirty 标记同步到 SettingsLayout
// 的导航切换/窗口关闭守卫、挂载触发 loadGlobal、卸载清除脏标记。
// 各面板经 SettingsLayout v-else-if 独占挂载（不存在跨面板同屏实例），但同一面板可注册
// 多路脏源（如 MCP 面板：文本草稿 useDraftPanel + 联网搜索开关 usePanelDirtyFlag 同键聚合）：
// dirty 以实例级注册表按面板聚合，单方保存转 clean 不会误清同面板其他脏源的守卫标记。
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useSettingsStore, type SettingsPanel } from '../../stores/settings'

/** 面板 → 当前处于 dirty 的草稿实例 id 集合（模块级，跨组件实例聚合） */
const dirtyRegistry = new Map<string, Set<number>>()
let nextDraftId = 0

function syncPanelDirty(store: ReturnType<typeof useSettingsStore>, panel: SettingsPanel, id: number, dirty: boolean): void {
  let bucket = dirtyRegistry.get(panel)
  if (!bucket) {
    bucket = new Set()
    dirtyRegistry.set(panel, bucket)
  }
  if (dirty) bucket.add(id)
  else bucket.delete(id)
  store.setPanelDirty(panel, bucket.size > 0)
}

/**
 * 全局设置面板的单字段文本草稿。
 * @param panel 面板标识（dirtyPanels 键，导航守卫与 beforeunload 守卫据此拦截）
 * @param field store 字段读取器（如 () => store.globalMcp）
 */
export function useDraftPanel(panel: SettingsPanel, field: () => string) {
  const store = useSettingsStore()
  const draftId = nextDraftId++

  // 草稿与 store 分离：加载完成后同步，保存成功才回写。
  // 在途输入保护：field 变更（保存回写/loadGlobal 刷新，MCP 保存重连窗口可达秒级）时，
  // 若 draft 已在旧 store 值基础上被用户继续编辑（draft ≠ oldValue），跳过覆写——
  // 被丢弃的是 store 刷新，在途输入得以保留；draft 与旧值一致（未编辑）才跟随 store 同步。
  // 保存回写例外放行：store.saveGlobal 成功后回写的是 trim 值，新值为 draft 的 trim 形态时
  // 仍需同步回 draft，否则草稿含首尾空白时 dirty 比对在保存后永真（导航/关闭守卫误报未保存）；
  // 真正的在途续编（draft.trim() ≠ value.trim()）仍被保护不覆写
  const draft = ref('')
  watch(field, (value, oldValue) => {
    if (oldValue !== undefined && draft.value !== oldValue && draft.value.trim() !== value.trim()) return
    draft.value = value
  }, { immediate: true })

  // dirty 供导航切换守卫拦截；卸载时清除本实例贡献
  const dirty = computed(() => draft.value !== field())
  watch(dirty, value => { syncPanelDirty(store, panel, draftId, value) }, { immediate: true })
  onUnmounted(() => { syncPanelDirty(store, panel, draftId, false) })

  onMounted(() => { void store.loadGlobal() })

  return { draft, dirty }
}

/**
 * 面板级布尔脏标记（非文本草稿域，如联网搜索的开关/下拉/Key 组）：
 * 与 useDraftPanel 共享实例注册表，按面板聚合——同面板多路脏源互不误清。
 */
export function usePanelDirtyFlag(panel: SettingsPanel, flag: () => boolean): void {
  const store = useSettingsStore()
  const flagId = nextDraftId++
  watch(flag, value => { syncPanelDirty(store, panel, flagId, value) }, { immediate: true })
  onUnmounted(() => { syncPanelDirty(store, panel, flagId, false) })
}
