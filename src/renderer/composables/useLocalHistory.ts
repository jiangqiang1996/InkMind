import { computed, shallowRef, type ComputedRef } from 'vue'

/**
 * 图编辑器（脑图 / 时间轴）的会话内撤销重做本地栈。
 *
 * 与文件级版本历史相互独立：这里只记视图改动的内存快照（序列化后的字符串），
 * 供 Ctrl+Z / Ctrl+Shift+Z 在同一编辑会话内前后穿梭；栈满丢最旧（常量 editor.localHistoryLimit）。
 * 快照用值比较（字符串），相同内容不重复入栈。
 */
interface LocalHistoryController<T> {
  canUndo: ComputedRef<boolean>
  canRedo: ComputedRef<boolean>
  /** 记录一次新状态（变更后调用）；与当前状态相同的快照不入栈 */
  record(next: T): void
  /** 原地修订当前快照（同一次连续输入的后继字符），不新增撤销步也不清空重做栈 */
  amend(next: T): void
  /** 清空历史并把当前状态设为 next（如读盘完成、外部热刷新重载） */
  reset(next: T): void
  /** 撤销：返回应恢复的快照；无可撤销返回 null */
  undo(): T | null
  /** 重做：返回应恢复的快照；无可重做返回 null */
  redo(): T | null
}

export function useLocalHistory<T>(initial: T, limit: number): LocalHistoryController<T> {
  // shallowRef：快照整体替换（字符串/数组皆不可变替换），避免 ref<T> 的 UnwrapRef 递归展开令
  // 泛型 T 与 UnwrapRefSimple<T> 不兼容；本控制器不依赖深层响应式
  const past = shallowRef<T[]>([])
  const present = shallowRef<T>(initial)
  const future = shallowRef<T[]>([])
  const canUndo = computed(() => past.value.length > 0)
  const canRedo = computed(() => future.value.length > 0)

  function record(next: T): void {
    if (Object.is(next, present.value)) return
    // 超出上限丢最旧
    past.value = [...past.value, present.value].slice(-limit)
    present.value = next
    future.value = []
  }

  function amend(next: T): void {
    present.value = next
  }

  function reset(next: T): void {
    past.value = []
    present.value = next
    future.value = []
  }

  function undo(): T | null {
    if (past.value.length === 0) return null
    const previous = past.value[past.value.length - 1]
    past.value = past.value.slice(0, -1)
    future.value = [present.value, ...future.value]
    present.value = previous
    return previous
  }

  function redo(): T | null {
    if (future.value.length === 0) return null
    const next = future.value[0]
    future.value = future.value.slice(1)
    // 与 record 同口径限长：undo/redo 交替会让 past 无界增长，撤销栈上限形同虚设
    past.value = [...past.value, present.value].slice(-limit)
    present.value = next
    return next
  }

  return { canUndo, canRedo, record, amend, reset, undo, redo }
}
