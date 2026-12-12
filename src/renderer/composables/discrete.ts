// 非组件上下文（stores / 工具函数）中使用的离散消息 API
// naive-ui 的 useMessage 必须在 setup 作用域内调用，此模块通过 createDiscreteApi 提供脱离 setup 的等价位。
// 注意：本模块 import 即执行 createDiscreteApi 并挂载 DOM 容器——
// node 环境单测中任何直接/间接引用方（如依赖 discreteMessage 的 store）必须整体 vi.mock 本模块。
import { reactive } from 'vue'
import { createDiscreteApi, darkTheme } from 'naive-ui'
import type { DiscreteApi, GlobalThemeOverrides } from 'naive-ui'
import { themeOverrides, inkLocale } from '../styles/naive-theme'
import { C } from '@shared/app-config'

const config = reactive<{
  themeOverrides: GlobalThemeOverrides
  locale: typeof inkLocale
  theme: typeof darkTheme | null
}>({
  // 初始覆盖板惰性填充：C() 未装载（引导早期/非渲染环境 import）时留空对象，
  // 由首次主题同步（useTheme.applyThemeLocal → updateDiscreteTheme）补齐
  themeOverrides: initialDiscreteOverrides(),
  locale: inkLocale,
  theme: null,
})

/** 初始主题覆盖：读取当前常量（失败即留空，见上方注释） */
function initialDiscreteOverrides(): GlobalThemeOverrides {
  try {
    return themeOverrides('light', C().theme.defaultPalette)
  } catch {
    return {}
  }
}

/** 离散 API 惰性创建：createDiscreteApi 会挂一个脱离 app 的 Vue 实例与 DOM 容器，
 *  模块求值即执行会把它带进首屏关键路径。首次真正弹消息时才创建（主题 config 是响应式的，
 *  创建前后更新都生效）。 */
let api: DiscreteApi<'message'> | null = null
function messageApi(): DiscreteApi<'message'>['message'] {
  api ??= createDiscreteApi(['message'], {
    messageProviderProps: {},
    configProviderProps: config,
  })
  return api.message
}

/** 更新离散 API 的主题覆盖（供 useTheme 在切换主题两轴时调用）。
 *  常量未装载（引导早期 / 非渲染环境 import）时留用当前覆盖板：naive 色板在常量就绪后的
 *  下一次主题同步补齐，绝不让主题切换路径抛错。 */
export function updateDiscreteTheme(mode: 'light' | 'dark', palette: string) {
  config.theme = mode === 'dark' ? darkTheme : null
  try {
    config.themeOverrides = themeOverrides(mode, palette)
  } catch {
    // 见上：C() 未装载时 themeOverrides 会抛，此处吞掉并保留旧覆盖板
  }
}

/** 离散消息 API 的惰性代理：调用方仍按 `discreteMessage.error(...)` 使用，
 *  首次访问属性时才物化底层实例（方法绑定到实例，this 不丢）。 */
export const discreteMessage: DiscreteApi<'message'>['message'] = new Proxy(
  {} as DiscreteApi<'message'>['message'],
  {
    get(_target, property) {
      const message = messageApi()
      const value = Reflect.get(message, property)
      return typeof value === 'function' ? value.bind(message) : value
    },
  },
)

/** 同键警告去重窗口（毫秒）：守卫拒绝类提示在窗口期内只弹一次。
 *  惰性读取常量（模块顶层调用 C() 违反引导顺序纪律）。
 *  key 契约（有界，JSDoc 明示）：key 必须来自调用点写死的字面量集合（如
 *  'slash-skill-unmatched'），Map 只增不删——传入动态拼接 key（消息 id/路径等）
 *  会无界增长泄漏；动态场景须先收敛为有限枚举或另行清理 */
const lastWarnAt = new Map<string, number>()

/**
 * 节流版离散警告：同一 key 在 C().ui.warnThrottleMs 内只弹一次。
 * 用于守卫拒绝类提示（如流式期间连按 Enter 的「正在处理中」），避免快速重复触发刷屏
 */
export function discreteWarnThrottled(key: string, text: string): void {
  const now = Date.now()
  // 常量未装载（引导早期 / 非渲染环境）时退化为不去重：守卫提示路径宁可多弹一次，也不抛错
  let throttleMs = 0
  try {
    throttleMs = C().ui.warnThrottleMs
  } catch {
    throttleMs = 0
  }
  const previous = lastWarnAt.get(key)
  if (previous !== undefined && now - previous < throttleMs) return
  lastWarnAt.set(key, now)
  messageApi().warning(text)
}