// 思考档位跨进程纯逻辑（main 的会话档位装配、renderer 的档位选择器共用同一口径，
// 禁止任一侧自写判定导致「界面选的档」与「实际发出的档」漂移）。
// 无 Electron/Node 依赖，可直接单测。
//
// 模型层：思考能力是**目录事实**（官方 pi-ai thinkingLevelMap 或用户声明，逐模型不同），
// 思考档位是**用户选择**（会话临时 > 模型级 > 代理绑定 > 目录默认档）。
// 硬约束：dsh-llm 以 UNSUPPORTED_REASONING_EFFORT 拒绝一切未 advertised 的档位（含 off），
// 故档位集合只能来自能力表、装配永不发明档位。

import { PREFERENCE_LEVELS, sanitizeReasoningEfforts, type ThinkingLevelId } from './reasoning-efforts.js'

// ────────────────────────────────────────────────────────────────────
// 精确档位（2026-10 取代全部布尔思考开关）：能力 = 目录/声明事实，选择 = 用户偏好
// ────────────────────────────────────────────────────────────────────

/** 模型可用的思考档位（升序；含 'off' 表示该模型可关闭思考） */
interface ThinkingCapability {
  levels: readonly ThinkingLevelId[]
}

/** 偏好取值：'auto' = 跟随目录默认档；'off' = 不思考；其余为具体档位 id */
type ThinkingPreference = 'auto' | ThinkingLevelId

/** 跟随目录默认档的偏好哨兵（缺省偏好等同本值） */
export const THINKING_AUTO: ThinkingPreference = 'auto'

/**
 * 模型档位能力推导（渲染端选项与装配真值表共用）：
 * - 只读目录模型的 `reasoningEfforts` 档位表由 main 侧从 pi-ai thinkingLevelMap
 *   派生下发，是**能力事实**；
 * - 自建模型未声明档位表 → undefined（档位不可知）：UI 只给「默认」，装配一律不注入，
 *   绝不猜档（dsh-llm 会以 UNSUPPORTED_REASONING_EFFORT 拒绝未 advertised 档位，整轮请求失败）。
 * 仅含 off 的表（声明思考却无任何思考档）保留为 levels: ['off']：该模型只能不思考。
 */
export function thinkingCapabilityOf(model: { reasoningEfforts?: unknown } | undefined): ThinkingCapability | undefined {
  const table = model?.reasoningEfforts
  if (typeof table !== 'object' || table === null || Array.isArray(table)) return undefined
  const sanitized = sanitizeReasoningEfforts(table)
  if (sanitized) return { levels: PREFERENCE_LEVELS.filter(level => level in sanitized) }
  return 'off' in table ? { levels: ['off'] } : undefined
}

/**
 * 档位偏好归一：非法/未知取值一律按 'auto'（跟随目录默认）处理——
 * 偏好是用户输入的枚举，落盘文件可被手工改坏，非法值不得变成「发一个未知档位」。
 */
export function normalizeThinkingPreference(value: unknown): ThinkingPreference {
  if (value === THINKING_AUTO) return THINKING_AUTO
  return (PREFERENCE_LEVELS as readonly string[]).includes(value as string) ? value as ThinkingLevelId : THINKING_AUTO
}

/**
 * 会话临时档位的界面归一：null / 'auto' → null（跟随默认），非法值同样回 auto；其余返回具体档位 id。
 * 三个会话宿主（右栏对话 / 全局助手 / 悬浮助手）共用，禁止各写一份。
 */
export function sessionThinkingOverride(level: string | null): string | null {
  if (level === null) return null
  const normalized = normalizeThinkingPreference(level)
  return normalized === THINKING_AUTO ? null : normalized
}

/**
 * 档位钳制（禁发未声明档，pi-ai clampThinkingLevel 同语义）：
 * 先向更高档找最近可用，再向更低档找；两侧都没有、wanted 不在偏好词表、或 levels 为空
 * 都返回 undefined（不注入——沿供应商默认；落到 levels[0] 会在其恰为 'off' 时静默关思考）。
 */
