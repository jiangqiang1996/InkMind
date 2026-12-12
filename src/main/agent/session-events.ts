// 会话事件纯函数（不依赖 dsh 运行时的静态求值）。
//
// 回退锚点解析原先住在 dsh-runtime：它的类型只用到官方 SessionEvent，实现是纯遍历，
// 却让 session-manager（入口 chunk 可达）被迫静态连上整个 dsh 运行时。把纯函数拆到本模块后，
// 状态机（resolveRewindBoundary / pruneForkAnchors）照常调用；种子构造对官方 dsh-session
// 改为按需动态导入——回退是低频动作，入口不再为它支付模块求值成本。
import type { SessionEvent } from '@deepseek-ai/dsh-session'

/** 在给定事件序列里定位某条 user 消息的 seq（无存活会话时的锚点解析；未找到 undefined） */
export function anchorSeqInEvents(events: readonly SessionEvent[], messageId: string): number | undefined {
  for (const event of events) {
    if (event.type !== 'user/message') continue
    if (String(event.data.id) === messageId) return Number(event.seq)
  }
  return undefined
}

/** 官方 fork 种子的通用构造器（不依赖存活会话）：对任意事件前缀重建种子。
 *  链式回退的唯一入口——回退产物（slotForks）只持有原始前缀，二次回退据此再生成新种子。 */
export async function buildForkSeedFrom(events: readonly SessionEvent[], boundary: number): Promise<SessionEvent[]> {
  if (!Number.isInteger(boundary) || boundary < 0 || boundary >= events.length) {
    throw new Error(`回退边界无效：${boundary}（前缀长度 ${events.length}）`)
  }
  // 官方 dsh-session 体积大（含会话编解码整链），只在真正回退时按需加载：
  // 静态导入会让启动热路径上的 session-manager 为一次可能用不到的回退付求值成本
  const dshSession = await import('@deepseek-ai/dsh-session')
  return dshSession.buildForkSeed([...events.slice(0, boundary + 1)], dshSession.SessionSeq(boundary))
}
