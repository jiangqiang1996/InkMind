/**
 * 三区域字号 store 行为单测（selectionActions.spec 同款布局）。
 *
 * 覆盖：load/save 与 settings IPC 的数据流（归一化回填/损坏回退默认）、
 * saveVersion 竞态守卫（load 在途期间 save 成功 → 迟到响应/失败过期丢弃）、
 * reload 委托、saving 并发互斥。只测可观察契约（window.inkmind 桩 + 真实 Pinia）。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useFontSizeStore } from '../../../../src/renderer/stores/fontSize'
import { defaultFontSizes } from '../../../../src/shared/font-sizes'
import type { FontSizes } from '../../../../src/shared/font-sizes'

// 出厂默认字号真源 defaults/constants.json editor 段（与被测 store 归一回退同源；setup 已填充）
const DEFAULT_FONT_SIZES = defaultFontSizes()

type GetResult = { fontSizes: FontSizes }
type SaveResult = { fontSizes: FontSizes }

interface SettingsIpc {
  fontSizesGet: () => Promise<GetResult>
  fontSizesSave: (data: unknown) => Promise<SaveResult>
}

const customSizes: FontSizes = { sidebar: 15, editor: 20, timeline: 14 }

/** 注入 store 依赖的 window.inkmind.settings IPC mock（默认 save 原样回传，模拟真实归一化端） */
function mockIpc(get: GetResult, save?: (data: unknown) => SaveResult | Promise<SaveResult>) {
  const saveMock = vi.fn(async (data: unknown) => (save ? await save(data) : (data as SaveResult)))
  const settings: SettingsIpc = {
    fontSizesGet: vi.fn().mockResolvedValue(get),
    fontSizesSave: saveMock,
  }
  globalThis.window = { inkmind: { settings } } as unknown as Window & typeof globalThis & { inkmind: { settings: SettingsIpc } }
  return { saveMock }
}

function mockFailingGet(error: unknown): void {
  const settings = {
    fontSizesGet: vi.fn(async () => {
      throw error
    }),
  }
  globalThis.window = { inkmind: { settings } } as unknown as Window & typeof globalThis & {
    inkmind: { settings: SettingsIpc }
  }
}

