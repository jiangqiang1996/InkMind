import { describe, it, expect, beforeEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useAiModeStore } from '@/renderer/stores/aiMode'

describe('aiMode store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('默认状态：activeMode 为 null、taskId 为 null、isRunning 为 false', () => {
    const store = useAiModeStore()
    expect(store.activeMode).toBeNull()
    expect(store.taskId).toBeNull()
    expect(store.isRunning).toBe(false)
  })

  it('activate 设置 activeMode 并返回 true', () => {
    const store = useAiModeStore()
    const result = store.activate('assistant')
    expect(result).toBe(true)
    expect(store.activeMode).toBe('assistant')
  })

  it('activate 带 taskId 时同时设置 activeMode 与 taskId', () => {
    const store = useAiModeStore()
    const result = store.activate('chat', 'task-123')
    expect(result).toBe(true)
    expect(store.activeMode).toBe('chat')
    expect(store.taskId).toBe('task-123')
  })

  it('activeMode 已被其他模式占用时 activate 返回 false', () => {
    const store = useAiModeStore()
    store.activate('assistant')
    const result = store.activate('chat')
    expect(result).toBe(false)
    expect(store.activeMode).toBe('assistant')
  })

  it('activate 相同模式时返回 true', () => {
    const store = useAiModeStore()
    store.activate('assistant')
    const result = store.activate('assistant')
    expect(result).toBe(true)
    expect(store.activeMode).toBe('assistant')
  })

  it('已有其他任务运行时 activate 返回 false', () => {
    const store = useAiModeStore()
    expect(store.activate('assistant', 'task-1')).toBe(true)
    const result = store.activate('assistant', 'task-2')
    expect(result).toBe(false)
    expect(store.activeMode).toBe('assistant')
    expect(store.taskId).toBe('task-1')
  })

  it('setTask 仅在模式激活时更新 taskId', () => {
    const store = useAiModeStore()
    store.setTask('task-456')
    expect(store.taskId).toBeNull()
    store.activate('assistant')
    store.setTask('task-456', 'assistant')
    expect(store.taskId).toBe('task-456')
  })

  it('clear 不带模式时同时重置 activeMode 与 taskId', () => {
    const store = useAiModeStore()
    store.activate('chat', 'task-001')
    store.clear()
    expect(store.activeMode).toBeNull()
    expect(store.taskId).toBeNull()
  })

  it('clear 模式匹配时同时重置两者', () => {
    const store = useAiModeStore()
    store.activate('assistant', 'task-002')
    store.clear('assistant')
    expect(store.activeMode).toBeNull()
    expect(store.taskId).toBeNull()
  })

  it('clear 模式不匹配时不做任何操作', () => {
    const store = useAiModeStore()
    store.activate('assistant', 'task-003')
    store.clear('chat')
    expect(store.activeMode).toBe('assistant')
    expect(store.taskId).toBe('task-003')
  })

  it('isRunning 计算属性反映 taskId 状态', () => {
    const store = useAiModeStore()
    expect(store.isRunning).toBe(false)

    store.activate('assistant')
    store.setTask('task-active')
    expect(store.isRunning).toBe(true)

    store.clear('assistant')
    expect(store.isRunning).toBe(false)

    store.activate('chat', 'task-b')
    expect(store.isRunning).toBe(true)

    store.clear()
    expect(store.isRunning).toBe(false)
  })

  it('isBusy 在受理窗口内即为真（taskId 落地前已占用全局槽位）', () => {
    const store = useAiModeStore()
    expect(store.isBusy).toBe(false)

    // activate 已占用 activeMode，但 IPC 尚未返回 taskId：
    // 此刻 isRunning 仍为 false，isBusy 必须已为真以挡住其它模式的并发占用
    store.activate('chat')
    expect(store.isRunning).toBe(false)
    expect(store.isBusy).toBe(true)

    store.clear('chat')
    expect(store.isBusy).toBe(false)
  })

  it('定向 clear 在 taskId 尚未落地时也释放槽位（否则永久卡在「生成中」且停止钮无效）', () => {
    const store = useAiModeStore()
    store.activate('chat')
    // 业务侧拿到响应 taskId 后清理：受理窗口内 taskId 仍为 null，此前会因 !== expected 直接返回
    store.clear('chat', 'task-late')
    expect(store.activeMode).toBeNull()
    expect(store.taskId).toBeNull()
  })

  it('定向 clear 在槽位已登记其它任务时不误清', () => {
    const store = useAiModeStore()
    store.activate('chat', 'task-current')
    store.clear('chat', 'task-stale')
    expect(store.activeMode).toBe('chat')
    expect(store.taskId).toBe('task-current')
  })
})