/**
 * floatingAssistant bindToTab 世代失效回归：
 * - 新绑定使旧世代失效时，旧 Promise 立即收口（即使旧 resolveByPath 永不返回）且不覆盖新绑定；
 * - 状态重置（newSession）期间落定的解析仍推进 resolvedGeneration，发送不被永久拦截；
 * - resolveByPath 同步抛错走兜底并留痕。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useFloatingAssistantStore } from '@/renderer/stores/floatingAssistant'
import { C } from '@/shared/app-config'

vi.mock('@/renderer/composables/discrete', () => ({
  discreteMessage: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn() },
  discreteWarnThrottled: vi.fn(),
}))

const PATH_A = '正文/第一章.txt'
const PATH_B = '正文/第二章.txt'

function setupEnv(resolveByPath: ReturnType<typeof vi.fn>) {
  const agent = {
    chat: vi.fn().mockResolvedValue({ taskId: 'task-1' }),
    abort: vi.fn().mockResolvedValue({ aborted: true }),
    resolveByPath,
    clearSession: vi.fn().mockResolvedValue({ discarded: [] }),
    effectiveModel: vi.fn().mockResolvedValue({ model: null }),
    updatePending: vi.fn().mockResolvedValue({ updated: true }),
  }
  vi.stubGlobal('window', {
    inkmind: {
      agent,
      skills: { forAgent: vi.fn().mockResolvedValue({ skills: [] }) },
    },
  })
  return agent
}

describe('floatingAssistant store — bindToTab 世代失效', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('新绑定使旧世代失效：旧 Promise 立即 resolve，迟到结果不覆盖新绑定', async () => {
    const stale = Promise.withResolvers<{ agentId: string | null; matchedPrefix: string | null }>()
    const agent = setupEnv(vi.fn()
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce({ agentId: 'novel-writer', matchedPrefix: '正文/' }))
    const store = useFloatingAssistantStore()

    const first = store.bindToTab(PATH_A)
    const second = store.bindToTab(PATH_B)
    // 旧 resolveByPath 尚未返回：取消信号必须让旧 Promise 立即收口，而不是永久悬挂
    await expect(first).resolves.toBeUndefined()
    await second
    expect(store.boundPath).toBe(PATH_B)
    expect(store.boundAgent?.agentId).toBe('novel-writer')

    stale.resolve({ agentId: C().agents.novelGeneralId, matchedPrefix: null })
    await Promise.resolve()
    expect(store.boundAgent?.agentId).toBe('novel-writer')
    expect(agent.resolveByPath).toHaveBeenCalledTimes(2)
  })

  it('解析期间会话重置后落定：仍推进 resolvedGeneration，发送不再被永久拦截', async () => {
    const gate = Promise.withResolvers<{ agentId: string; matchedPrefix: string }>()
    const agent = setupEnv(vi.fn().mockReturnValue(gate.promise))
    const store = useFloatingAssistantStore()

    const binding = store.bindToTab(PATH_A)
    await store.newSession()
    gate.resolve({ agentId: 'novel-writer', matchedPrefix: '正文/' })
    await binding

    expect(store.boundAgent?.agentId).toBe('novel-writer')
    expect(await store.send('继续')).toBe(true)
    expect(agent.chat).toHaveBeenCalledWith(expect.objectContaining({ sourcePath: PATH_A, agentId: 'novel-writer' }))
  })

  it('resolveByPath 同步抛错：兜底通用代理并留痕', async () => {
    setupEnv(vi.fn(() => { throw new Error('同步通道故障') }))
    const store = useFloatingAssistantStore()

    await store.bindToTab(PATH_A)
    expect(store.boundAgent).toMatchObject({ agentId: C().agents.novelGeneralId, locked: false })
    expect(console.warn).toHaveBeenCalledWith(
      '[floatingAssistant] 目录映射解析失败，已兜底通用代理:',
      '同步通道故障',
    )
  })
})
