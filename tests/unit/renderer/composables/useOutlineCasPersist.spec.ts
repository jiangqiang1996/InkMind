/**
 * 大纲画布 CAS 落盘串行队列单测（src/renderer/composables/useOutlineCasPersist.ts）。
 *
 * 契约：无版本戳（未读盘）不落盘；成功路径写后重读刷新版本戳并置 saved；
 * STALE 冲突走 discrete 警告 + 保留模式重载（不写 error 条）；其它失败写 error 条并回 dirty；
 * 串行队列保证并发写入逐笔执行（saving 窗口内的再次 persist 不被拒绝也不丢失）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ref, type Ref } from 'vue'
import { useOutlineCasPersist } from '@/renderer/composables/useOutlineCasPersist'
import { C } from '@shared/app-config'

const discreteMock = vi.hoisted(() => ({
  warning: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}))

vi.mock('@/renderer/composables/discrete', () => ({ discreteMessage: discreteMock }))

interface OutlineApi {
  applyOutline: ReturnType<typeof vi.fn>
  readOutline: ReturnType<typeof vi.fn>
}

function setupEditor(overrides: Partial<OutlineApi> = {}): OutlineApi {
  const api: OutlineApi = {
    applyOutline: vi.fn(async () => ({})),
    readOutline: vi.fn(async () => ({ mtimeMs: 200, hash: 'hash-2' })),
    ...overrides,
  }
  vi.stubGlobal('window', { inkmind: { editor: api } })
  return api
}

function harness(options: { current?: Ref<string>; cancelSaveTimer?: () => void; reloadKeepMode?: () => Promise<void> } = {}) {
  const stamp = ref<{ mtimeMs: number; hash: string } | null>({ mtimeMs: 100, hash: 'hash-1' })
  const saving = ref(false)
  const saveState = ref<'clean' | 'dirty' | 'saving' | 'saved'>('clean')
  const error = ref('')
  const current = options.current ?? ref('')
  let reloads = 0
  const { persist: rawPersist, waitIdle } = useOutlineCasPersist({
    path: '总纲/主线.md',
    stamp,
    saving,
    saveState,
    cancelSaveTimer: options.cancelSaveTimer ?? vi.fn(),
    getCurrentContent: () => current.value,
    reloadKeepMode: options.reloadKeepMode ?? (async () => {
      reloads += 1
    }),
    error,
  })
  /** 模拟编辑器：发起保存即更新当前草稿（保存期间再编辑可直接改 current.value） */
  const persist = (content: string): Promise<boolean> => {
    current.value = content
    return rawPersist(content)
  }
  return { persist, waitIdle, current, stamp, saving, saveState, error, reloads: () => reloads }
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('useOutlineCasPersist', () => {
  it('无版本戳（未读盘）：不落盘直接 false', async () => {
    const api = setupEditor()
    const h = harness()
    h.stamp.value = null
    await expect(h.persist('内容')).resolves.toBe(false)
    expect(api.applyOutline).not.toHaveBeenCalled()
  })

  it('成功路径：按当前版本戳 CAS 写入、写后重读刷新戳、置 saved', async () => {
    const api = setupEditor()
    const h = harness()
    await expect(h.persist('新内容')).resolves.toBe(true)
    expect(api.applyOutline).toHaveBeenCalledWith({ filePath: '总纲/主线.md', content: '新内容', mtimeMs: 100, hash: 'hash-1' })
    expect(api.readOutline).toHaveBeenCalledWith({ filePath: '总纲/主线.md' })
    expect(h.stamp.value).toEqual({ mtimeMs: 200, hash: 'hash-2' })
    expect(h.saveState.value).toBe('saved')
    expect(h.saving.value).toBe(false)
  })

  it('STALE 冲突：discrete 警告 + 保留模式重载，不写 error 条、保存状态回 dirty', async () => {
    setupEditor({
      applyOutline: vi.fn(async () => {
        throw new Error(C().uiMessages.outlineStaleConflict)
      }),
    })
    const h = harness()
    await expect(h.persist('内容')).resolves.toBe(false)
    expect(discreteMock.warning).toHaveBeenCalledWith(C().uiMessages.outlineStaleConflict)
    expect(h.reloads()).toBe(1)
    expect(h.error.value).toBe('')
    // STALE 分支不改保存状态：保留模式重载接管（重载完成后按重读结果落 clean）
    expect(h.saveState.value).toBe('saving')
  })

  it('其它失败：错误落 error 条、保存状态回 dirty（编辑内容不丢）', async () => {
    setupEditor({
      applyOutline: vi.fn(async () => {
        throw new Error('磁盘写入失败')
      }),
    })
    const h = harness()
    await expect(h.persist('内容')).resolves.toBe(false)
    expect(discreteMock.warning).not.toHaveBeenCalled()
    expect(h.reloads()).toBe(0)
    expect(h.error.value).toBe('磁盘写入失败')
    expect(h.saveState.value).toBe('dirty')
    expect(h.saving.value).toBe(false)
  })


  it('串行链防毒化：cancelSaveTimer 同步抛错让本笔拒绝，但队列不被毒化（下一笔照常执行）', async () => {
    const api = setupEditor()
    // cancelSaveTimer 抛错 = 编程性故障注入：入队即拒（返回 rejected Promise）且不占串行队列
    let cancelCalls = 0
    const h = harness({
      cancelSaveTimer: () => {
        cancelCalls += 1
        if (cancelCalls === 1) throw new Error('定时器取消故障')
      },
    })
    await expect(h.persist('第一笔')).rejects.toThrow('定时器取消故障')
    // 串行链未被毒化：第二笔照常完整落盘
    await expect(h.persist('第二笔')).resolves.toBe(true)
    expect(api.applyOutline).toHaveBeenCalledTimes(1)
    expect(api.applyOutline.mock.calls[0][0]).toMatchObject({ content: '第二笔' })
    expect(h.saveState.value).toBe('saved')
  })

  it('保存期间又有新草稿：旧保存完成不误报 saved，保持 dirty 等待下一笔', async () => {
    const api = setupEditor()
    const h = harness()
    const gate = Promise.withResolvers<void>()
    api.applyOutline.mockImplementationOnce(async () => {
      await gate.promise
      return {}
    })
    const inFlight = h.persist('旧内容')
    // 保存在途时用户继续编辑：当前草稿已变为新内容
    h.current.value = '新内容'
    gate.resolve()
    await expect(inFlight).resolves.toBe(true)
    expect(h.saveState.value).toBe('dirty')
    expect(h.stamp.value).toEqual({ mtimeMs: 200, hash: 'hash-2' })
  })

  it('串行队列：saving 在途窗口内的并发 persist 逐笔执行（不拒绝、不丢失）', async () => {
    const api = setupEditor()
    const h = harness()
    // 第一笔挂在 applyOutline 的在途 promise 上，第二笔在窗口内发起
    const firstGate = Promise.withResolvers<void>()
    api.applyOutline.mockImplementationOnce(async () => {
      await firstGate.promise
      return {}
    })
    const first = h.persist('第一笔')
    const second = h.persist('第二笔')
    firstGate.resolve()
    await Promise.all([first, second])
    // 两笔都落盘且按发起顺序串行执行
    expect(api.applyOutline).toHaveBeenCalledTimes(2)
    expect(api.applyOutline.mock.calls[0][0]).toMatchObject({ content: '第一笔' })
    expect(api.applyOutline.mock.calls[1][0]).toMatchObject({ content: '第二笔' })
    expect(h.saveState.value).toBe('saved')
  })

  it('STALE 后作废已排队旧内容：不覆盖重载回来的磁盘内容，随后新保存正常落盘', async () => {
    const staleGate = Promise.withResolvers<never>()
    const api = setupEditor({
      applyOutline: vi.fn()
        .mockImplementationOnce(() => staleGate.promise)
        .mockResolvedValue({}),
      readOutline: vi.fn(async () => ({ mtimeMs: 300, hash: 'hash-3' })),
    })
    let h!: ReturnType<typeof harness>
    h = harness({
      reloadKeepMode: async () => {
        h.stamp.value = { mtimeMs: 300, hash: 'hash-3' }
        h.current.value = '磁盘新内容'
      },
    })
    const first = h.persist('旧内容一')
    const second = h.persist('旧内容二')
    staleGate.reject(new Error(C().uiMessages.outlineStaleConflict))

    await expect(first).resolves.toBe(false)
    await expect(second).resolves.toBe(false)
    // 第二笔基于旧基线的排队内容被世代守卫跳过，不得以重载后的新戳覆盖磁盘
    expect(api.applyOutline).toHaveBeenCalledTimes(1)
    expect(h.stamp.value).toEqual({ mtimeMs: 300, hash: 'hash-3' })

    // 重载后的新保存捕获新世代并携带重载刷新后的版本戳
    await expect(h.persist('新内容')).resolves.toBe(true)
    expect(api.applyOutline).toHaveBeenCalledTimes(2)
    expect(api.applyOutline.mock.calls[1][0]).toMatchObject({ content: '新内容', mtimeMs: 300, hash: 'hash-3' })
  })

  it('waitIdle：等待串行队列收口并返回最后一笔结果，失败后返回 false 不抛出', async () => {
    const api = setupEditor()
    const h = harness()
    await expect(h.waitIdle()).resolves.toBe(true)
    await expect(h.persist('成功')).resolves.toBe(true)
    await expect(h.waitIdle()).resolves.toBe(true)

    api.applyOutline.mockRejectedValueOnce(new Error('写盘失败'))
    await expect(h.persist('失败')).resolves.toBe(false)
    await expect(h.waitIdle()).resolves.toBe(false)
  })
})
