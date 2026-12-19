/**
 * 选区快捷操作 store 行为单测。
 *
 * 覆盖：load/save 与 settings IPC 的数据流（归一化回填/错误降级默认）、
 * saving 并发互斥、loadedOnce 状态翻转、selectionActions 全量透出。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useSelectionActionsStore } from '../../../../src/renderer/stores/selectionActions'
import { defaultSelectionActions } from '../../../../src/shared/selection-actions'
import type { SelectionActionConfig } from '../../../../src/shared/selection-actions'

type GetResult = { actions: SelectionActionConfig[] }
type SaveResult = { actions: SelectionActionConfig[] }

interface SettingsIpc {
  selectionActionsGet: () => Promise<GetResult>
  selectionActionsSave: (data: unknown) => Promise<SaveResult>
}

/** 注入 store 依赖的 window.inkmind.settings IPC mock */
function mockIpc(get: GetResult, save?: (data: unknown) => SaveResult | Promise<SaveResult>) {
  // 默认实现模拟真实 IPC 行为：归一化后原样回传（真实端返回 { success, actions }，
  // store 只消费 actions 字段）；避免默认路径返回空列表掩盖回填归一化问题。
  const saveMock = vi.fn(async (data: unknown) => (save ? await save(data) : (data as SaveResult)))
  const settings: SettingsIpc = {
    selectionActionsGet: vi.fn().mockResolvedValue(get),
    selectionActionsSave: saveMock,
  }
  globalThis.window = { inkmind: { settings } } as unknown as Window & typeof globalThis & { inkmind: { settings: SettingsIpc } }
  return { saveMock }
}

function mockFailingGet(error: Error): void {
  const settings = {
    selectionActionsGet: vi.fn(async () => {
      throw error
    }),
  }
  globalThis.window = { inkmind: { settings } } as unknown as Window & typeof globalThis & {
    inkmind: { settings: SettingsIpc }
  }
}

const customActions: SelectionActionConfig[] = [
  { id: 'custom-x', label: '武侠化', prompt: '用武侠风格改写：{selection}' },
  { id: 'custom-y', label: '公文风', prompt: '改成公文风格：{selection}' },
]

describe('选区快捷操作 store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    globalThis.window = { inkmind: { settings: {} } } as unknown as Window & typeof globalThis & {
      inkmind: { settings: SettingsIpc }
    }
  })

  it('初始状态：默认配置、未加载', () => {
    const store = useSelectionActionsStore()
    expect(store.actions).toEqual(defaultSelectionActions())
    expect(store.loading).toBe(false)
    expect(store.loadedOnce).toBe(false)
    expect(store.saving).toBe(false)
    expect(store.error).toBeNull()
  })

  it('load 拉取并归一化远端配置，翻转 loadedOnce', async () => {
    mockIpc({ actions: customActions })
    const store = useSelectionActionsStore()
    await store.load()
    expect(store.actions).toHaveLength(2)
    expect(store.actions[0]).toMatchObject({ id: 'custom-x', label: '武侠化' })
    expect(store.loading).toBe(false)
    expect(store.loadedOnce).toBe(true)
    expect(store.error).toBeNull()
  })

  it('load 失败降级默认配置并记录错误，loadedOnce 不置位（允许重试）', async () => {
    mockFailingGet(new Error('IPC 不可用'))
    const store = useSelectionActionsStore()
    await store.load()
    expect(store.actions).toEqual(defaultSelectionActions())
    expect(store.error).toBe('IPC 不可用')
    expect(store.loadedOnce).toBe(false)
    expect(store.loading).toBe(false)
  })

  it('load 非法响应归一化回退默认（自愈）', async () => {
    mockIpc({ actions: [{ label: '', prompt: '' } as unknown as SelectionActionConfig] })
    const store = useSelectionActionsStore()
    await store.load()
    expect(store.actions).toEqual(defaultSelectionActions())
  })

  it('save 成功：保存并回填归一化结果，返回 true', async () => {
    const { saveMock } = mockIpc({ actions: [] }, async () => ({ actions: customActions }))
    const store = useSelectionActionsStore()
    const ok = await store.save(customActions)
    expect(ok).toBe(true)
    expect(saveMock).toHaveBeenCalledWith({ actions: customActions })
    expect(store.actions).toHaveLength(2)
    expect(store.saving).toBe(false)
    expect(store.error).toBeNull()
  })

  it('save 失败：记录错误返回 false，保持原配置', async () => {
    mockIpc(
      { actions: [] },
      async () => {
        throw new Error('写入失败')
      },
    )
    const store = useSelectionActionsStore()
    const ok = await store.save(customActions)
    expect(ok).toBe(false)
    expect(store.error).toBe('写入失败')
    expect(store.saving).toBe(false)
    // 保存失败不应清空当前配置
    expect(store.actions).toEqual(defaultSelectionActions())
  })

  it('save 并发互斥：saving 期间第二次调用直接拒绝', async () => {
    let release!: () => void
    mockIpc(
      { actions: [] },
      () =>
        new Promise<SaveResult>(resolve => {
          release = () => resolve({ actions: customActions })
        }),
    )
    const store = useSelectionActionsStore()
    const first = store.save(customActions)
    const second = await store.save(customActions)
    expect(second).toBe(false)
    release()
    expect(await first).toBe(true)
    expect(store.saving).toBe(false)
  })

  it('selectionActions 在 load 后透出完整远端配置', async () => {
    mockIpc({ actions: customActions })
    const store = useSelectionActionsStore()
    await store.load()
    expect(store.selectionActions.map(a => a.id)).toEqual(['custom-x', 'custom-y'])
  })
})
