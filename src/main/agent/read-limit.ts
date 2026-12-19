/**
 * 官方 read 工具读取行数上限兼容：模型偶尔传入超过 readLimit 的 limit（如 5000），
 * 官方 parseReadArgs 会直接报 INVALID_ARGS（limit must be less than or equal to N）。
 * 宿主把正整数且超限的 limit 钳到出厂 readLimit，其余参数原样交给官方校验（非整数/非正数仍按原口径拒绝）；
 * execute / output.render / presentCall 同步钳制，保证执行与卡片展示窗口一致。
 */
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { C } from '../../shared/app-config.js'

const wrappedReadTools = new WeakSet<ToolDefinition>()

/** 仅钳制超过 maxLimit 的正整数 limit；非对象/无 limit/越界非法值原样返回交由官方校验拒绝 */
export function clampReadLimitArgs<T>(args: T, maxLimit: number): T {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return args
  const record = args as Record<string, unknown>
  const limit = record.limit
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit <= maxLimit) return args
  return { ...record, limit: maxLimit } as T
}

/** 就地包装官方 read 工具定义（注册表持有同一对象引用）；重复调用幂等 */
export function wrapReadToolLimit(definition: ToolDefinition, maxLimit: number): ToolDefinition {
  if (wrappedReadTools.has(definition)) return definition
  const execute = definition.execute
  const render = definition.output.render
  const presentCall = definition.presentCall
  definition.execute = (args, exec) => execute(clampReadLimitArgs(args, maxLimit), exec)
  definition.output.render = (args, value) => render(clampReadLimitArgs(args, maxLimit), value)
  if (presentCall) {
    definition.presentCall = args => presentCall(clampReadLimitArgs(args, maxLimit))
  }
  wrappedReadTools.add(definition)
  return definition
}

interface ToolsLookup {
  get?: (name: string) => ToolDefinition | undefined
}

interface ClampContext {
  get(name: string): unknown
  on(name: 'tools/change', listener: () => void): unknown
}

/**
 * 在运行时引导期安装 read 上限钳制：dsh-tool-fs 依赖 fs/workingDirectory 服务后才注册 read，
 * 因此立即尝试一次并订阅 tools/change，待注册出现后就地包装（重复事件幂等）。
 */
export function installReadToolLimitClamp(ctx: ClampContext, maxLimit: number = C().limits.readLimit): void {
  const tryWrap = (): void => {
    const tools = ctx.get('tools') as ToolsLookup | undefined
    const readTool = tools?.get?.('read')
    if (readTool) wrapReadToolLimit(readTool, maxLimit)
  }
  tryWrap()
  ctx.on('tools/change', tryWrap)
}
