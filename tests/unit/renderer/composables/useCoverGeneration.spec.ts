/**
 * useCoverGeneration 单元测试
 * 覆盖：openFor 前置校验（IPC 失败/未配置/成功）、sourcePath 回退激活文本标签、
 * 重入守卫（visible/checking）、响应形状归一、close、模块级单例共享
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { C } from '@shared/app-config'
import type { ImageProviderInfo } from '@shared/types/image'

// discrete 模块 import 即挂载 DOM 容器（naive-ui 需要真实 DOM），node 环境统一 mock。
// spy 用 hoisted 稳定实例：vi.resetModules 后工厂重新求值，断言必须锚定同一 spy
const warningSpy = vi.hoisted(() => vi.fn())
const errorSpy = vi.hoisted(() => vi.fn())
vi.mock('@/renderer/composables/discrete', () => ({
  updateDiscreteTheme: vi.fn(),
  discreteMessage: { warning: warningSpy, error: errorSpy, success: vi.fn(), info: vi.fn() },
}))

// ---- helpers ----

const providerListMock = vi.hoisted(() => vi.fn())

function provider(overrides: Partial<ImageProviderInfo> = {}): ImageProviderInfo {
  return {
    id: 'p1',
    name: '图像供应商',
    api: 'openai-images',
    baseUrl: 'https://api.example.com',
    models: [{ id: 'm1' }],
    hasKey: true,
    ...overrides,
  }
}

function installWindowStub() {
  // 复刻 preload 注入语义：vi.resetModules 后动态导入的模块经 window.inkmindConstants 自动回填常量持有者
  ;(globalThis as Record<string, unknown>).window = {
    inkmind: { image: { providerList: providerListMock } },
    inkmindConstants: C(),
  }
}

function uninstallWindowStub() {
  delete (globalThis as Record<string, unknown>).window
}

/** 模块级单例（visible/checking 等）要求每个用例取干净模块态：
 *  resetModules 后动态导入源码模块，并重建 activePinia（node_modules 的 pinia 实例不受重置影响） */
async function fresh() {
  vi.resetModules()
  setActivePinia(createPinia())
  const { useCoverGeneration } = await import('@/renderer/composables/useCoverGeneration')
  const { useEditorStore } = await import('@/renderer/stores/editor')
  return { useCoverGeneration, editor: useEditorStore() }
}

// ---- tests ----

