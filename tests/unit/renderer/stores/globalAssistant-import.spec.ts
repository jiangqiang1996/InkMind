/**
 * globalAssistant store 导入入口测试（弹窗「确定导入」的 store 侧契约）
 *
 * 覆盖：
 * - startImport：空源守卫中文提示且不发送；成功时只调 startImport 一个 IPC（授权登记 + 发起
 *   一轮等价对话都在主进程内完成），并弹一次已交给全局助手的 toast；失败弹错误且不留态
 *
 * 进度与结果不再有独立通道：导入全程是全局助手的一轮对话，用户直接看对话流；
 * 「导入中」的书在列表卡片上标注且不可进入（主进程开窗入口裁决，见 ipc/workspace）。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useGlobalAssistantStore } from '@/renderer/stores/globalAssistant'
import { discreteMessage } from '@/renderer/composables/discrete'
import { C } from '@/shared/app-config'

vi.mock('@/renderer/composables/discrete', () => ({
  discreteMessage: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn() },
  discreteWarnThrottled: vi.fn(),
}))

const GLOBAL_AGENT = C().globalAssistant.agentId

/** 单元测试不挂载真实面板：显式标记事件桥已就绪（startImport 会等这个信号） */
function readyStore() {
  const store = useGlobalAssistantStore()
  store.markPanelReady()
  return store
}

function setupInkmindMock() {
  const globalAssistant = {
    chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'g-1', accepted: true }),
    switchAgent: vi.fn().mockResolvedValue({ agentId: GLOBAL_AGENT, switched: true }),
    listAgents: vi.fn().mockResolvedValue({
      agents: [{ agentId: GLOBAL_AGENT, label: '全局助手', directory: null, trigger: 'manual', kind: 'builtin' }],
    }),
    newSession: vi.fn().mockResolvedValue({ rotated: true }),
    abort: vi.fn().mockResolvedValue({ aborted: true, taskIds: [] }),
    clearSession: vi.fn().mockImplementation(async (data: { sessionId?: string }) => ({ discarded: data.sessionId ? [data.sessionId] : [] })),
    actionList: vi.fn().mockResolvedValue({ actions: [] }),
    actionConfirm: vi.fn().mockResolvedValue({ success: true, action: null }),
    actionDiscard: vi.fn().mockResolvedValue({ discarded: true }),
    startImport: vi.fn().mockResolvedValue({ started: true }),
  }
  const skills = { forAgent: vi.fn().mockResolvedValue({ skills: [] }) }
  const workspace = { pickExternalFiles: vi.fn().mockResolvedValue({ files: [], skipped: [] }) }
  vi.stubGlobal('window', { inkmind: { globalAssistant, skills, workspace } })
  vi.stubGlobal('localStorage', { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn() })
  return { globalAssistant, skills, workspace }
}

