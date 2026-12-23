// 对外 MCP 后台对话任务的中止句柄登记（服务层与能力层共用，避免两层互相静态依赖）。
//
// 为什么需要：chat 任务在后台跑，客户端只能经 chat_abort 中止；服务一旦停掉
// （设置开关、工作空间迁移、退出），客户端就失去了中止入口，而任务还会继续烧
// token 并写文件。停服必须先中止全部在跑对话。
const controllers = new Set<AbortController>()

export function registerActiveMcpChat(controller: AbortController): void {
  controllers.add(controller)
}

export function unregisterActiveMcpChat(controller: AbortController): void {
  controllers.delete(controller)
}

/** 中止全部在跑对话并返回中止数（幂等：无任务时为空操作） */
export function abortAllActiveMcpChats(): number {
  const pending = [...controllers]
  for (const controller of pending) controller.abort()
  return pending.length
}
