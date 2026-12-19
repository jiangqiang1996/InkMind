// 会话续写策略（纯会话逻辑，不依赖 dsh 运行时的模块求值）。
//
// promptWithContinuation 只用到会话的 prompt/lastTurnEndReason 与两个宿主守卫，原先住在
// dsh-runtime 里，导致 session-manager（入口可达）无法在不加载整套 dsh 的前提下拿到它。
// 拆到本模块后，会话状态机静态引用轻量实现，只有真正建会话/剪产物时才按需加载运行时。
import { C } from '../../shared/app-config.js'
import type { DshSession } from './dsh-runtime.js'

export async function promptWithContinuation(
  session: Pick<DshSession, 'prompt' | 'lastTurnEndReason'>,
  text: string,
  guards: { hasOutput: () => boolean; aborted: () => boolean },
): Promise<{ text: string; interrupted: boolean; truncated: boolean; continuations: number }> {
  const maxContinuations = C().agentContext.maxOutputContinuations
  // 入口中止检查：abort 恰落在两回合之间时对空闲代理 cancel 是 no-op（dsh-agent-loop 空闲取消
  // 只清 inbox、不设持久取消态），不在这里拦住就会照常烧满一轮模型调用（委派/流水线修复轮/
  // infra 重试的 continue 都会走到这里）。会话宿主（session-manager）在调用前已有同口径检查。
  if (guards.aborted()) throw new Error('任务已中止')
  let outcome = await session.prompt(text)
  let continuations = 0
  while (
    session.lastTurnEndReason() === 'max-tokens'
    && continuations < maxContinuations
    && !outcome.text.trim()
    && !guards.hasOutput()
    && !guards.aborted()
  ) {
    continuations += 1
    console.log(`[dsh-runtime] 输出被 max-tokens 截断且无可见产出，同会话续写（${continuations}/${maxContinuations}）`)
    outcome = await session.prompt(C().limits.outputContinuationPrompt)
  }
  return { text: outcome.text, interrupted: outcome.interrupted, truncated: session.lastTurnEndReason() === 'max-tokens', continuations }
}
