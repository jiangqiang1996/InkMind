/**
 * 三区域字号 store 覆盖率补充单测（既有 fontSize.spec.ts 同款测法：window.inkmind 桩 + 真实 Pinia）。
 *
 * 覆盖既有 spec 未触及的路径：
 * - load 在途复用（并发只发一次 IPC）与 reload 等待在途（含在途异常拒绝时静默兜底后仍重新拉取）
 * - save 在途期间发生调整：过期快照不回写、脏标记保留、冲刷尾随保存收敛
 * - 防抖落盘合并为一次 IPC、flush 立即结算并清定时器（窗口过后无第二次落盘）
 * - applySize 钳制边界（max/min/NaN 回退默认）与等值无操作（不置脏、不起防抖）
 * - setSize/resetArea/varsFor：CSS 变量覆写在默认值时为空对象、非默认时生成 px 阶梯
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useFontSizeStore } from '../../../../src/renderer/stores/fontSize'
import { defaultFontSizes, fontSizeRanges } from '../../../../src/shared/font-sizes'
import type { FontSizes } from '../../../../src/shared/font-sizes'
import { C } from '../../../../src/shared/app-config'

// 防抖窗口毫秒数（取值真源 defaults/constants.json editor 段；setup 已填充出厂常量）
const DEBOUNCE_MS = C().editor.fontSizeSaveDebounceMs
const RANGES = fontSizeRanges()
const DEFAULTS = defaultFontSizes()

/** fontSizesSave 的响应契约（settings IPC 回传归一化后的落盘值） */
interface SaveResult {
  fontSizes: FontSizes
}

/** 注入 store 依赖的 window.inkmind.settings IPC 桩 */
function stubSettingsIpc(settings: Record<string, unknown>): void {
  vi.stubGlobal('window', { inkmind: { settings } })
}

/** 默认落盘桩：原样回传提交值，模拟真实归一化端把当前内存值刷盘 */
function echoSave() {
  return vi.fn(async (data: unknown) => data as SaveResult)
}

/** 手动结算的 promise 门闩（构造在途窗口） */
function deferred<T>() {
  const { promise, resolve } = Promise.withResolvers<T>()
  return { promise, resolve }
}

/** 真定时器等待（防抖窗口过期的观测点） */
function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, ms)
  return promise
}

