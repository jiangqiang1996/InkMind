import { toRaw } from 'vue'

/** 递归剥离 Vue 响应式代理（reactive 是惰性代理，包装只发生在读取路径上，
 *  故目标对象内部存的仍是原始值；但纯函数式不可变更新会把代理重新塞回新结构，
 *  只解一层不够——必须递归到每个普通对象与数组元素）。 */
function deepRaw(value: unknown): unknown {
  const raw = toRaw(value) as unknown
  if (Array.isArray(raw)) return raw.map(deepRaw)
  if (raw === null || typeof raw !== 'object') return raw
  // 只展开普通对象：Date / Map / Set / RegExp 等带内部槽的对象 toRaw 后已脱离代理，
  // 交给 structuredClone 按其原生协议处理（强行摊成键值对会毁掉这些语义）
  const prototype = Object.getPrototypeOf(raw)
  if (prototype !== Object.prototype && prototype !== null) return raw
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(raw)) out[key] = deepRaw(item)
  return out
}

/**
 * 脱离 Vue 响应式代理的深拷贝——跨 IPC 传结构化数据、以及把 store 数据拷进
 * 可自由改写的本地草稿时，唯一入口。
 *
 * 为什么不能直接 structuredClone：Chromium 的结构化克隆按内部槽序列化，reactive 代理是
 * Proxy 异常对象，喂进去必抛 DataCloneError。症状极具迷惑性——组件把异常接成一句
 * 失败提示甚至静默收场（模板点「保存」什么都没发生、点「创建」流水线凭空消失），
 * 真实原因在界面上完全不可见。
 *
 * 非响应式输入原样通过（toRaw 对非代理恒等），故本函数对普通对象也安全。
 */
export function clonePlain<T>(value: T): T {
  return structuredClone(deepRaw(value)) as T
}