describe('useCoverGeneration', () => {
  beforeEach(() => {
    providerListMock.mockReset()
    warningSpy.mockReset()
    errorSpy.mockReset()
    installWindowStub()
  })

  afterEach(() => {
    uninstallWindowStub()
    vi.restoreAllMocks()
  })

  describe('openFor 前置校验', () => {
    it('配置齐全时打开对话框并落配置快照，sourcePath 为传入路径', async () => {
      const providers = [provider()]
      providerListMock.mockResolvedValue({ providers, defaultImageModelId: 'm1' })
      const { useCoverGeneration } = await fresh()
      const cover = useCoverGeneration()

      await cover.openFor('正文/第一章.md')

      expect(providerListMock).toHaveBeenCalledTimes(1)
      expect(cover.visible.value).toBe(true)
      expect(cover.providers.value).toEqual(providers)
      expect(cover.defaultImageModelId.value).toBe('m1')
      expect(cover.sourcePath.value).toBe('正文/第一章.md')
    })

    it('providerList 拒绝时 console.error 留痕、toast 报错且不打开对话框；checking 复位后可重试', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
      providerListMock.mockRejectedValueOnce(new Error('ipc down'))
      const { useCoverGeneration } = await fresh()
      const cover = useCoverGeneration()

      await cover.openFor('正文/第一章.md')

      expect(consoleError).toHaveBeenCalledWith('[useCoverGeneration] 图像供应商配置读取失败:', expect.any(Error))
      expect(errorSpy).toHaveBeenCalledWith('读取图像生成配置失败：ipc down')
      expect(cover.visible.value).toBe(false)
      expect(cover.sourcePath.value).toBeNull()

      // finally 复位 checking：失败后再次触发入口可重新发起校验（成功即打开）
      providerListMock.mockResolvedValueOnce({ providers: [provider()], defaultImageModelId: 'm1' })
      await cover.openFor('正文/第一章.md')
      expect(providerListMock).toHaveBeenCalledTimes(2)
      expect(cover.visible.value).toBe(true)
    })

    it('providers 为空数组时按统一文案告警且不打开', async () => {
      providerListMock.mockResolvedValue({ providers: [], defaultImageModelId: 'm1' })
      const { useCoverGeneration } = await fresh()
      const cover = useCoverGeneration()

      await cover.openFor()

      expect(warningSpy).toHaveBeenCalledWith(C().imageGeneration.notConfiguredMessage)
      expect(cover.visible.value).toBe(false)
      expect(cover.sourcePath.value).toBeNull()
    })

    it('有供应商但未设默认图像模型（defaultImageModelId 为 null）时按「去设默认」文案拒绝打开', async () => {
      providerListMock.mockResolvedValue({ providers: [provider()], defaultImageModelId: null })
      const { useCoverGeneration } = await fresh()
      const cover = useCoverGeneration()

      await cover.openFor()

      // 供应商与模型都已添加，文案不得再让用户去「添加供应商与模型」
      expect(warningSpy).toHaveBeenCalledWith(C().imageGeneration.noDefaultModelMessage)
      expect(warningSpy).not.toHaveBeenCalledWith(C().imageGeneration.notConfiguredMessage)
      expect(cover.visible.value).toBe(false)
    })

    it('有供应商且 defaultImageModelId 为空串时同样按「去设默认」文案拒绝', async () => {
      providerListMock.mockResolvedValue({ providers: [provider()], defaultImageModelId: '' })
      const { useCoverGeneration } = await fresh()
      const cover = useCoverGeneration()

      await cover.openFor()

      expect(warningSpy).toHaveBeenCalledWith(C().imageGeneration.noDefaultModelMessage)
      expect(cover.visible.value).toBe(false)
    })
  })

  describe('响应形状归一', () => {
    it('providers 非数组归一为空清单、defaultImageModelId 缺失归一为 null', async () => {
      providerListMock.mockResolvedValue({ providers: '不是数组' })
      const { useCoverGeneration } = await fresh()
      const cover = useCoverGeneration()

      await cover.openFor()

      expect(cover.providers.value).toEqual([])
      expect(cover.defaultImageModelId.value).toBeNull()
      // 归一后命中未配置守卫：只告警不打开
      expect(warningSpy).toHaveBeenCalledWith(C().imageGeneration.notConfiguredMessage)
      expect(cover.visible.value).toBe(false)
    })
  })

  describe('sourcePath 回退激活文本标签', () => {
    it('不传 path 时取当前激活文本标签的路径', async () => {
      providerListMock.mockResolvedValue({ providers: [provider()], defaultImageModelId: 'm1' })
      const { useCoverGeneration, editor } = await fresh()
      editor.tabs.push(
        { id: 'a.md', name: 'a.md', path: '正文/a.md', fileType: 'markdown', dirty: false, kind: 'file' },
        { id: 'b.md', name: 'b.md', path: '正文/b.md', fileType: 'markdown', dirty: false },
      )
      editor.activeTabId = 'b.md'
      const cover = useCoverGeneration()

      await cover.openFor()

      expect(cover.sourcePath.value).toBe('正文/b.md')
      expect(cover.visible.value).toBe(true)
    })

    it('无标签/激活 diff 或 image 标签时回退为 null（空白提示词起步）', async () => {
      providerListMock.mockResolvedValue({ providers: [provider()], defaultImageModelId: 'm1' })
      const { useCoverGeneration, editor } = await fresh()
      const cover = useCoverGeneration()

      // 无任何标签
      await cover.openFor()
      expect(cover.sourcePath.value).toBeNull()
      expect(cover.visible.value).toBe(true)
      cover.close()

      // 激活标签是 diff：无提示词语义
      editor.tabs.push({ id: 'diff:1', name: '对比', path: '正文/a.md', fileType: 'markdown', dirty: false, kind: 'diff' })
      editor.activeTabId = 'diff:1'
      await cover.openFor()
      expect(cover.sourcePath.value).toBeNull()
      cover.close()

      // 激活标签是 image：同样回退 null
      editor.tabs.push({ id: 'img.png', name: 'img.png', path: '设计/img.png', fileType: 'markdown', dirty: false, kind: 'image' })
      editor.activeTabId = 'img.png'
      await cover.openFor()
      expect(cover.sourcePath.value).toBeNull()
      expect(cover.visible.value).toBe(true)
    })

    it('显式传入 path 时优先于激活标签回退', async () => {
      providerListMock.mockResolvedValue({ providers: [provider()], defaultImageModelId: 'm1' })
      const { useCoverGeneration, editor } = await fresh()
      editor.tabs.push({ id: 'a.md', name: 'a.md', path: '正文/a.md', fileType: 'markdown', dirty: false })
      editor.activeTabId = 'a.md'
      const cover = useCoverGeneration()

      await cover.openFor('正文/显式来源.md')

      expect(cover.sourcePath.value).toBe('正文/显式来源.md')
    })
  })

  describe('重入守卫', () => {
    it('对话框已打开时重复触发直接返回，不再发起 IPC', async () => {
      providerListMock.mockResolvedValue({ providers: [provider()], defaultImageModelId: 'm1' })
      const { useCoverGeneration } = await fresh()
      const cover = useCoverGeneration()

      await cover.openFor('a.md')
      await cover.openFor('b.md')

      expect(providerListMock).toHaveBeenCalledTimes(1)
      expect(cover.sourcePath.value).toBe('a.md')
    })

    it('校验在途时连点只发起一次 IPC，落定后正常打开', async () => {
      const deferred = Promise.withResolvers<{ providers: ImageProviderInfo[]; defaultImageModelId: string }>()
      providerListMock.mockReturnValue(deferred.promise)
      const { useCoverGeneration } = await fresh()
      const cover = useCoverGeneration()

      const first = cover.openFor('a.md')
      const second = cover.openFor('b.md')
      expect(providerListMock).toHaveBeenCalledTimes(1)

      deferred.resolve({ providers: [provider()], defaultImageModelId: 'm1' })
      await Promise.all([first, second])

      expect(cover.visible.value).toBe(true)
      expect(cover.sourcePath.value).toBe('a.md')
    })
  })

  describe('close 与模块级单例', () => {
    it('close 置 visible 为 false', async () => {
      providerListMock.mockResolvedValue({ providers: [provider()], defaultImageModelId: 'm1' })
      const { useCoverGeneration } = await fresh()
      const cover = useCoverGeneration()

      await cover.openFor('a.md')
      cover.close()

      expect(cover.visible.value).toBe(false)
    })

    it('多次调用 useCoverGeneration 共享同一份状态（入口与对话框跨实例共享）', async () => {
      providerListMock.mockResolvedValue({ providers: [provider()], defaultImageModelId: 'm1' })
      const { useCoverGeneration } = await fresh()
      const a = useCoverGeneration()
      const b = useCoverGeneration()

      expect(a.visible).toBe(b.visible)
      expect(a.sourcePath).toBe(b.sourcePath)
      await a.openFor('a.md')
      expect(b.visible.value).toBe(true)
      expect(b.sourcePath.value).toBe('a.md')
      b.close()
      expect(a.visible.value).toBe(false)
    })
  })
})
