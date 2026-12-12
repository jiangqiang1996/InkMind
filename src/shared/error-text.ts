// 错误文本化的跨进程单一实现（不依赖文件日志）：主进程各模块与渲染层共用，测试也无需为它桩 logger。
// describeError = 面向用户/简短日志的 message；describeErrorDetail = 排障日志的完整堆栈。
export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  return safeStringify(error)
}

export function describeErrorDetail(error: unknown): string {
  if (error instanceof Error) return error.stack ?? error.message ?? error.name
  return safeStringify(error)
}

/** 取 Node errno 码（无码/非字符串 → 'UNKNOWN'）：日志与错误分类共用同一口径 */
export function errorCodeOf(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' ? code : 'UNKNOWN'
}

/** 非 Error 兜底：字符串原样，对象优先 JSON（失败回落 String），绝不因序列化再抛错 */
function safeStringify(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'object' && value !== null) {
    try {
      const json = JSON.stringify(value)
      if (json !== undefined) return json
    } catch {
      /* 循环引用/BigInt 等：继续走 String */
    }
  }
  try {
    return String(value)
  } catch {
    return '[无法序列化的值]'
  }
}
