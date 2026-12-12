// 内置工具的运行时配置读取（真源 defaults/constants.json builtinTools.tools[].runtime，
// 工作空间覆盖层可整段替换）：缺失或形状不符一律抛中文原因。
//
// 单一用途：内置工具不再经环境变量从宿主注入（那是 MCP 子进程的契约），配置与密钥同在主进程。
// 抛错时机是构造工具时（注册前），故「配置损坏」的后果是工具缺席并留痕，而不是每次调用报错。

function detail(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : typeof value
}

export function requireConfigString(config: Record<string, unknown>, key: string, label: string): string {
  const value = config[key]
  if (typeof value !== 'string' || !value) throw new Error(`${label} 配置 ${key} 缺失或不是非空字符串：${detail(value)}`)
  return value
}

export function requirePositiveInt(config: Record<string, unknown>, key: string, label: string): number {
  const value = Number(config[key])
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${label} 配置 ${key} 缺失或不是正整数：${detail(config[key])}`)
  return value
}

export function requireNumber(config: Record<string, unknown>, key: string, label: string): number {
  const value = Number(config[key])
  if (!Number.isFinite(value)) throw new Error(`${label} 配置 ${key} 缺失或不是数字：${detail(config[key])}`)
  return value
}

export function requireObject(config: Record<string, unknown>, key: string, label: string): Record<string, unknown> {
  const value = config[key]
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} 配置 ${key} 缺失或不是对象：${detail(value)}`)
  return value as Record<string, unknown>
}

export function requireConfigStringArray(config: Record<string, unknown>, key: string, label: string): string[] {
  const value = config[key]
  if (!Array.isArray(value) || value.length === 0 || value.some(item => typeof item !== 'string' || !item)) {
    throw new Error(`${label} 配置 ${key} 缺失或不是非空字符串数组：${detail(value)}`)
  }
  return value as string[]
}

export function requireStringMap(config: Record<string, unknown>, key: string, label: string): Record<string, string> {
  const source = requireObject(config, key, label)
  const result: Record<string, string> = {}
  for (const [name, value] of Object.entries(source)) {
    if (typeof value !== 'string') throw new Error(`${label} 配置 ${key}.${name} 不是字符串：${detail(value)}`)
    result[name] = value
  }
  return result
}
