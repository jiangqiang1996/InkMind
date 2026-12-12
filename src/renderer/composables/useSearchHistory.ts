// 搜索历史（IDEA 输入框历史下拉）：localStorage 持久化，查找/替换各自一条历史链。
// 文件内 CM6 面板与全局搜索面板共用本组合式——实现机制：模块级 Map 按 storageKey 缓存共享实例，
// 两个面板拿到的是同一个 entries ref（而非各自从 localStorage 拷贝的快照），
// 任一面板 record() 后另一面板的下拉立即生效（「共用一条历史链」由此成立，全窗口生效）。
import { ref, type Ref } from 'vue'
import { C } from '@shared/app-config'

export interface SearchHistory {
  entries: Ref<string[]>
  /** 记录一条历史：去重后置顶，超出上限截尾，并持久化 */
  record: (value: string) => void
}

function loadHistory(storageKey: string): string[] {
  try {
    const raw = localStorage.getItem(storageKey)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string').slice(0, C().ui.searchHistoryMaxEntries)
  } catch {
    // localStorage 不可用（隐私模式/配额）或数据损坏：历史为空即可，不阻断搜索功能
    return []
  }
}

/** 共享实例缓存：同 storageKey 的所有消费方（文件内面板/全局面板）拿到同一个 SearchHistory 对象，
 *  entries 为同一 ref——record 在任一消费方触发即对全部消费方可见（全窗口生效）。
 *  key 契约（有界，与 discrete.ts 的 lastWarnAt 同款）：storageKey 必须是 C().storageKeys 中的
 *  固定常量（经 useFindHistory/useReplaceHistory 取值），不得传动态拼接键——本 Map 只增不删，
 *  动态键会让缓存随调用点数量无界增长 */
const historyInstances = new Map<string, SearchHistory>()

export function useSearchHistory(storageKey: string): SearchHistory {
  const cached = historyInstances.get(storageKey)
  if (cached) return cached

  const entries = ref<string[]>(loadHistory(storageKey))

  function record(value: string): void {
    if (!value) return
    // 合并基底取持久层 + 内存缓存（模块级缓存是每渲染进程私有的，多小说窗口同开时
    // 其他窗口 record 的新增条目只存在于 localStorage——以陈旧内存缓存全量覆写会丢失它们）；
    // 持久层不可用时 loadHistory 返回空数组，内存条目仍被保留，行为不退化
    const merged = [value, ...loadHistory(storageKey), ...entries.value]
    entries.value = [...new Set(merged)].slice(0, C().ui.searchHistoryMaxEntries)
    try {
      localStorage.setItem(storageKey, JSON.stringify(entries.value))
    } catch {
      // 持久化失败仅影响下次启动的历史，静默降级
    }
  }

  const history: SearchHistory = { entries, record }
  historyInstances.set(storageKey, history)
  return history
}

/** 查找历史（文件内与全局共用一条链，与 IDEA 全局历史一致） */
export function useFindHistory(): SearchHistory {
  return useSearchHistory(C().storageKeys.searchHistory)
}

/** 替换历史 */
export function useReplaceHistory(): SearchHistory {
  return useSearchHistory(C().storageKeys.replaceHistory)
}
