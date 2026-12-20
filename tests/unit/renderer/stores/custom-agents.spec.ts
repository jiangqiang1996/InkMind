/**
 * custom-agents store 单测（src/renderer/stores/custom-agents.ts 镜像）
 *
 * 面板 store 的清单加载 / 保存 / 删除三动作与错误槽：
 * - 清单通道 { success:false } 不得被呈现为空清单（工作空间未就绪必须可见地报错）
 * - 保存与删除的失败原因回落中文文案、异常归一 describeThrown、busy 守卫拒重入
 * - 新建与重命名经 originalId 区分载荷；成功后才刷新清单
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useCustomAgentsStore } from '@/renderer/stores/custom-agents'
import { C } from '@/shared/app-config'
import type { CustomAgentDraft, CustomAgentRecord } from '@shared/types/plan-features'

function makeRecord(overrides: Partial<CustomAgentRecord> = {}): CustomAgentRecord {
  return {
    id: 'my-agent',
    name: '我的代理',
    description: '',
    instructions: '按设定写作',
    tools: [],
    skills: [],
    model: { id: null },
    scope: 'novel',
    domain: 'novel',
    metadata: { createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
    ...overrides,
  }
}

function makeDraft(overrides: Partial<CustomAgentDraft> = {}): CustomAgentDraft {
  return { id: 'my-agent', name: '我的代理', instructions: '按设定写作', ...overrides }
}

/** window.inkmind.customAgents 桩：默认成功空响应，用例内按需覆写 */
function setupInkmindMock(overrides: Record<string, unknown> = {}) {
  const customAgents = {
    list: vi.fn().mockResolvedValue({ success: true, agents: [] }),
    save: vi.fn().mockResolvedValue({ success: true }),
    delete: vi.fn().mockResolvedValue({ success: true }),
    ...overrides,
  }
  vi.stubGlobal('window', { inkmind: { customAgents } })
  return customAgents
}

