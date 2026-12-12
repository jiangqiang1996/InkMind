// 调用上下文桥：把「工具调用（exec：agent + signal）」与「fs 提供方方法」关联起来。
//
// 官方 @deepseek-ai/dsh-fs 的提供方方法签名不带 actor（调用上下文只进 fs/write-intent /
// fs/edit-intent / fs/observed 事件），而 InkMind 的路径执法与直写车道需要按代理身份裁决。
// 三个挂钩把同一把 exec 的 signal 映射到身份（WeakMap，随对象回收）：
// 1. dsh 工具 guard（分发前置，exec.agent + exec.signal）；
// 2. tools/execute waterfall（dispatch 前最后一刻，覆盖信号被包装替换的形态）；
// 3. fs/write-intent / fs/edit-intent（目标对象 → actor 的兜底关联，见 inkmind-fs 提供方）。
//
// 读路径的残差风险（无 intent 事件可用）：若三个挂钩都错过关联，提供方按「系统调用」放行
// 原始本机后端——这条通路同时服务非代理插件读取（agent-instructions 等），不能 fail-closed；
// 以三挂钩覆盖全部真实工具分发路径收敛该窗口（单测 tests/unit/agent/fs-context.spec.ts）。
import type { AgentIdentity } from './dsh-tools.js'

const identityBySignal = new WeakMap<AbortSignal, AgentIdentity>()

/** 记录一次工具调用的调用方身份（signal 缺省或身份未注册时静默跳过） */
export function rememberCallIdentity(signal: AbortSignal | undefined, identity: AgentIdentity | undefined): void {
  if (!signal || !identity) return
  identityBySignal.set(signal, identity)
}

/** 按提供方收到的 signal 回读调用方身份（缺省 undefined = 系统调用，走原始后端） */
export function identityForSignal(signal: AbortSignal | undefined): AgentIdentity | undefined {
  return signal ? identityBySignal.get(signal) : undefined
}
