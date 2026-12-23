/**
 * runBuiltinCommand 单元测试
 * 覆盖契约：命令与普通对话共用会话互斥（beginCommand 占用/拒绝 + finally 释放）、
 * 拒绝时同键节流提示且不触达命令面、
 * 成功以转录消息插入消息流（输出为空回退「命令 /x 已执行」文案）、
 * 失败（success=false 且带/不带 error）与抛异常均弹中文 toast 并返回 false，不向调用方抛错。
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import type { useChatStore } from '@/renderer/stores/chat'

const errorSpy = vi.hoisted(() => vi.fn())
const warnThrottledSpy = vi.hoisted(() => vi.fn())
const runCommandMock = vi.hoisted(() => vi.fn())

// discrete 模块 import 即挂载 naive-ui DOM 容器（node 环境不可用）：整体 mock；
// 主进程命令面经 window.inkmind.agent.runCommand 触达，断言锚定 hoisted mock
vi.mock('@/renderer/composables/discrete', () => ({
  discreteMessage: { error: errorSpy },
  discreteWarnThrottled: warnThrottledSpy,
}))

import { runBuiltinCommand } from '@/renderer/composables/useBuiltinCommand'

/** 会话 store 契约（与生产同口径：useBuiltinCommand 形参即 store 实例）；
 *  桩只提供本函数消费的成员：会话标识、互斥占用/释放、转录插入 */
type ChatStore = ReturnType<typeof useChatStore>

const SESSION_ID = 'session-1'

let chatStore: ChatStore
let appendCommandTranscript: Mock
let beginCommand: Mock
let endCommand: Mock

beforeEach(() => {
  errorSpy.mockReset()
  warnThrottledSpy.mockReset()
  runCommandMock.mockReset()
  ;(globalThis as Record<string, unknown>).window = {
    inkmind: { agent: { runCommand: runCommandMock } },
  }
  appendCommandTranscript = vi.fn()
  // 真实 store 的 beginCommand/endCommand 语义桩：互斥标志 + 首调占用成功
  let commandInFlight = false
  beginCommand = vi.fn(() => {
    if (commandInFlight) return false
    commandInFlight = true
    return true
  })
  endCommand = vi.fn(() => { commandInFlight = false })
  chatStore = {
    sessionId: SESSION_ID,
    appendCommandTranscript,
    beginCommand,
    endCommand,
  } as unknown as ChatStore
})

afterEach(() => {
  delete (globalThis as Record<string, unknown>).window
})

describe('runBuiltinCommand', () => {
  it('互斥占用失败（会话已在流式或命令在途）：同键节流提示并拒绝，不触达命令面', async () => {
    beginCommand.mockReturnValue(false)

    const accepted = await runBuiltinCommand(chatStore, '/compact', 'compact')

    expect(accepted).toBe(false)
    expect(warnThrottledSpy).toHaveBeenCalledWith('chat-busy', expect.any(String))
    expect(runCommandMock).not.toHaveBeenCalled()
    expect(appendCommandTranscript).not.toHaveBeenCalled()
    // 占用失败不得释放他人的互斥（endCommand 只在占用成功后调用）
    expect(endCommand).not.toHaveBeenCalled()
  })

  it('成功：以会话标识与命令原文触达命令面，输出经转录消息插入消息流', async () => {
    runCommandMock.mockResolvedValue({ success: true, output: '已压缩 12 条历史' })

    const accepted = await runBuiltinCommand(chatStore, '/compact 保留最近', 'compact', '保留最近')

    expect(accepted).toBe(true)
    expect(beginCommand).toHaveBeenCalledTimes(1)
    expect(runCommandMock).toHaveBeenCalledWith({ sessionId: SESSION_ID, command: 'compact', input: '保留最近' })
    expect(appendCommandTranscript).toHaveBeenCalledWith('/compact 保留最近', '已压缩 12 条历史')
    expect(errorSpy).not.toHaveBeenCalled()
    // 成功路径同样释放互斥：否则同会话后续普通发送与命令被永久锁死
    expect(endCommand).toHaveBeenCalledTimes(1)
  })

  it('会话临时模型与档位随命令透传（命令临时会话不退回持久绑定）', async () => {
    runCommandMock.mockResolvedValue({ success: true, output: '已压缩' })
    chatStore = {
      ...chatStore,
      sessionModelId: 'mock:model-b',
      sessionThinkingLevel: 'high',
    } as unknown as ChatStore

    const accepted = await runBuiltinCommand(chatStore, '/compact', 'compact')

    expect(accepted).toBe(true)
    expect(runCommandMock).toHaveBeenCalledWith({
      sessionId: SESSION_ID,
      command: 'compact',
      input: undefined,
      modelId: 'mock:model-b',
      thinkingLevel: 'high',
    })
  })

  it('成功但输出为空：回退「命令 /x 已执行」转录文案', async () => {
    runCommandMock.mockResolvedValue({ success: true, output: '' })

    const accepted = await runBuiltinCommand(chatStore, '/compact', 'compact')

    expect(accepted).toBe(true)
    expect(appendCommandTranscript).toHaveBeenCalledWith('/compact', '命令 /compact 已执行')
    expect(endCommand).toHaveBeenCalledTimes(1)
  })

  it('失败且带 error：弹错误原文并返回 false', async () => {
    runCommandMock.mockResolvedValue({ success: false, error: '没有可压缩的历史消息' })

    const accepted = await runBuiltinCommand(chatStore, '/compact', 'compact')

    expect(accepted).toBe(false)
    expect(errorSpy).toHaveBeenCalledWith('没有可压缩的历史消息')
    expect(appendCommandTranscript).not.toHaveBeenCalled()
    expect(endCommand).toHaveBeenCalledTimes(1)
  })

  it('失败且无 error：回退「命令 /x 执行失败」文案', async () => {
    runCommandMock.mockResolvedValue({ success: false })

    const accepted = await runBuiltinCommand(chatStore, '/compact', 'compact')

    expect(accepted).toBe(false)
    expect(errorSpy).toHaveBeenCalledWith('命令 /compact 执行失败')
  })

  it('命令面抛异常：归一为中文错误详情弹 toast 并返回 false，不向调用方抛错', async () => {
    runCommandMock.mockRejectedValue(new Error('IPC 调用超时'))

    const accepted = await runBuiltinCommand(chatStore, '/compact', 'compact')

    expect(accepted).toBe(false)
    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(errorSpy.mock.calls[0]![0]).toContain('IPC 调用超时')
    expect(appendCommandTranscript).not.toHaveBeenCalled()
    // 异常路径经 finally 释放互斥
    expect(endCommand).toHaveBeenCalledTimes(1)
  })

  it('命令在途期间二次执行：互斥拒绝（首条命令未结算前不并发触达命令面）', async () => {
    const gate = Promise.withResolvers<{ success: boolean; output: string }>()
    runCommandMock.mockReturnValue(gate.promise)

    const first = runBuiltinCommand(chatStore, '/compact', 'compact')
    // 首条命令在 await 期间仍占用互斥（真实 store 的 commandInFlight 语义）
    const second = await runBuiltinCommand(chatStore, '/compact', 'compact')

    expect(second).toBe(false)
    expect(runCommandMock).toHaveBeenCalledTimes(1)
    expect(warnThrottledSpy).toHaveBeenCalledTimes(1)

    gate.resolve({ success: true, output: '已压缩' })
    expect(await first).toBe(true)
    expect(runCommandMock).toHaveBeenCalledTimes(1)
  })
})
