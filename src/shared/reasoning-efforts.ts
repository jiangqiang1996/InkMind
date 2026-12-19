// 思考档位词表与消毒（跨进程纯逻辑：main 的 dsh-runtime toProfile 与 renderer 的
// BindingPanel 能力提示共用同一口径，禁止任一侧自写判定导致提示与实际注入参数漂移）。
// 无 Electron/Node 依赖，可直接单测。

/** pi-ai 思考档位词汇（与 dsh-llm-pi-ai THINKING_LEVELS 单一来源对齐，升序即档位强度序） */
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

/** 档位偏好词汇（顺序即钳制强度序） */
export const PREFERENCE_LEVELS = THINKING_LEVELS

/** 思考档位 id（偏好取值域；'off' 为关闭语义，其余为思考强度档） */
export type ThinkingLevelId = (typeof PREFERENCE_LEVELS)[number]

/** pi-ai 协议七档键集：官方桥的 profile schema 只接受这些键，其余键会让整层 profile 解析失败 */
const PI_AI_LEVEL_KEYS: ReadonlySet<string> = new Set<string>(THINKING_LEVELS)

/**
 * 消毒手写 reasoningEfforts（档位→wire 拼写，仅 off 允许 null）。
 * 非对象/数组/原始值 → undefined；条目级损坏（未知档位键、非 off 档 null、空串 wire）剔除；
 * 消毒后不含任何非 off 思考档位（如仅 {off:null}）→ undefined：官方桥拒绝「只有 off」的声明，
 * 这种表不可能被执行，调用方按「未声明」处理（不注入任何思考参数）。
 */
function collectEfforts(value: unknown, allowed: ReadonlySet<string>): Record<string, string | null> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const cleaned: Record<string, string | null> = {}
  let hasThinkingLevel = false
  for (const [level, wire] of Object.entries(value)) {
    if (!allowed.has(level)) continue
    if (wire === null) {
      if (level === 'off') cleaned.off = null
      continue
    }
    const wireText = typeof wire === 'string' ? wire.trim() : ''
    if (!wireText) continue
    cleaned[level] = wireText
    if (level !== 'off') hasThinkingLevel = true
  }
  return hasThinkingLevel ? cleaned : undefined
}

/** 能力表消毒（目录派生或用户声明），供展示与档位选择消费 */
export function sanitizeReasoningEfforts(value: unknown): Record<string, string | null> | undefined {
  return collectEfforts(value, PI_AI_LEVEL_KEYS)
}

/** 自建模型条目声明消毒（models.json）；「只有 off」等同未声明 */
export function sanitizeModelReasoningEfforts(value: unknown): Record<string, string | null> | undefined {
  return collectEfforts(value, PI_AI_LEVEL_KEYS)
}

/** 档位声明校验问题码（各界面映射到自己的文案，规则本体只此一份） */
type ReasoningEffortsProblem = 'unknown-level' | 'missing-wire' | 'no-thinking-level'

/**
 * 档位声明校验：档位 id 限 pi-ai 七档；非 off 档必须填非空 wire，off 可留空表示不发送参数；
 * 至少一个非 off 档（官方桥明确拒绝「只有 off」的声明）。空表表示清除声明。
 */
export function validateReasoningEffortsDeclaration(
  value: Record<string, unknown>,
): { ok: true; table: Record<string, string | null> } | { ok: false; problem: ReasoningEffortsProblem; level?: string } {
  const table: Record<string, string | null> = {}
  let hasThinkingLevel = false
  for (const [level, wire] of Object.entries(value)) {
    if (!PI_AI_LEVEL_KEYS.has(level)) return { ok: false, problem: 'unknown-level', level }
    if (wire === null) {
      if (level === 'off') {
        table.off = null
        continue
      }
      return { ok: false, problem: 'missing-wire', level }
    }
    if (typeof wire !== 'string' || !wire.trim()) return { ok: false, problem: 'missing-wire', level }
    table[level] = wire.trim()
    if (level !== 'off') hasThinkingLevel = true
  }
  if (!hasThinkingLevel && Object.keys(table).length > 0) return { ok: false, problem: 'no-thinking-level' }
  return { ok: true, table }
}