describe('globalAssistant store — 导入入口', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  it('startImport：空源中文拒绝且不发送', async () => {
    const mock = setupInkmindMock()
    const store = readyStore()
    expect(await store.startImport([])).toBe(false)
    expect(discreteMessage.warning).toHaveBeenCalledWith(C().novelImport.importDialog.emptyHint)
    expect(mock.globalAssistant.startImport).not.toHaveBeenCalled()
  })

  it('startImport：授权登记 + 导入指令经标准对话入口发出', async () => {
    const mock = setupInkmindMock()
    const store = readyStore()
    await store.loadAgents()

    expect(await store.startImport(['C:\\稿\\散章.txt'])).toBe(true)
    // 授权登记键与随后的对话轮同键（sessionId 有值即带上）
    expect(mock.globalAssistant.startImport).toHaveBeenCalledWith({ sources: ['C:\\稿\\散章.txt'], ...(store.sessionId ? { sessionId: store.sessionId } : {}) })
    // 等价指令走标准对话入口：用户气泡、转录落盘、运行态与插话/排队语义全部复用同一条路径
    const text = C().novelImport.assistantTemplate.replaceAll('{sources}', () => 'C:\\稿\\散章.txt')
    expect(mock.globalAssistant.chat).toHaveBeenCalledWith(expect.objectContaining({ text }))
    expect(store.messages.some(message => message.role === 'user' && message.content.includes('C:\\稿\\散章.txt'))).toBe(true)
    expect(discreteMessage.success).toHaveBeenCalledWith(C().novelImport.importDialog.sentToast)
  })

  it('startImport：面板始终未就绪时按上限超时，返回 false 且不发送对话', async () => {
    vi.useFakeTimers()
    try {
      const mock = setupInkmindMock()
      const store = useGlobalAssistantStore()
      const pending = store.startImport(['C:\\稿\\散章.txt'])
      // 先让授权登记与 awaitPanelReady 的定时器装好，再推进到超时点
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(C().globalAssistant.panelReadyTimeoutMs + 1)
      expect(await pending).toBe(false)
      expect(mock.globalAssistant.startImport).not.toHaveBeenCalled()
      expect(mock.globalAssistant.chat).not.toHaveBeenCalled()
      expect(discreteMessage.error).toHaveBeenCalledWith(C().globalAssistant.panelReadyTimeoutMessage)
    } finally {
      vi.useRealTimers()
    }
  })

  it('startImport：面板事件桥未就绪时先挂起，订阅建立后再发送（避免首帧事件丢失）', async () => {
    const mock = setupInkmindMock()
    const store = useGlobalAssistantStore()
    const pending = store.startImport(['C:\\稿\\散章.txt'])
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(mock.globalAssistant.chat).not.toHaveBeenCalled()

    store.markPanelReady()
    expect(await pending).toBe(true)
    expect(mock.globalAssistant.chat).toHaveBeenCalled()
  })

  it('面板卸载后下一次导入重新等待事件桥（markPanelGone 复位就绪态）', async () => {
    const mock = setupInkmindMock()
    const store = useGlobalAssistantStore()
    store.markPanelReady()
    store.markPanelGone()

    const pending = store.startImport(['C:\\稿\\散章.txt'])
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(mock.globalAssistant.chat).not.toHaveBeenCalled()

    store.markPanelReady()
    expect(await pending).toBe(true)
  })

  it('startImport：首次导入时代理名单未加载，先补齐名单再发送（列表窗按需挂载面板）', async () => {
    const mock = setupInkmindMock()
    const store = readyStore()
    // 模拟列表窗刚打开、助手面板尚未挂载：currentAgent 为空
    expect(store.currentAgent).toBeNull()

    expect(await store.startImport(['C:\\稿\\散章.txt'])).toBe(true)

    expect(mock.globalAssistant.listAgents).toHaveBeenCalled()
    expect(mock.globalAssistant.chat).toHaveBeenCalled()
  })

  it('startImport：对话轮前置条件不满足时先给可见警告并返回 false，不提前登记来源授权', async () => {
    const mock = setupInkmindMock()
    const store = readyStore()
    await store.loadAgents()
    store.currentAgent = null
    mock.globalAssistant.listAgents.mockResolvedValueOnce({ agents: [] })

    expect(await store.startImport(['C:\\稿\\散章.txt'])).toBe(false)

    // 代理清单补齐后仍无可用代理：授权登记必须发生在所有前置准备通过之后，失败不得留下悬挂授权
    expect(mock.globalAssistant.startImport).not.toHaveBeenCalled()
    expect(mock.globalAssistant.chat).not.toHaveBeenCalled()
    expect(discreteMessage.warning).toHaveBeenCalledWith(C().novelImport.importDialog.notStarted)
    expect(discreteMessage.success).not.toHaveBeenCalledWith(C().novelImport.importDialog.sentToast)
  })

  it('startImport：发起失败弹错误且不留态', async () => {
    const mock = setupInkmindMock()
    mock.globalAssistant.startImport.mockRejectedValueOnce(new Error('源路径无效'))
    const store = readyStore()
    await store.loadAgents()

    expect(await store.startImport(['C:\\稿\\散章.txt'])).toBe(false)
    expect(store.messages).toHaveLength(0)
    expect(discreteMessage.error).toHaveBeenCalled()
    expect(discreteMessage.success).not.toHaveBeenCalled()
  })

  it('多次导入各自独立发起（不再有渲染层在途互斥：并发裁决在宿主与模型手里）', async () => {
    const mock = setupInkmindMock()
    const store = readyStore()
    await store.loadAgents()

    expect(await store.startImport(['C:\\稿\\甲.txt'])).toBe(true)
    expect(await store.startImport(['C:\\稿\\乙.txt'])).toBe(true)
    expect(mock.globalAssistant.startImport).toHaveBeenCalledTimes(2)
  })
})