describe('三区域字号 store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    globalThis.window = { inkmind: { settings: {} } } as unknown as Window & typeof globalThis & {
      inkmind: { settings: SettingsIpc }
    }
  })

  it('初始状态：出厂默认字号、未加载', () => {
    const store = useFontSizeStore()
    expect(store.fontSizes).toEqual(DEFAULT_FONT_SIZES)
    expect(store.loading).toBe(false)
    expect(store.loadedOnce).toBe(false)
    expect(store.saving).toBe(false)
    expect(store.error).toBeNull()
  })

  it('load 拉取并回填远端字号，翻转 loadedOnce', async () => {
    mockIpc({ fontSizes: customSizes })
    const store = useFontSizeStore()
    await store.load()
    expect(store.fontSizes).toEqual(customSizes)
    expect(store.loading).toBe(false)
    expect(store.loadedOnce).toBe(true)
    expect(store.error).toBeNull()
  })

  it('load 失败降级出厂默认并记录错误，loadedOnce 不置位（允许重试）', async () => {
    mockFailingGet(new Error('IPC 不可用'))
    const store = useFontSizeStore()
    await store.load()
    expect(store.fontSizes).toEqual(DEFAULT_FONT_SIZES)
    expect(store.error).toBe('IPC 不可用')
    expect(store.loadedOnce).toBe(false)
    expect(store.loading).toBe(false)
  })

  it('load 损坏响应归一化回退默认（自愈）：越界钳制、非法字段逐项回退', async () => {
    // sidebar 超上限钳到 max；editor 非数值回退默认；timeline 缺失回退默认
    mockIpc({ fontSizes: { sidebar: 999, editor: '坏值', timeline: undefined } as unknown as FontSizes })
    const store = useFontSizeStore()
    await store.load()
    expect(store.fontSizes).toEqual({
      sidebar: 22,
      editor: DEFAULT_FONT_SIZES.editor,
      timeline: DEFAULT_FONT_SIZES.timeline,
    })
  })

  it('save 成功：以纯对象提交当前内存值并回填归一化结果', async () => {
    const { saveMock } = mockIpc({ fontSizes: { ...DEFAULT_FONT_SIZES } }, async () => ({ fontSizes: customSizes }))
    const store = useFontSizeStore()
    const ok = await store.save()
    expect(ok).toBe(true)
    // 展平提交：当前内存字号（出厂默认）以纯对象跨进程
    expect(saveMock).toHaveBeenCalledWith({ fontSizes: { ...DEFAULT_FONT_SIZES } })
    expect(store.fontSizes).toEqual(customSizes)
    expect(store.saving).toBe(false)
    expect(store.error).toBeNull()
  })

  it('save 失败：记录错误返回 false，保持内存字号', async () => {
    mockIpc(
      { fontSizes: { ...DEFAULT_FONT_SIZES } },
      async () => { throw new Error('写入失败') },
    )
    const store = useFontSizeStore()
    const ok = await store.save()
    expect(ok).toBe(false)
    expect(store.error).toBe('写入失败')
    expect(store.saving).toBe(false)
    expect(store.fontSizes).toEqual(DEFAULT_FONT_SIZES)
  })

  it('save 并发互斥：saving 期间第二次调用直接拒绝', async () => {
    let release!: () => void
    const gate = new Promise<SaveResult>(resolve => {
      release = () => resolve({ fontSizes: customSizes })
    })
    mockIpc({ fontSizes: { ...DEFAULT_FONT_SIZES } }, () => gate)
    const store = useFontSizeStore()
    const first = store.save()
    const second = await store.save()
    expect(second).toBe(false)
    release()
    expect(await first).toBe(true)
  })

  it('reload 委托 load：重新拉取远端字号', async () => {
    const settings = {
      fontSizesGet: vi.fn()
        .mockResolvedValueOnce({ fontSizes: customSizes })
        .mockResolvedValueOnce({ fontSizes: DEFAULT_FONT_SIZES }),
      fontSizesSave: vi.fn(),
    }
    globalThis.window = { inkmind: { settings } } as unknown as Window & typeof globalThis & { inkmind: { settings: SettingsIpc } }
    const store = useFontSizeStore()
    await store.load()
    expect(store.fontSizes).toEqual(customSizes)

    await store.reload()
    expect(settings.fontSizesGet).toHaveBeenCalledTimes(2)
    expect(store.fontSizes).toEqual(DEFAULT_FONT_SIZES)
  })

  it('load 在途期间 save 成功：迟到的 load 响应过期丢弃，不覆盖已保存的字号', async () => {
    let resolveGet: ((value: GetResult) => void) | null = null
    const settings = {
      fontSizesGet: vi.fn(() => new Promise<GetResult>(resolve => { resolveGet = resolve })),
      fontSizesSave: vi.fn(async () => ({ fontSizes: customSizes })),
    }
    globalThis.window = { inkmind: { settings } } as unknown as Window & typeof globalThis & { inkmind: { settings: SettingsIpc } }
    const store = useFontSizeStore()
    const loading = store.load()
    expect(await store.save()).toBe(true)
    expect(store.fontSizes).toEqual(customSizes)
    // load 响应迟到：返回过期旧值（出厂默认）
    resolveGet!({ fontSizes: { ...DEFAULT_FONT_SIZES } })
    await loading
    // saveVersion 守卫：过期响应不得覆盖刚保存的值，但仍视为完成一次加载
    expect(store.fontSizes).toEqual(customSizes)
    expect(store.loadedOnce).toBe(true)
    expect(store.loading).toBe(false)
  })

  it('load 在途期间 save 成功后 load 失败：过期失败静默丢弃，不置 error 也不回退默认', async () => {
    let rejectGet: ((error: Error) => void) | null = null
    const settings = {
      fontSizesGet: vi.fn(() => new Promise<GetResult>((_resolve, reject) => { rejectGet = reject })),
      fontSizesSave: vi.fn(async () => ({ fontSizes: customSizes })),
    }
    globalThis.window = { inkmind: { settings } } as unknown as Window & typeof globalThis & { inkmind: { settings: SettingsIpc } }
    const store = useFontSizeStore()
    const loading = store.load()
    expect(await store.save()).toBe(true)
    rejectGet!(new Error('读取失败'))
    await loading
    // save 已推进 saveVersion，在途 load 的失败属过期请求：置 error 会把「保存成功」的面板打回错误态
    expect(store.error).toBeNull()
    expect(store.fontSizes).toEqual(customSizes)
    expect(store.loading).toBe(false)
  })
})
