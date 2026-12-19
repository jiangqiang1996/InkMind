// 单元指纹（编排层的变更检测单一来源）
//
// 指纹用途：判断「这次运行要不要真的跑这个单元」。构成：
//   指令 + 代理绑定 + 验收契约（硬门禁 + 风格指标）+ 声明式输入的现读内容 hash + 循环项占位符
//   + 运行参数任务输入（runtimeInput）+ 配置指纹（configHash：模型绑定/供应商/人设/工具与技能绑定）
// 上游产物一改 → 下游输入内容 hash 变 → 指纹变 → 该单元重跑。
//
// 纯函数、无 Electron 依赖、无 node 内建模块依赖（渲染层也要用），故用 FNV-1a 64 位
// 而非 node:crypto：指纹只需变更检测，不承担安全职责。

/** FNV-1a 64 位（BigInt 便于避免 32 位溢出运算），输出 16 位十六进制 */
export function hashString(input: string): string {
  let hash = 0xcbf29ce484222325n
  const prime = 0x100000001b3n
  const mask = 0xffffffffffffffffn
  for (let i = 0; i < input.length; i += 1) {
    hash ^= BigInt(input.charCodeAt(i))
    hash = (hash * prime) & mask
  }
  return hash.toString(16).padStart(16, '0')
}

/**
 * 结构化值的稳定序列化后取 hash。
 * 键按字典序输出，保证同一语义的不同书写形态（字段顺序不同）得到同一指纹。
 */
export function hashJson(value: unknown): string {
  return hashString(stableStringify(value))
}

/** 稳定序列化：对象键排序、数组保序、undefined 归null、函数与非有限数字归 null */
export function stableStringify(value: unknown): string {
  if (value === undefined) return 'null'
  if (value === null || typeof value === 'boolean') return String(value)
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const entries = Object.keys(record)
      .filter(key => record[key] !== undefined)
      .sort()
      .map(key => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    return `{${entries.join(',')}}`
  }
  return 'null'
}

interface FingerprintInput {
  /** 展开占位符后的实际目标 */
  goal: string
  /** 代理绑定（代理 id 变更会改变能力集，必须进指纹） */
  agentId: string
  /** 验收契约项（硬门禁 + 风格指标；顺序无关，先稳定序列化） */
  checks: readonly unknown[]
  /** 声明式输入：路径 + 现读内容 hash（路径进指纹，输入重命名即视为变更） */
  inputs: readonly { path: string; hash: string }[]
  /** 运行参数里的任务输入：即使目标没有 {{input}} 占位符，单元的实际提示词也会追加这段文本 */
  runtimeInput?: string
  /** 影响产出的配置指纹（模型绑定/供应商/人设/工具与技能绑定）：配置变化即视为输入变化 */
  configHash?: string
}

/** 单元计划指纹。 */
export function planFingerprintOf(input: FingerprintInput): string {
  return hashJson({
    v: 1,
    goal: input.goal,
    agentId: input.agentId,
    // 稳定序列化后按 UTF-16 码元序比较：localeCompare 依赖运行环境 locale，
    // 同一份计划在不同机器/ICU 版本可能排出不同顺序而指纹漂移。
    checks: [...input.checks].sort((a, b) => {
      const left = stableStringify(a)
      const right = stableStringify(b)
      return left < right ? -1 : left > right ? 1 : 0
    }),
    inputs: [...input.inputs]
      .map(item => `${item.path}#${item.hash}`)
      .sort(),
    ...(input.runtimeInput ? { runtimeInput: input.runtimeInput } : {}),
    ...(input.configHash ? { configHash: input.configHash } : {}),
  })
}