export function clampThinkingLevel(levels: readonly string[], wanted: string): string | undefined {
  if (levels.includes(wanted)) return wanted
  const order = PREFERENCE_LEVELS as readonly string[]
  const wantedIndex = order.indexOf(wanted)
  if (wantedIndex === -1) return undefined
  for (let i = wantedIndex + 1; i < order.length; i++) {
    if (levels.includes(order[i])) return order[i]
  }
  for (let i = wantedIndex - 1; i >= 0; i--) {
    if (levels.includes(order[i])) return order[i]
  }
  return undefined
}

/** 档位解析结果：effort = 注入请求的档位；undefined = 不注入（沿供应商默认） */
interface ThinkingResolution {
  effort?: string
  /** 生效偏好的来源（供日志与界面提示；auto 表示落到目录默认档） */
  source: 'session' | 'model' | 'binding' | 'catalog'
  /** 所选档位当前不可用、已被钳制到的原值（目录升级后偏好漂移的一次性提示依据） */
  degradedFrom?: string
  /** 用户要求不思考但该模型没有关闭档：无法满足（UI 据此解释，不是错误） */
  cannotDisable?: boolean
}

/**
 * 「能力 × 偏好 → 请求档位」真值表（装配唯一实现，导出供单测钉住）：
 * - 偏好优先级：会话临时 > 模型级 > 代理绑定 > 目录默认档（逐级跳过未设置项）；
 * - auto/无偏好 → 目录声明的默认档（非 off 且在可用集合内），否则**可用集合里最低档**
 *   （成本与延迟可控；旧实现取最高档，等于每轮按最贵档跑）；
 * - 指定档位命中 → 原样使用；未命中 → clamp 到最近可用档并回传 degradedFrom（不静默改语义）；
 * - off → 有关闭档才注入 off，没有则不注入并回传 cannotDisable；
 * - 能力不可知（levels 缺席）→ 一律不注入：自建模型未声明档位时发任何档都是未 advertised。
 */
export function resolveThinkingLevel(input: {
  /** 可用档位（升序，含 off 表示可关）；undefined = 能力不可知 */
  levels?: readonly string[]
  /** 目录声明的默认档（resolveModelInfo.defaultEffort） */
  defaultEffort?: string
  sessionPreference?: unknown
  modelPreference?: unknown
  bindingPreference?: unknown
}): ThinkingResolution {
  const levels = input.levels
  const nonOff = (levels ?? []).filter(level => level !== 'off')
  const source: ThinkingResolution['source']
    = input.sessionPreference !== undefined && input.sessionPreference !== null ? 'session'
      : input.modelPreference !== undefined && input.modelPreference !== null ? 'model'
        : input.bindingPreference !== undefined && input.bindingPreference !== null ? 'binding'
          : 'catalog'
  const raw = input.sessionPreference ?? input.modelPreference ?? input.bindingPreference
  const preference = normalizeThinkingPreference(raw)

  // 能力不可知：只认「不思考」（不注入即沿供应商默认，等价于不思考）
  if (!levels) return preference === 'off' ? { source, cannotDisable: true } : { source }

  if (preference === 'off') {
    return levels.includes('off') ? { effort: 'off', source } : { source, cannotDisable: true }
  }
  if (preference !== THINKING_AUTO) {
    const clamped = clampThinkingLevel(levels, preference)
    return clamped === undefined
      ? { source }
      : clamped === preference ? { effort: clamped, source } : { effort: clamped, source, degradedFrom: preference }
  }
  // 默认：目录默认档（非 off 且可用）→ 否则最低可用档 → 都无则不注入
  const fallback = input.defaultEffort && input.defaultEffort !== 'off' && levels.includes(input.defaultEffort)
    ? input.defaultEffort
    : nonOff[0]
  return fallback === undefined ? { source } : { effort: fallback, source }
}