describe('三区域字号 store — 覆盖率补充', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('并发 load 复用在途请求：只发一次 IPC，两个调用共享同一结果', async () => {
    const gate = deferred<SaveResult>()
    const getMock = vi.fn(() => gate.promise)
    stubSettingsIpc({ fontSizesGet: getMock, fontSizesSave: echoSave() })
    const store = useFontSizeStore()

    const p1 = store.load()
    const p2 = store.load()

    expect(getMock).toHaveBeenCalledTimes(1)
    expect(store.loading).toBe(true)

    const custom: FontSizes = { sidebar: 15, editor: 20, timeline: 14 }
    gate.resolve({ fontSizes: custom })
    await Promise.all([p1, p2])

    expect(store.fontSizes).toEqual(custom)
    expect(store.loadedOnce).toBe(true)
    expect(store.loading).toBe(false)
  })

  it('reload 不复用在途 load：在途落定后重新拉取，跨窗口变更不被旧值吞掉', async () => {
    const gate = deferred<SaveResult>()
    const first: FontSizes = { sidebar: 14, editor: 19, timeline: 13 }
    const second: FontSizes = { sidebar: 16, editor: 21, timeline: 15 }
    const getMock = vi.fn<() => Promise<SaveResult>>()
      .mockImplementationOnce(() => gate.promise)
      .mockImplementation(async () => ({ fontSizes: second }))
    stubSettingsIpc({ fontSizesGet: getMock, fontSizesSave: echoSave() })
    const store = useFontSizeStore()

    const p1 = store.load()
    const p2 = store.reload()
    gate.resolve({ fontSizes: first })
    await Promise.all([p1, p2])

    // 在途 load 与 reload 的重拉各自发起一次 IPC；最终落地的是变更后的磁盘值
    expect(getMock).toHaveBeenCalledTimes(2)
    expect(store.fontSizes).toEqual(second)
  })

  it('reload 遇在途 load 异常拒绝：静默兜底后仍完成第二次拉取', async () => {
    // 敌意抛出物：message getter 访问即抛——load 的 catch 块内 describeThrown 再次抛出，
    // 在途 promise 以拒绝收场（真实 IPC 载荷不可信，此为 store 防御路径的构造性触发）
    const hostile = { get message(): string { throw new Error('hostile payload') } }
    const custom: FontSizes = { sidebar: 15, editor: 20, timeline: 14 }
    const getMock = vi.fn<() => Promise<SaveResult>>()
      .mockImplementationOnce(async () => { throw hostile })
      .mockImplementation(async () => ({ fontSizes: custom }))
    stubSettingsIpc({ fontSizesGet: getMock, fontSizesSave: echoSave() })
    const store = useFontSizeStore()

    const p1 = store.load()
    p1.catch(() => {})
    const p2 = store.reload()

    await expect(p1).rejects.toThrow('hostile payload')
    await p2

    expect(getMock).toHaveBeenCalledTimes(2)
    expect(store.fontSizes).toEqual(custom)
    expect(store.error).toBeNull()
    expect(store.loading).toBe(false)
  })

  it('reload 在途调整守卫：防抖未结算时跳过重载，在途缩放不被跨窗广播回退', async () => {
    // 触发链回归：本窗 Ctrl+滚轮缩放（applySize 置脏 + 防抖未结算）→ 他窗落盘广播 fontSizes
    // → reload 无守卫时磁盘旧值整体覆盖在途调整，且随后结算的防抖 save 把回退值固化落盘
    const diskStale: FontSizes = { sidebar: 14, editor: 19, timeline: 13 }
    const getMock = vi.fn(async () => ({ fontSizes: diskStale }))
    const saveMock = echoSave()
    stubSettingsIpc({ fontSizesGet: getMock, fontSizesSave: saveMock })
    const store = useFontSizeStore()

    store.step('editor', 2)
    const adjusted = { ...store.fontSizes }
    expect(store.hasUnsavedAdjustment).toBe(true)

    await store.reload()
    // 守卫命中：不发起拉取、内存保持调整后取值、脏标记不被误清
    expect(getMock).not.toHaveBeenCalled()
    expect(store.fontSizes).toEqual(adjusted)
    expect(store.hasUnsavedAdjustment).toBe(true)

    // 冲刷结算（模拟真实防抖到期路径）：调整值落盘、脏标记清除后 reload 恢复跨窗口同步语义
    store.flush()
    await vi.waitFor(() => expect(store.hasUnsavedAdjustment).toBe(false))
    expect(saveMock).toHaveBeenLastCalledWith({ fontSizes: adjusted })
    await store.reload()
    expect(getMock).toHaveBeenCalledTimes(1)
    expect(store.fontSizes).toEqual(diskStale)
  })

  it('save 在途期间发生调整：过期快照不回写、脏标记保留，冲刷后尾随保存收敛', async () => {
    const gate = deferred<SaveResult>()
    const saveMock = vi.fn<(data: unknown) => Promise<SaveResult>>()
      .mockImplementationOnce(() => gate.promise)
      .mockImplementation(async (data: unknown) => data as SaveResult)
    stubSettingsIpc({ fontSizesGet: vi.fn(), fontSizesSave: saveMock })
    const store = useFontSizeStore()

    const p = store.save()
    expect(store.saving).toBe(true)
    expect(saveMock).toHaveBeenCalledTimes(1)
    expect(saveMock).toHaveBeenLastCalledWith({ fontSizes: { ...DEFAULTS } })

    // 在途窗口内把编辑区调到最大：响应携带的是提交时刻的过期快照
    store.setSize('editor', RANGES.editor.max)
    gate.resolve({ fontSizes: { ...DEFAULTS } })
    expect(await p).toBe(true)

    // 过期快照不回写：内存保持调整后取值，脏标记不被误清
    expect(store.fontSizes.editor).toBe(RANGES.editor.max)
    expect(store.hasUnsavedAdjustment).toBe(true)
    expect(store.saving).toBe(false)

    // 卸载冲刷：防抖窗口内的最后一步缩放立即落盘，成功后脏标记清除
    store.flush()
    await vi.waitFor(() => {
      expect(saveMock).toHaveBeenCalledTimes(2)
      expect(store.hasUnsavedAdjustment).toBe(false)
    })
    expect(saveMock).toHaveBeenLastCalledWith({ fontSizes: { ...DEFAULTS, editor: RANGES.editor.max } })
  })

  it('保存在途时卸载冲刷：期间的新调整挂尾随保存，不丢最后一步缩放', async () => {
    const gate = deferred<SaveResult>()
    const saveMock = vi.fn<(data: unknown) => Promise<SaveResult>>()
      .mockImplementationOnce(() => gate.promise)
      .mockImplementation(async (data: unknown) => data as SaveResult)
    stubSettingsIpc({ fontSizesGet: vi.fn(), fontSizesSave: saveMock })
    const store = useFontSizeStore()

    const p = store.save()
    expect(store.saving).toBe(true)
    store.setSize('editor', RANGES.editor.max)
    // 卸载冲刷发生在保存未收尾时：必须把期间的调整排进尾随保存
    store.flush()
    gate.resolve({ fontSizes: { ...DEFAULTS } })
    await p

    await vi.waitFor(() => {
      expect(saveMock).toHaveBeenCalledTimes(2)
      expect(store.hasUnsavedAdjustment).toBe(false)
    })
    expect(saveMock).toHaveBeenLastCalledWith({ fontSizes: { ...DEFAULTS, editor: RANGES.editor.max } })
  })

  it('连续调整合并为一次防抖落盘：窗口结算时提交最新内存值', async () => {
    const saveMock = echoSave()
    stubSettingsIpc({ fontSizesGet: vi.fn(), fontSizesSave: saveMock })
    const store = useFontSizeStore()

    store.step('editor', 1)
    store.step('editor', 2)
    store.setSize('sidebar', RANGES.sidebar.max)
    expect(saveMock).not.toHaveBeenCalled()
    expect(store.hasUnsavedAdjustment).toBe(true)

    await vi.waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1), { timeout: DEBOUNCE_MS + 3000 })
    expect(saveMock).toHaveBeenCalledWith({
      fontSizes: { ...DEFAULTS, editor: RANGES.editor.default + 3, sidebar: RANGES.sidebar.max },
    })
    await vi.waitFor(() => expect(store.hasUnsavedAdjustment).toBe(false))

    // 防抖定时器已结算：窗口之后不再产生第二次落盘
    await delay(DEBOUNCE_MS + 100)
    expect(saveMock).toHaveBeenCalledTimes(1)
  })

  it('flush 立即结算防抖窗口：清定时器后重复冲刷与窗口到期均不再落盘', async () => {
    const saveMock = echoSave()
    stubSettingsIpc({ fontSizesGet: vi.fn(), fontSizesSave: saveMock })
    const store = useFontSizeStore()

    store.setSize('timeline', RANGES.timeline.max)
    store.flush()
    // 冲刷同步发起落盘：无需等待防抖窗口
    expect(saveMock).toHaveBeenCalledTimes(1)

    // 定时器已清：再次 flush 为无操作
    store.flush()
    expect(saveMock).toHaveBeenCalledTimes(1)

    // 防抖窗口到期后也无第二次落盘（原定时器确已被清除）
    await delay(DEBOUNCE_MS + 150)
    expect(saveMock).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(store.hasUnsavedAdjustment).toBe(false))
  })

  it('调整钳制在区域边界；等值调整无操作且不置脏', async () => {
    const saveMock = echoSave()
    stubSettingsIpc({ fontSizesGet: vi.fn(), fontSizesSave: saveMock })
    const store = useFontSizeStore()

    // 出厂态等值调整：引用不变、不置脏、不起防抖，flush 无操作
    const before = store.fontSizes
    store.setSize('editor', store.fontSizes.editor)
    expect(store.fontSizes).toBe(before)
    expect(store.hasUnsavedAdjustment).toBe(false)
    store.flush()
    expect(saveMock).not.toHaveBeenCalled()

    // 步进越界：钳制在区域 max/min
    store.step('editor', 9999)
    expect(store.fontSizes.editor).toBe(RANGES.editor.max)
    store.step('editor', -99999)
    expect(store.fontSizes.editor).toBe(RANGES.editor.min)
    expect(store.hasUnsavedAdjustment).toBe(true)

    // 非有限值回退区域默认：先调离默认再注入 NaN，值被拉回默认
    store.step('sidebar', 2)
    store.setSize('sidebar', Number.NaN)
    expect(store.fontSizes.sidebar).toBe(RANGES.sidebar.default)

    // 收尾：冲刷结算防抖窗口，用例不遗留待定定时器
    store.flush()
    await vi.waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1))
  })

  it('setSize/resetArea 定点写入与恢复出厂；varsFor 生成 px 阶梯与编辑区缩放比例', async () => {
    const saveMock = echoSave()
    stubSettingsIpc({ fontSizesGet: vi.fn(), fontSizesSave: saveMock })
    const store = useFontSizeStore()

    // editor 区恒下发当前值：--ink-fs-prose（正文排版直用）+ --ink-editor-zoom（源码面/预览面等比缩放）
    expect(store.varsFor('editor')).toEqual({
      '--ink-fs-prose': `${RANGES.editor.default}px`,
      '--ink-editor-zoom': '1',
    })
    // sidebar/timeline 出厂默认：不产生任何 CSS 变量覆写（渲染与出厂完全一致）
    expect(store.varsFor('sidebar')).toEqual({})
    expect(store.varsFor('timeline')).toEqual({})

    // editor 区随缩放同步两键
    store.setSize('editor', RANGES.editor.default + 2)
    expect(store.fontSizes.editor).toBe(RANGES.editor.default + 2)
    expect(store.varsFor('editor')).toEqual({
      '--ink-fs-prose': `${RANGES.editor.default + 2}px`,
      '--ink-editor-zoom': String((RANGES.editor.default + 2) / RANGES.editor.default),
    })

    // timeline 调离默认后 resetArea 恢复出厂：覆写随之消失
    store.setSize('timeline', RANGES.timeline.max)
    store.resetArea('timeline')
    expect(store.fontSizes.timeline).toBe(RANGES.timeline.default)
    expect(store.varsFor('timeline')).toEqual({})

    // sidebar 非默认：整套 --ink-fs-* 阶梯按 px 缩放
    store.step('sidebar', 2)
    const vars = store.varsFor('sidebar')
    expect(Object.keys(vars).length).toBeGreaterThan(0)
    for (const [token, value] of Object.entries(vars)) {
      expect(token.startsWith('--')).toBe(true)
      expect(value).toMatch(/^\d+px$/)
    }
  })

  it('save 响应缺 fontSizes 字段：回退当前内存值归一化，脏标记照常清除', async () => {
    // 主进程落盘端异常形态（响应无 fontSizes）：`?? before` 兜底路径
    const saveMock = vi.fn(async () => undefined as unknown as SaveResult)
    stubSettingsIpc({ fontSizesGet: vi.fn(), fontSizesSave: saveMock })
    const store = useFontSizeStore()

    store.setSize('editor', RANGES.editor.max)
    expect(store.hasUnsavedAdjustment).toBe(true)
    store.flush()

    await vi.waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(store.hasUnsavedAdjustment).toBe(false))
    // 无远端值可回填：内存调整值原样保留
    expect(store.fontSizes.editor).toBe(RANGES.editor.max)
    expect(store.error).toBeNull()
  })

  it('读取失败后紧接保存成功：保存覆盖更早的加载错误（错误代际裁决）', async () => {
    const saveMock = echoSave()
    stubSettingsIpc({
      fontSizesGet: vi.fn(async () => { throw new Error('配置目录不可读') }),
      fontSizesSave: saveMock,
    })
    const store = useFontSizeStore()

    // 加载失败：登记来源为 load 的错误提示（代际 1）
    await store.load()
    expect(store.error).toBe('配置目录不可读')

    // 随后的保存成功（代际 2）覆盖更早的加载错误：不得让过期提示驻留
    expect(await store.save()).toBe(true)
    expect(store.error).toBeNull()
    expect(store.saving).toBe(false)
  })

  it('读取失败：写文件日志留痕；日志桥自身拒绝时不产生未处理 rejection', async () => {
    const logWrite = vi.fn().mockRejectedValue(new Error('日志落盘失败'))
    vi.stubGlobal('window', {
      inkmind: {
        settings: { fontSizesGet: vi.fn(async () => { throw new Error('配置目录不可读') }), fontSizesSave: echoSave() },
        log: { write: logWrite },
      },
    })
    const store = useFontSizeStore()

    await store.load()

    expect(store.error).toBe('配置目录不可读')
    // 留痕调用已发生（控制台不落盘时也能凭日志文件定位字号配置读取失败）
    expect(logWrite).toHaveBeenCalledWith('error', '字号配置读取失败：配置目录不可读', 'font-size-store')
    await Promise.resolve()
  })
})
