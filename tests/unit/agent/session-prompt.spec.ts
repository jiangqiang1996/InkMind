/**
 * 会话续写策略（promptWithContinuation）单测。
 *
 * 重点钉住入口中止检查：abort 落在两回合之间时对空闲代理 cancel 是 no-op，入口不拦
 * 就会照常烧满一轮模型调用（委派/工作流修复轮/infra 重试的 continue 都会走到这里）。
 * 另覆盖 max-tokens 续写循环的既有契约：续写只在「截断 + 无可见产出 + 未中止」时发生。
 */
import { describe, expect, it, vi } from 'vitest'
import { promptWithContinuation } from '../../../src/main/agent/session-prompt'

interface FakeSession {
  prompt: ReturnType<typeof vi.fn>
  lastTurnEndReason: ReturnType<typeof vi.fn>
}

function fakeSession(texts: string[], endReason: () => string): FakeSession {
  return {
    prompt: vi.fn(async () => ({ text: texts.shift() ?? '', interrupted: false })),
    lastTurnEndReason: vi.fn(endReason),
  }
}

describe('promptWithContinuation 入口中止检查', () => {
  it('入口已中止：直接抛「任务已中止」，一次模型调用都不发起', async () => {
    const session = fakeSession(['答'], () => 'completed')
    await expect(
      promptWithContinuation(session as never, '写一段', { hasOutput: () => false, aborted: () => true }),
    ).rejects.toThrow('任务已中止')
    expect(session.prompt).not.toHaveBeenCalled()
  })

  it('未中止：正常发起首轮调用并返回结果', async () => {
    const session = fakeSession(['完稿'], () => 'completed')
    const outcome = await promptWithContinuation(
      session as never,
      '写一段',
      { hasOutput: () => false, aborted: () => false },
    )
    expect(session.prompt).toHaveBeenCalledTimes(1)
    expect(outcome).toEqual({ text: '完稿', interrupted: false, truncated: false, continuations: 0 })
  })

  it('续写循环内中止：首轮在途时 abort 翻真，停止续写不再发起新调用', async () => {
    // 首轮被截断且无可见产出 → 进入续写判定；此刻 abort 已到达（首轮在途期间翻真）→ 循环退出
    let aborted = false
    const session = fakeSession(['半截'], () => 'max-tokens')
    session.prompt.mockImplementation(async () => {
      aborted = true
      return { text: '半截', interrupted: false }
    })
    const outcome = await promptWithContinuation(session as never, '写一段', {
      hasOutput: () => false,
      aborted: () => aborted,
    })
    expect(session.prompt).toHaveBeenCalledTimes(1)
    expect(outcome.continuations).toBe(0)
    expect(outcome.truncated).toBe(true)
  })
})
