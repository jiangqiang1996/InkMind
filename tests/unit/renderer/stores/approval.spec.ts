/**
 * 审批 store：模式读取/切换、在途请求路由过滤、作答与终态收口、跨窗口广播刷新。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useApprovalStore } from '@/renderer/stores/approval'

const discreteMocks = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }))
vi.mock('../../../../src/renderer/composables/discrete', () => ({
  discreteMessage: { error: discreteMocks.error, info: vi.fn(), success: discreteMocks.success, warning: vi.fn() },
  discreteWarnThrottled: vi.fn(),
}))
import type { ApprovalAskedPayload } from '@shared/types/approval'
import { C } from '@shared/app-config'

type Listener = (payload: unknown) => void

interface ApprovalApi {
  get: ReturnType<typeof vi.fn>
  set: ReturnType<typeof vi.fn>
  onAsked: ReturnType<typeof vi.fn>
  onSettled: ReturnType<typeof vi.fn>
  respond: ReturnType<typeof vi.fn>
}

function installWindow(options: { withApi?: boolean; hash?: string } = {}): {
  api: ApprovalApi
  emitAsked: (payload: ApprovalAskedPayload) => void
  emitSettled: (payload: { requestId: string; reason: 'answered' | 'cancelled' }) => void
  emitConfig: (payload: { kind: string }) => void
} {
  const asked: Listener[] = []
  const settled: Listener[] = []
  const config: Listener[] = []
  const api: ApprovalApi = {
    get: vi.fn().mockResolvedValue({ mode: 'read-only' }),
    set: vi.fn().mockResolvedValue({ success: true, mode: 'read-only' }),
    onAsked: vi.fn((listener: Listener) => {
      asked.push(listener)
      return vi.fn(() => { const index = asked.indexOf(listener); if (index >= 0) asked.splice(index, 1) })
    }),
    onSettled: vi.fn((listener: Listener) => {
      settled.push(listener)
      return vi.fn(() => { const index = settled.indexOf(listener); if (index >= 0) settled.splice(index, 1) })
    }),
    respond: vi.fn().mockResolvedValue({ success: true }),
  }
  vi.stubGlobal('window', {
    location: { hash: options.hash ?? '#/novel/nv-1' },
    inkmind: {
      ...(options.withApi === false ? {} : { approval: api }),
      settings: {
        onRendererConfigChanged: vi.fn((listener: Listener) => {
          config.push(listener)
          return () => { const index = config.indexOf(listener); if (index >= 0) config.splice(index, 1) }
        }),
      },
    },
  })
  return {
    api,
    emitAsked: payload => { for (const listener of asked) listener(payload) },
    emitSettled: payload => { for (const listener of settled) listener(payload) },
    emitConfig: payload => { for (const listener of config) listener(payload) },
  }
}

function payload(overrides: Partial<ApprovalAskedPayload> = {}): ApprovalAskedPayload {
  return {
    requestId: 'req-1',
    taskId: 't-1',
    agentId: 'novel-writer',
    hostSurface: 'novel',
    ownerNovelId: 'nv-1',
    toolName: 'write',
    reason: '写文件',
    displayReason: '「写入文件」会修改数据，需要你的批准。',
    ...overrides,
  }
}

describe('approval store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('init 读取模式并订阅审批事件；同面请求入队，异面请求丢弃', async () => {
    const host = installWindow()
    const store = useApprovalStore()
    store.init()
    await vi.waitFor(() => expect(store.mode).toBe('read-only'))
    host.emitAsked(payload())
    host.emitAsked(payload({ requestId: 'req-2', hostSurface: 'list' }))
    expect(store.pending.map(item => item.requestId)).toEqual(['req-1'])
    // 重复推送去重
    host.emitAsked(payload())
    expect(store.pending).toHaveLength(1)
  })

  it('setMode 成功落库；失败回滚并返回 false', async () => {
    const host = installWindow()
    const store = useApprovalStore()
    store.init()
    await vi.waitFor(() => expect(store.mode).toBe('read-only'))
    expect(await store.setMode('auto')).toBe(true)
    expect(host.api.set).toHaveBeenCalledWith({ mode: 'auto' })
    expect(store.mode).toBe('auto')
    // 同值早退不重复保存
    host.api.set.mockClear()
    expect(await store.setMode('auto')).toBe(true)
    expect(host.api.set).not.toHaveBeenCalled()
    host.api.set.mockRejectedValueOnce(new Error('保存失败'))
    expect(await store.setMode('read-only')).toBe(false)
    expect(store.mode).toBe('auto')
  })

  it('setMode 按三种模式显示对应成功提示', async () => {
    const host = installWindow()
    const store = useApprovalStore()
    store.init()
    await vi.waitFor(() => expect(store.mode).toBe('read-only'))

    expect(await store.setMode('auto')).toBe(true)
    expect(discreteMocks.success).toHaveBeenLastCalledWith(C().approval.ui.appliedAuto)
    expect(await store.setMode('danger-full-access')).toBe(true)
    expect(host.api.set).toHaveBeenLastCalledWith({ mode: 'danger-full-access' })
    expect(store.mode).toBe('danger-full-access')
    expect(discreteMocks.success).toHaveBeenLastCalledWith(C().approval.ui.appliedFullAccess)
    expect(await store.setMode('read-only')).toBe(true)
    expect(discreteMocks.success).toHaveBeenLastCalledWith(C().approval.ui.appliedReadOnly)
  })

  it('respond 成功移除请求；失败保留并解除忙碌', async () => {
    const host = installWindow()
    const store = useApprovalStore()
    store.init()
    await vi.waitFor(() => expect(store.mode).toBe('read-only'))
    host.emitAsked(payload())
    expect(await store.respond('req-1', 'allow')).toBe(true)
    expect(host.api.respond).toHaveBeenCalledWith({ requestId: 'req-1', decision: 'allow' })
    expect(store.pending).toHaveLength(0)
    expect(store.busyIds.size).toBe(0)

    host.emitAsked(payload({ requestId: 'req-2' }))
    host.api.respond.mockResolvedValueOnce({ success: false })
    expect(await store.respond('req-2', 'reject')).toBe(false)
    expect(store.pending.map(item => item.requestId)).toEqual(['req-2'])
    expect(store.busyIds.size).toBe(0)
  })

  it('respond 抛错按失败处理并解除忙碌；同一请求在途不重复提交', async () => {
    const host = installWindow()
    const store = useApprovalStore()
    store.init()
    await vi.waitFor(() => expect(store.mode).toBe('read-only'))
    host.emitAsked(payload({ requestId: 'req-3' }))
    let release!: (value: unknown) => void
    host.api.respond.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    const first = store.respond('req-3', 'allow')
    expect(store.busyIds.has('req-3')).toBe(true)
    expect(await store.respond('req-3', 'reject')).toBe(false)
    release({ success: true })
    expect(await first).toBe(true)
    expect(store.pending).toHaveLength(0)
    // IPC 拒绝：按失败返回并解锁，卡片保留
    host.emitAsked(payload({ requestId: 'req-3b' }))
    host.api.respond.mockRejectedValueOnce(new Error('IPC 失败'))
    expect(await store.respond('req-3b', 'allow')).toBe(false)
    expect(store.pending.map(item => item.requestId)).toEqual(['req-3b'])
    expect(store.busyIds.size).toBe(0)
  })

  it('事件订阅抛错时 init 回滚且不抛错，可重新初始化', async () => {
    const host = installWindow()
    host.api.onAsked.mockImplementationOnce(() => { throw new Error('订阅失败') })
    const store = useApprovalStore()
    expect(() => store.init()).not.toThrow()
    // 回滚后再次 init 会重新订阅（本次失败不留下半套订阅）
    store.init()
    host.emitAsked(payload({ requestId: 'req-init' }))
    expect(store.pending.map(item => item.requestId)).toEqual(['req-init'])
  })

  it('第二个订阅失败时退订第一个订阅，重新 init 不残留旧监听', async () => {
    const host = installWindow()
    host.api.onSettled.mockImplementationOnce(() => { throw new Error('终态订阅失败') })
    const store = useApprovalStore()
    expect(() => store.init()).not.toThrow()
    const unsubscribeAsked = host.api.onAsked.mock.results[0].value as ReturnType<typeof vi.fn>
    expect(unsubscribeAsked).toHaveBeenCalledOnce()
    host.emitAsked(payload({ requestId: 'req-rollback' }))
    expect(store.pending).toHaveLength(0)
    store.init()
    host.emitAsked(payload({ requestId: 'req-retry' }))
    expect(store.pending.map(item => item.requestId)).toEqual(['req-retry'])
  })

  it('终态事件移除请求；配置广播 approvalMode 时重读模式', async () => {
    const host = installWindow()
    const store = useApprovalStore()
    store.init()
    await vi.waitFor(() => expect(store.mode).toBe('read-only'))
    host.emitAsked(payload({ requestId: 'req-4' }))
    host.emitSettled({ requestId: 'req-4', reason: 'cancelled' })
    expect(store.pending).toHaveLength(0)
    host.api.get.mockResolvedValueOnce({ mode: 'auto' })
    host.emitConfig({ kind: 'approvalMode' })
    await vi.waitFor(() => expect(store.mode).toBe('auto'))
    // 其它 kind 不触发重读
    const calls = host.api.get.mock.calls.length
    host.emitConfig({ kind: 'skillBindings' })
    expect(host.api.get).toHaveBeenCalledTimes(calls)
  })

  it('读取模式失败按出厂缺省保留；无审批 API 时 init 不抛错', async () => {
    const host = installWindow()
    host.api.get.mockRejectedValueOnce(new Error('读取失败'))
    const store = useApprovalStore()
    store.init()
    await vi.waitFor(() => expect(host.api.get).toHaveBeenCalled())
    expect(store.mode).toBe(C().approval.defaultMode)

    vi.unstubAllGlobals()
    installWindow({ withApi: false })
    setActivePinia(createPinia())
    const bare = useApprovalStore()
    expect(() => bare.init()).not.toThrow()
    expect(bare.pending).toHaveLength(0)
  })

  it('dispose 退订后再 init 可重新订阅', async () => {
    const host = installWindow()
    const store = useApprovalStore()
    store.init()
    await vi.waitFor(() => expect(store.mode).toBe('read-only'))
    store.dispose()
    host.emitAsked(payload({ requestId: 'req-5' }))
    expect(store.pending).toHaveLength(0)
    store.init()
    host.emitAsked(payload({ requestId: 'req-6' }))
    expect(store.pending.map(item => item.requestId)).toEqual(['req-6'])
  })
})
