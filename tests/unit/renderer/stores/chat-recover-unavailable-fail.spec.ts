/**
 * chat store：恢复的历史条目指向已删除/不可用代理时，clearSession 拒绝不阻断本地恢复。
 * 旧持久会话清理失败只留痕（console.warn），会话仍轮换、消息清空、代理回落默认。
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock, type MockInstance } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useChatStore } from '../../../../src/renderer/stores/chat'
import { C } from '../../../../src/shared/app-config'
import type { AgentMeta } from '../../../../src/shared/types/agent'
import type { ChatMessage } from '../../../../src/shared/types'

vi.mock('../../../../src/renderer/composables/discrete', () => ({
  discreteMessage: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn() },
  discreteWarnThrottled: vi.fn(),
}))

const SESSION_PREFIX = C().storageKeys.chatSessionPrefix
const GENERAL_ID = C().agents.novelGeneralId

function makeAgent(agentId: AgentMeta['agentId']): AgentMeta {
  return { agentId, label: agentId, directory: null, trigger: 'manual', kind: 'builtin', domain: 'novel' }
}

interface StorageStub {
  map: Map<string, string>
  getItem: Mock<(key: string) => string | null>
  setItem: Mock<(key: string, value: string) => void>
  removeItem: Mock<(key: string) => void>
}

function createStorageStub(): StorageStub {
  const map = new Map<string, string>()
  return {
    map,
    getItem: vi.fn((key: string) => map.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { map.set(key, String(value)) }),
    removeItem: vi.fn((key: string) => { map.delete(key) }),
  }
}

function stubInkmind(agentOverrides: Record<string, unknown> = {}) {
  const inkmind = {
    agent: {
      list: vi.fn().mockResolvedValue({ agents: [makeAgent(GENERAL_ID)] }),
      chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 't1' }),
      abort: vi.fn().mockResolvedValue({ aborted: true }),
      newSession: vi.fn().mockResolvedValue({ rotated: true }),
      switch: vi.fn().mockResolvedValue({ switched: true }),
      clearSession: vi.fn().mockRejectedValue(new Error('销毁通道断开')),
      effectiveModel: vi.fn().mockResolvedValue({ model: null }),
      ...agentOverrides,
    },
    settings: {
      modelList: vi.fn().mockResolvedValue({ models: [] }),
      providerList: vi.fn().mockResolvedValue([]),
    },
    skills: { forAgent: vi.fn().mockResolvedValue({ skills: [] }) },
    writing: { onBatchProgress: vi.fn(() => () => {}) },
  }
  vi.stubGlobal('window', { inkmind })
  return inkmind
}

let storage: StorageStub
let warnSpy: MockInstance

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  storage = createStorageStub()
  vi.stubGlobal('localStorage', storage)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('chat store — 恢复不可用代理的清理失败降级', () => {
  it('clearSession 拒绝：留痕 warn，仍轮换会话、清空消息并回落默认代理', async () => {
    const oldSid = 'sid-gone-clear-fail'
    const now = new Date().toISOString()
    const oldMessage: ChatMessage = {
      id: 'm-old',
      role: 'user',
      content: '旧问题',
      timestamp: now,
      streamState: 'done',
    }
    storage.map.set(`${SESSION_PREFIX}novel-cf`, oldSid)
    storage.map.set(`${SESSION_PREFIX}novel-cf:history:${oldSid}`, JSON.stringify({ version: 1, messages: [oldMessage] }))
    storage.map.set(`${SESSION_PREFIX}novel-cf:history-index`, JSON.stringify([{
      sessionId: oldSid,
      agentId: 'removed-agent',
      agentLabel: '已删除代理',
      title: '旧问题',
      createdAt: now,
      updatedAt: now,
      messageCount: 1,
    }]))
    const failure = new Error('销毁通道断开')
    const inkmind = stubInkmind({
      clearSession: vi.fn().mockRejectedValue(failure),
      list: vi.fn().mockResolvedValue({ agents: [makeAgent(GENERAL_ID)] }),
    })
    const store = useChatStore()

    store.setNovelId('novel-cf')
    expect(store.messages).toHaveLength(1)

    await store.loadAgents()

    expect(inkmind.agent.clearSession).toHaveBeenCalledWith({ sessionId: oldSid })
    expect(store.sessionId).not.toBe(oldSid)
    expect(store.messages).toEqual([])
    expect(store.currentAgent?.agentId).toBe(GENERAL_ID)
    const logged = warnSpy.mock.calls
      .map(call => call.map(arg => (arg instanceof Error ? arg.message : String(arg))).join(' '))
      .join('\n')
    expect(logged).toContain('[chat] 恢复代理身份时清理旧会话失败:')
    expect(logged).toContain(oldSid)
    expect(logged).toContain('销毁通道断开')
  })
})
