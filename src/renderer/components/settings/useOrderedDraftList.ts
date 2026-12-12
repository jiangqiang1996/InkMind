// SelectionActionsPanel 与 AgentSuggestionsPanel 共享的「可排序草稿列表」机制（P2-7 消重）：
// 草稿 dirty 标记（同步 SettingsLayout 导航/关窗守卫）、resetDraft 重建、上移/下移/删除、
// 挂载按需加载、加载失败重试、保存失败提示消费、自定义条目 ID 生成。
// 两面板数据形态不同（平铺数组 vs 按代理分表），以 getList/setList 适配器提供当前编辑列表。
import { onMounted, onUnmounted, ref, watch, type Ref } from 'vue'
import { C } from '@shared/app-config'
import { useSettingsStore, type SettingsPanel } from '../../stores/settings'

/** 本 composable 消费的配置 store 最小结构（stores/selectionActions 与 stores/agentSuggestions 同形）：
 *  仅声明实际消费的成员——loading/saving 属各面板模板自取，本机制不读，已从契约剔除 */
export interface DraftListStore {
  loadedOnce: boolean
  error: string | null
  load(): Promise<void>
}

export function useOrderedDraftList<T, I>(options: {
  /** 面板标识（dirtyPanels 键） */
  panel: SettingsPanel
  /** 配置 store（错误/加载态/重试共用） */
  store: DraftListStore
  /** 草稿 ref：deep 监听置脏标记 */
  draft: Ref<T>
  /** store 数据源 getter：变更（load/save 后）统一重建草稿 */
  source: () => unknown
  /** 从 store 数据深拷贝重建草稿（必须返回新引用：赋入同引用时 Vue 的 ref setter 因 Object.is
   *  相等不触发 watcher，草稿内容不会随数据源刷新） */
  rebuild: () => T
  /** 当前编辑列表（整个草稿或某个键下的子列表） */
  getList: () => I[]
  /** 把排序/增删后的列表写回草稿 */
  setList: (list: I[]) => void
}) {
  const settingsStore = useSettingsStore()
  const dirty = ref(false)
  // 未保存标记同步到 settings store：SettingsLayout 导航切换守卫据此拦截确认
  watch(dirty, value => { settingsStore.setPanelDirty(options.panel, value) })
  onUnmounted(() => { settingsStore.setPanelDirty(options.panel, false) })

  // 脏判定基准：resetDraft 时记录草稿快照，之后任何深改与基准不同即置脏。
  // 相比「抑制标志 + 同步 watcher」：不依赖 watcher 执行时机（reset 可能发生在 flush 中），
  // 也不怕 rebuild 违约返回同引用（同引用原地改内容同样能判出来）。
  let cleanSnapshot = ''
  function draftSnapshot(value: T): string {
    try {
      return JSON.stringify(value)
    } catch {
      // 循环引用等异常形态：退化为「有改动即脏」，不阻断用户继续编辑
      return ''
    }
  }

  function resetDraft() {
    options.draft.value = options.rebuild()
    cleanSnapshot = draftSnapshot(options.draft.value)
    dirty.value = false
  }

  // 草稿任一改动即视为未保存。deep 监听用于覆盖所有字段（输入框 v-model、开关、列表增删），
  // flush:'post' 把遍历移出输入事件同步段（flush:'sync' 会在长提示词逐字符输入时同步深遍历整个草稿）；
  // dirty 只驱动导航/关窗守卫，落后一个微任务不影响正确性。
  watch(options.draft, value => {
    dirty.value = draftSnapshot(value) !== cleanSnapshot
  }, { deep: true, flush: 'post' })

  // store 数据变更（load/save 后）统一重建草稿；默认 flush:'pre'（异步），
  // resetDraft 的同步 suppressWatch 对其本无抑制作用，无需守卫
  watch(options.source, () => { resetDraft() }, { deep: false })

  onMounted(async () => {
    if (!options.store.loadedOnce) await options.store.load()
    resetDraft()
  })

  /** 加载失败后的重试入口：清 error 再重新 load（对齐 SettingsLayout providers 面板的重试模式）；
   *  成功后 source watcher 会重建草稿，失败则面板错误分支继续展示 */
  async function retryLoad() {
    options.store.error = null
    await options.store.load()
    resetDraft()
  }

  function moveUp(index: number) {
    const list = [...options.getList()]
    // 边界守卫：模板 :disabled 只拦按钮点击路径，编程调用或列表并发收缩后的过期 index
    // 仍可能越界——越界交换会把 undefined 写进列表（保存时序列化成 null 脏条目）
    if (index <= 0 || index >= list.length) return
    ;[list[index - 1], list[index]] = [list[index], list[index - 1]]
    options.setList(list)
  }

  function moveDown(index: number) {
    const list = [...options.getList()]
    // 边界守卫：同 moveUp
    if (index < 0 || index >= list.length - 1) return
    ;[list[index + 1], list[index]] = [list[index], list[index + 1]]
    options.setList(list)
  }

  function removeAt(index: number) {
    options.setList(options.getList().filter((_, i) => i !== index))
  }

  /** 保存类失败已用 message 提示：取出 store.error 并清除，以免模板错误分支顶掉可编辑列表 */
  function takeSaveError(fallback: string): string {
    const text = options.store.error ?? fallback
    options.store.error = null
    return text
  }

  /** 自定义条目稳定 ID（两面板同口径：仅用于删除定位与保存去重）。
   *  前缀真源 defaults/constants.json settings.customIdPrefix（已核实 main 侧无解析依赖——保存链路按整条
   *  记录落盘，不按前缀分流；仅测试断言格式） */
  function newItemId(): string {
    return `${C().settings.customIdPrefix}${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  }

  return { dirty, resetDraft, retryLoad, moveUp, moveDown, removeAt, takeSaveError, newItemId }
}