describe('custom-agents store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  describe('清单加载', () => {
    it('加载成功：清单写入且 state 置 loaded', async () => {
      const record = makeRecord()
      setupInkmindMock({ list: vi.fn().mockResolvedValue({ success: true, agents: [record] }) })
      const store = useCustomAgentsStore()

      await store.load()

      expect(store.agents).toEqual([record])
      expect(store.state).toBe('loaded')
      expect(store.error).toBe('')
    })

    it('清单通道 success:false：state 置 error 并透出主进程原因（不得呈现为空清单）', async () => {
      setupInkmindMock({ list: vi.fn().mockResolvedValue({ success: false, agents: [], reason: '工作空间未就绪' }) })
      const store = useCustomAgentsStore()

      await store.load()

      expect(store.state).toBe('error')
      expect(store.error).toBe('工作空间未就绪')
    })

    it('清单通道 success:false 且无原因：回落中文兜底文案', async () => {
      setupInkmindMock({ list: vi.fn().mockResolvedValue({ success: false, agents: [] }) })
      const store = useCustomAgentsStore()

      await store.load()

      expect(store.state).toBe('error')
      expect(store.error).toBe('加载自定义代理失败')
    })

    it('IPC 抛错：state 置 error 且原因归一为可读文案', async () => {
      setupInkmindMock({ list: vi.fn().mockRejectedValue(new Error('通道异常')) })
      const store = useCustomAgentsStore()

      await store.load()

      expect(store.state).toBe('error')
      expect(store.error).toBe('通道异常')
      expect(console.error).toHaveBeenCalled()
    })

    it('agents 非数组（IPC 契约漂移）：降级为空清单并置 loaded', async () => {
      setupInkmindMock({ list: vi.fn().mockResolvedValue({ success: true, agents: null }) })
      const store = useCustomAgentsStore()

      await store.load()

      expect(store.agents).toEqual([])
      expect(store.state).toBe('loaded')
    })

    it('并发加载：迟到的旧响应被丢弃，不覆盖后发请求的清单', async () => {
      const first = Promise.withResolvers<{ success: boolean; agents: CustomAgentRecord[] }>()
      const second = Promise.withResolvers<{ success: boolean; agents: CustomAgentRecord[] }>()
      const list = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      setupInkmindMock({ list })
      const store = useCustomAgentsStore()

      const p1 = store.load()
      const p2 = store.load()
      second.resolve({ success: true, agents: [makeRecord({ id: 'fresh' })] })
      await p2
      first.resolve({ success: true, agents: [makeRecord({ id: 'stale' })] })
      await p1

      expect(store.agents.map(agent => agent.id)).toEqual(['fresh'])
      expect(store.state).toBe('loaded')
    })

    it('并发加载：迟到的旧失败被丢弃，不把面板打回错误态', async () => {
      const first = Promise.withResolvers<{ success: boolean; agents: CustomAgentRecord[] }>()
      const second = Promise.withResolvers<{ success: boolean; agents: CustomAgentRecord[] }>()
      const list = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      setupInkmindMock({ list })
      const store = useCustomAgentsStore()

      const p1 = store.load()
      const p2 = store.load()
      second.resolve({ success: true, agents: [makeRecord({ id: 'fresh' })] })
      await p2
      first.reject(new Error('迟到的通道异常'))
      await p1

      // 过期失败静默丢弃：后发请求已成功落地，清单与状态均不受污染
      expect(store.agents.map(agent => agent.id)).toEqual(['fresh'])
      expect(store.state).toBe('loaded')
      expect(store.error).toBe('')
      expect(console.error).not.toHaveBeenCalled()
    })

    it('IPC 抛错：写文件日志留痕；日志桥自身拒绝时不产生未处理 rejection', async () => {
      const logWrite = vi.fn().mockRejectedValue(new Error('日志落盘失败'))
      setupInkmindMock({ list: vi.fn().mockRejectedValue(new Error('通道异常')) })
      // 只替换日志桥：清单 IPC 通道保持既有桩
      const stub = (globalThis as Record<string, unknown>).window as { inkmind: { log: unknown } }
      stub.inkmind.log = { write: logWrite }
      const store = useCustomAgentsStore()

      await store.load()

      expect(store.state).toBe('error')
      expect(store.error).toBe('通道异常')
      // 留痕调用已发生（控制台不落盘时也能凭日志文件定位清单加载失败）
      expect(logWrite).toHaveBeenCalledWith('error', '加载自定义代理失败: 通道异常', 'custom-agents-store')
      await Promise.resolve()
    })
  })

  describe('保存', () => {
    it('新建：载荷不带 originalId，成功后刷新清单并返回 null', async () => {
      const record = makeRecord()
      const mock = setupInkmindMock({ list: vi.fn().mockResolvedValue({ success: true, agents: [record] }) })
      const store = useCustomAgentsStore()
      const draft = makeDraft()

      const reason = await store.save(draft)

      expect(mock.save).toHaveBeenCalledWith({ agent: draft })
      expect(reason).toBeNull()
      expect(store.agents).toEqual([record])
      expect(store.saving).toBe(false)
    })

    it('重命名：originalId 随载荷下发', async () => {
      const mock = setupInkmindMock()
      const store = useCustomAgentsStore()

      await store.save(makeDraft({ id: 'renamed' }), 'my-agent')

      expect(mock.save).toHaveBeenCalledWith({ agent: makeDraft({ id: 'renamed' }), originalId: 'my-agent' })
    })

    it('保存被拒：返回主进程原因且不刷新清单', async () => {
      const mock = setupInkmindMock({
        save: vi.fn().mockResolvedValue({ success: false, reason: '自定义代理 ID 已存在或与内置代理冲突' }),
      })
      const store = useCustomAgentsStore()

      const reason = await store.save(makeDraft())

      expect(reason).toBe('自定义代理 ID 已存在或与内置代理冲突')
      expect(mock.list).not.toHaveBeenCalled()
    })

    it('保存被拒且无原因：回落 invalidInput 文案', async () => {
      setupInkmindMock({ save: vi.fn().mockResolvedValue({ success: false }) })
      const store = useCustomAgentsStore()

      expect(await store.save(makeDraft())).toBe(C().customAgent.messages.invalidInput)
    })

    it('保存抛错：返回归一原因并复位在途标记', async () => {
      setupInkmindMock({ save: vi.fn().mockRejectedValue(new Error('磁盘只读')) })
      const store = useCustomAgentsStore()

      expect(await store.save(makeDraft())).toBe('磁盘只读')
      expect(store.saving).toBe(false)
    })

    it('busy 守卫：在途保存期间二次提交被拒且不再发起 IPC', async () => {
      const d = Promise.withResolvers<{ success: boolean }>()
      const mock = setupInkmindMock({ save: vi.fn().mockReturnValue(d.promise) })
      const store = useCustomAgentsStore()

      const first = store.save(makeDraft())
      expect(store.saving).toBe(true)
      const second = await store.save(makeDraft())

      expect(second).toBe(C().customAgent.messages.busy)
      expect(mock.save).toHaveBeenCalledTimes(1)

      d.resolve({ success: true })
      expect(await first).toBeNull()
      expect(store.saving).toBe(false)
    })
  })

  describe('删除', () => {
    it('删除成功：刷新清单并返回 null', async () => {
      const mock = setupInkmindMock({ list: vi.fn().mockResolvedValue({ success: true, agents: [] }) })
      const store = useCustomAgentsStore()

      expect(await store.remove('my-agent')).toBeNull()

      expect(mock.delete).toHaveBeenCalledWith({ id: 'my-agent' })
      expect(mock.list).toHaveBeenCalled()
    })

    it('删除被拒：返回主进程原因', async () => {
      setupInkmindMock({ delete: vi.fn().mockResolvedValue({ success: false, reason: '系统预设代理不可删除' }) })
      const store = useCustomAgentsStore()

      expect(await store.remove('novel-general')).toBe('系统预设代理不可删除')
    })

    it('删除被拒且无原因：回落 notFound 文案', async () => {
      setupInkmindMock({ delete: vi.fn().mockResolvedValue({ success: false }) })
      const store = useCustomAgentsStore()

      expect(await store.remove('ghost')).toBe(C().customAgent.messages.notFound)
    })

    it('删除抛错：返回归一原因并复位在途标记', async () => {
      setupInkmindMock({ delete: vi.fn().mockRejectedValue(new Error('删除通道异常')) })
      const store = useCustomAgentsStore()

      expect(await store.remove('my-agent')).toBe('删除通道异常')
      expect(store.saving).toBe(false)
    })

    it('busy 守卫：在途删除期间二次删除被拒且不再发起 IPC', async () => {
      const d = Promise.withResolvers<{ success: boolean }>()
      const mock = setupInkmindMock({ delete: vi.fn().mockReturnValue(d.promise) })
      const store = useCustomAgentsStore()

      const first = store.remove('my-agent')
      const second = await store.remove('my-agent')

      expect(second).toBe(C().customAgent.messages.busy)
      expect(mock.delete).toHaveBeenCalledTimes(1)

      d.resolve({ success: true })
      expect(await first).toBeNull()
    })
  })
})
