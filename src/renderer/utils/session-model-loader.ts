// 会话模型清单加载器（渲染层单一真源）：三个对话宿主（工作台右栏 / 全局助手 / 悬浮助手）
// 共用同一份「可用模型选项 + 能力明细 + 加载态」。
//
// 世代守卫：并发重载（配置变更广播 + 面板挂载）只有最后一代的结果能落盘，
// 先发后到的旧响应不得覆盖新一代；失败按空清单继续（默认模型路径恒可用）。
import { ref, type Ref } from 'vue'
import { loadSessionModelOptions, type SessionModelEntry, type SessionModelOption } from './session-model'

interface SessionModelLoader {
  options: Ref<SessionModelOption[]>
  entries: Ref<Map<string, SessionModelEntry>>
  loading: Ref<boolean>
  load: () => Promise<void>
}

/** 新建一个会话模型加载器（tag 只用于日志定位，不参与逻辑） */
export function createSessionModelLoader(tag: string): SessionModelLoader {
  const options = ref<SessionModelOption[]>([])
  const entries = ref<Map<string, SessionModelEntry>>(new Map())
  const loading = ref(false)
  let generation = 0

  async function load(): Promise<void> {
    const current = ++generation
    loading.value = true
    try {
      const result = await loadSessionModelOptions()
      if (current !== generation) return
      options.value = result.options
      entries.value = result.byId
    } catch (error) {
      if (current !== generation) return
      console.warn(`${tag} 会话模型清单加载失败（按默认模型继续）:`, error)
    } finally {
      if (current === generation) loading.value = false
    }
  }

  return { options, entries, loading, load }
}
