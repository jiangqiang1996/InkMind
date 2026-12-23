// @vitest-environment jsdom
/**
 * useAgentEvents 组件生命周期集成测试（jsdom）
 * 覆盖：在组件 setup 内调用时经 onUnmounted 绑定 stop——组件卸载即自动清理全部 IPC 订阅；
 * 以及工具实例计数（noteToolEnd 同名工具并发实例的递减/删除语义）。
 * 非 setup 调用的分支（不绑定 onUnmounted）由主 spec useAgentEvents.spec.ts 覆盖。
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { createApp, defineComponent, h, nextTick } from 'vue'
import { useAgentEvents } from '@/renderer/composables/useAgentEvents'
import type { AgentEventBridge, WorkspaceAgentEventHandlers } from '@/renderer/composables/useAgentEvents'

/** Remover function returned by each IPC subscription */
type Remover = () => void

/** 桩形状与主 spec useAgentEvents.spec.ts 同款：显式函数签名，实际值由 vi.fn 提供 */
interface InkmindStub {
  removers: Remover[]
  agent: Record<string, Mock<(cb: (payload: unknown) => void) => Remover>>
  editor: { onTreeChanged: Mock<(cb: (payload: unknown) => void) => Remover> }
}

const AGENT_CHANNELS = [
  'onTextDelta', 'onReasoning', 'onToolEvent', 'onDone', 'onError',
  'onContextUsage', 'onFileChange',
  'onSubSessionEvent', 'onCompaction',
] as const

function createHandlers(): WorkspaceAgentEventHandlers {
  return {
    onTreeChanged: vi.fn(),
    onTextDelta: vi.fn(),
    onReasoning: vi.fn(),
    onToolEvent: vi.fn(),
    onDone: vi.fn(),
    onError: vi.fn(),
    onContextUsage: vi.fn(),
    onFileChange: vi.fn(),
    onSubSessionEvent: vi.fn(),
    onCompaction: vi.fn(),
    onPendingDelivered: vi.fn(),
    onPendingCancelled: vi.fn(),
    onSessionPruned: vi.fn(),
  }
}

function installInkmindStub(): InkmindStub {
  const removers: Remover[] = []
  // MockInstance 类型来自 vitest；subscribe 工厂在全部通道间复用，保持行为一致
  const subscribe = (): Mock<(cb: (payload: unknown) => void) => Remover> =>
    vi.fn((_cb: (payload: unknown) => void) => {
      const remover = vi.fn(() => {})
      removers.push(remover)
      return remover
    })
  const agent: Record<string, Mock<(cb: (payload: unknown) => void) => Remover>> = {}
  for (const name of AGENT_CHANNELS) agent[name] = subscribe()
  const editor = { onTreeChanged: subscribe() }
  // jsdom 下 window 即 globalThis：stubGlobal('inkmind') 等价于 window.inkmind 注入
  vi.stubGlobal('inkmind', { agent, editor })
  return { removers, agent, editor }
}

describe('useAgentEvents 组件生命周期', () => {
  let stub: InkmindStub

  beforeEach(() => {
    stub = installInkmindStub()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('setup 内调用：组件卸载时经 onUnmounted 自动 stop，全部订阅被清理', async () => {
    let bridge: AgentEventBridge | undefined
    const Child = defineComponent({
      setup() {
        bridge = useAgentEvents(createHandlers())
        return () => h('div')
      },
    })
    const container = document.createElement('div')
    const app = createApp(Child)
    app.mount(container)
    await nextTick()
    // setup 中 getCurrentInstance() 为真值 → onUnmounted(stop) 已绑定
    bridge!.start()
    expect(stub.removers).toHaveLength(AGENT_CHANNELS.length + 1)
    // 播种进度：卸载触发的 stop 须一并归零（与手动 stop 同一契约）
    bridge!.aiProgress.chars = 77
    bridge!.aiProgress.currentTool = 'read'

    app.unmount()
    await nextTick()

    for (const remover of stub.removers) {
      expect(remover).toHaveBeenCalledTimes(1)
    }
    expect(bridge!.aiProgress.chars).toBe(0)
    expect(bridge!.aiProgress.tools).toBe(0)
    expect(bridge!.aiProgress.currentTool).toBe('')
  })

  it('卸载触发的 stop 幂等：卸载后手动 stop 不二次调用 remover', async () => {
    let bridge: AgentEventBridge | undefined
    const Child = defineComponent({
      setup() {
        bridge = useAgentEvents(createHandlers())
        return () => h('div')
      },
    })
    const container = document.createElement('div')
    const app = createApp(Child)
    app.mount(container)
    await nextTick()
    bridge!.start()

    app.unmount()
    await nextTick()
    // 卸载已清理（splice 掏空 removers）：再手动 stop 不得重复调用
    bridge!.stop()
    for (const remover of stub.removers) {
      expect(remover).toHaveBeenCalledTimes(1)
    }
  })
})

describe('useAgentEvents 工具实例计数', () => {
  it('noteToolEnd 按实例递减：同名工具仍有在途实例时保留条目，归零才删除并回退当前工具', () => {
    const bridge = useAgentEvents(createHandlers())

    // 结束从未开始的工具：计数回退 0，不写负计数、不影响工具数与当前工具
    bridge.noteToolEnd('从未开始')
    expect(bridge.aiProgress.tools).toBe(0)
    expect(bridge.aiProgress.currentTool).toBe('')

    bridge.noteToolStart('read')
    bridge.noteToolStart('write')
    bridge.noteToolStart('read')
    expect(bridge.aiProgress.tools).toBe(3)
    expect(bridge.aiProgress.currentTool).toBe('read')

    // read 计数 2→1：同名实例仍在途，当前工具回退到最近在途的 write
    bridge.noteToolEnd('read')
    expect(bridge.aiProgress.currentTool).toBe('write')

    // 结束 write 后 read 条目仍在（计数未归零时不删除）→ 当前工具回到 read
    bridge.noteToolEnd('write')
    expect(bridge.aiProgress.currentTool).toBe('read')

    // read 计数归零：条目删除，无在途工具
    bridge.noteToolEnd('read')
    expect(bridge.aiProgress.currentTool).toBe('')
  })
})
