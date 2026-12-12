// 通用对象形状判定（纯逻辑，无运行时依赖）。
// 7 个格式/配置解析模块此前各抄一份同义实现；语义统一为「非 null 的普通对象（排除数组）」。
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
