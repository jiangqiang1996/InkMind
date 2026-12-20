/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'

const h = vi.hoisted(() => {
  const created: any[] = []
  const allClosedHandlers: Array<() => void> = []
  return {
    created,
    allClosedHandlers,
    throwNextWindow: false,
    loadRejectCount: 0,
    windowIds: 0,
    cursor: { x: 400, y: 300 },
    displays: [
      { id: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, scaleFactor: 1 },
      { id: 2, bounds: { x: 800, y: 0, width: 800, height: 600 }, scaleFactor: 1 },
    ] as any[],
    cropEmpty: false,
    pngEmpty: false,
    appOn: vi.fn((..._args: any[]): void => undefined),
    appRemove: vi.fn((..._args: any[]): void => undefined),
    showMessageBox: vi.fn((..._args: any[]): Promise<void> => Promise.resolve()),
    clipboardWrite: vi.fn((..._args: any[]): Promise<void> => Promise.resolve()),
    registerShortcut: vi.fn((..._args: any[]): boolean => true),
    unregisterShortcut: vi.fn((..._args: any[]): void => undefined),
    writeLog: vi.fn((..._args: any[]): void => undefined),
    captureDisplay: vi.fn((..._args: any[]): Promise<any> => Promise.resolve(fakeImage())),
    showPinMenuMock: vi.fn((..._args: any[]): void => undefined),
    savePinPngMock: vi.fn((..._args: any[]): Promise<string | null> => Promise.resolve('C:\\out\\pin.png')),
    isolatedPreferences: vi.fn((..._args: any[]): Record<string, unknown> => ({ preload: 'preload' })),
    attachNavigationGuards: vi.fn((..._args: any[]): void => undefined),
  }
})

function fakeImage(size: { width: number; height: number } = { width: 1600, height: 1200 }): any {
  return {
    toDataURL: () => 'data:image/png;base64,SHOT',
    getSize: () => size,
    crop: (rect: { width: number; height: number }) => {
      if (h.cropEmpty) {
        return {
          isEmpty: () => true,
          toPNG: () => Buffer.alloc(0),
        }
      }
      return {
        isEmpty: () => false,
        toPNG: () => (h.pngEmpty ? Buffer.alloc(0) : Buffer.from(`png-${rect.width}x${rect.height}`)),
      }
    },
  }
}

vi.mock('electron', () => {
  class FakeWebContents {
    id: number
    private handlers = new Map<string, Array<(...args: any[]) => void>>()

    constructor() {
      this.id = ++h.windowIds
    }

    on(event: string, handler: (...args: any[]) => void): void {
      const list = this.handlers.get(event) ?? []
      list.push(handler)
      this.handlers.set(event, list)
    }

    emit(event: string, ...args: any[]): void {
      for (const handler of this.handlers.get(event) ?? []) handler(...args)
    }
  }

  class FakeBrowserWindow {
    static created = h.created
    options: any
    webContents = new FakeWebContents()
    destroyed = false
    visible = false
    focused = false
    topMost = false
    visibleOnAllWorkspaces = false
    bounds: { x: number; y: number; width: number; height: number }
    loadCalls: Array<{ kind: 'url' | 'file'; value: string }> = []
    calls: string[] = []
    private listeners = new Map<string, Array<(...args: any[]) => void>>()

    constructor(options: any) {
      if (h.throwNextWindow) {
        h.throwNextWindow = false
        throw new Error('window create failed')
      }
      this.options = options
      this.bounds = {
        x: options.x ?? 0,
        y: options.y ?? 0,
        width: options.width ?? 100,
        height: options.height ?? 100,
      }
      h.created.push(this)
    }

    once(event: string, handler: (...args: any[]) => void): this {
      const list = this.listeners.get(event) ?? []
      list.push(handler)
      this.listeners.set(event, list)
      return this
    }

    emit(event: string, ...args: any[]): void {
      const list = this.listeners.get(event) ?? []
      this.listeners.delete(event)
      for (const handler of list) handler(...args)
    }

    isDestroyed(): boolean { return this.destroyed }
    isVisible(): boolean { return this.visible && !this.destroyed }
    getContentBounds(): { x: number; y: number; width: number; height: number } { return { ...this.bounds } }
    getBounds(): { x: number; y: number; width: number; height: number } { return { ...this.bounds } }
    setPosition(x: number, y: number): void { this.calls.push(`setPosition:${x}:${y}`); this.bounds.x = x; this.bounds.y = y }
    show(): void { this.visible = true; this.calls.push('show') }
    showInactive(): void { this.visible = true; this.calls.push('showInactive') }
    hide(): void { this.visible = false; this.calls.push('hide') }
    focus(): void { this.focused = true; this.calls.push('focus') }
    moveTop(): void { this.calls.push('moveTop') }
    setAlwaysOnTop(value: boolean, level?: string): void { this.topMost = value; this.calls.push(`alwaysOnTop:${value}:${level ?? ''}`) }
    setVisibleOnAllWorkspaces(value: boolean): void { this.visibleOnAllWorkspaces = value }
    destroy(): void {
      if (this.destroyed) return
      this.destroyed = true
      this.visible = false
      this.calls.push('destroy')
      this.emit('closed')
    }

    loadFile(file: string): Promise<void> {
      this.loadCalls.push({ kind: 'file', value: file })
      if (h.loadRejectCount > 0) {
        h.loadRejectCount -= 1
        return Promise.reject(new Error('load fail'))
      }
      return Promise.resolve()
    }

    loadURL(url: string): Promise<void> {
      this.loadCalls.push({ kind: 'url', value: url })
      if (h.loadRejectCount > 0) {
        h.loadRejectCount -= 1
        return Promise.reject(new Error('load fail'))
      }
      return Promise.resolve()
    }
  }

  class FakeClipboardItem {
    items: Record<string, unknown>
    constructor(items: Record<string, unknown>) { this.items = items }
  }

  return {
    app: { on: (...args: any[]) => h.appOn(...args), removeListener: (...args: any[]) => h.appRemove(...args) },
    BrowserWindow: FakeBrowserWindow,
    ClipboardItem: FakeClipboardItem,
    clipboard: { write: (...args: any[]) => h.clipboardWrite(...args) },
    dialog: { showMessageBox: (...args: any[]) => h.showMessageBox(...args) },
    globalShortcut: {
      register: (...args: any[]) => h.registerShortcut(...args),
      unregister: (...args: any[]) => h.unregisterShortcut(...args),
    },
    screen: {
      getCursorScreenPoint: () => h.cursor,
      getDisplayNearestPoint: () => h.displays[0],
      getAllDisplays: () => h.displays,
    },
  }
})

vi.mock('../../../../src/main/snip/capture.js', () => {
  class SnipCaptureError extends Error {
    failure: string
    detail: unknown
    constructor(failure: string, detail?: unknown) {
      super(failure)
      this.failure = failure
      this.detail = detail
    }
  }
  return {
    captureDisplay: (...args: any[]) => h.captureDisplay(...args),
    SnipCaptureError,
  }
})

vi.mock('../../../../src/main/snip/pin-menu.js', () => ({
  showPinMenu: (...args: any[]) => h.showPinMenuMock(...args),
  savePinPng: (...args: any[]) => h.savePinPngMock(...args),
}))

vi.mock('../../../../src/main/window-manager.js', () => ({
  OUT_ROOT: 'C:\\out',
  isolatedWebPreferences: (...args: any[]) => h.isolatedPreferences(...args),
  attachNavigationGuards: (...args: any[]) => h.attachNavigationGuards(...args),
}))

vi.mock('../../../../src/main/logger.js', () => ({ writeLog: (...args: any[]) => h.writeLog(...args) }))

import { C } from '@shared/app-config'
import { SnipManager, type SnipWindowHost } from '../../../../src/main/snip/snip-manager.js'
import { SnipCaptureError } from '../../../../src/main/snip/capture.js'

let manager: SnipManager
let host: SnipWindowHost & { showListWindow: ReturnType<typeof vi.fn>; onAllPrimaryWindowsClosed: ReturnType<typeof vi.fn> }
let allClosed: (() => void) | null = null

function resetState(): void {
  h.created.length = 0
  h.allClosedHandlers.length = 0
  h.throwNextWindow = false
  h.loadRejectCount = 0
  h.windowIds = 0
  h.cursor = { x: 400, y: 300 }
  h.cropEmpty = false
  h.pngEmpty = false
  h.appOn.mockReset()
  h.appRemove.mockReset()
  h.showMessageBox.mockReset().mockResolvedValue(undefined)
  h.clipboardWrite.mockReset().mockResolvedValue(undefined)
  h.registerShortcut.mockReset().mockReturnValue(true)
  h.unregisterShortcut.mockReset()
  h.writeLog.mockReset()
  h.captureDisplay.mockReset().mockResolvedValue(fakeImage())
  h.showPinMenuMock.mockReset()
  h.savePinPngMock.mockReset().mockResolvedValue('C:\\out\\pin.png')
  h.isolatedPreferences.mockClear()
  h.attachNavigationGuards.mockClear()
  allClosed = null
}

beforeEach(() => {
  resetState()
  host = {
    showListWindow: vi.fn(async () => undefined),
    onAllPrimaryWindowsClosed: vi.fn((handler: () => void) => {
      allClosed = handler
      h.allClosedHandlers.push(handler)
      return () => {
        allClosed = null
      }
    }),
  }
  manager = new SnipManager(host, 'win32')
})

afterEach(() => {
  vi.useRealTimers()
  manager.shutdown()
  delete process.env.ELECTRON_RENDERER_URL
})

function lastWindow(): any {
  return h.created[h.created.length - 1]
}

async function beginCapture(): Promise<any> {
  const result = await manager.startCapture()
  expect(result.started).toBe(true)
  const overlay = lastWindow()
  expect(manager.readyOverlay(overlay.webContents)).toEqual({ success: true })
  return overlay
}

function validRect() {
  return { x: 100, y: 100, width: 200, height: 150 }
}

async function createPinned(): Promise<any> {
  const overlay = await beginCapture()
  const result = await manager.confirmSelection(overlay.webContents, validRect())
  expect(result.success).toBe(true)
  const pin = lastWindow()
  expect(manager.readyPin(pin.webContents)).toEqual({ success: true })
  return pin
}

describe('SnipManager · 安装与快捷键', () => {
  it('安装注册全局快捷键/主窗口钩子/will-quit，幂等', () => {
    manager.install()
    expect(h.registerShortcut).toHaveBeenCalledWith(C().snip.shortcut, expect.any(Function))
    expect(h.appOn).toHaveBeenCalledWith('will-quit', expect.any(Function))
    expect(host.onAllPrimaryWindowsClosed).toHaveBeenCalledOnce()
    manager.install()
    expect(h.registerShortcut).toHaveBeenCalledOnce()
    expect(h.appOn).toHaveBeenCalledOnce()
  })

  it('快捷键触发即开始截图；截图启动失败置前列表窗', async () => {
    manager.install()
    const callback = h.registerShortcut.mock.calls[0][1] as () => void
    const start = vi.spyOn(manager, 'startCapture').mockResolvedValue({ started: true })
    callback()
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce())

    start.mockClear()
    start.mockRejectedValueOnce(new Error('capture failed'))
    callback()
    await vi.waitFor(() => expect(host.showListWindow).toHaveBeenCalledOnce())
    expect(start).toHaveBeenCalledOnce()
  })

  it('快捷键注册失败/抛异常只留痕；will-quit 注销', () => {
    h.registerShortcut.mockReturnValue(false)
    manager.install()
    expect(h.writeLog).toHaveBeenCalledWith('warn', 'main', expect.stringContaining('注册失败'))
    const failedQuit = h.appOn.mock.calls.find(call => call[0] === 'will-quit')![1] as () => void
    failedQuit()
    expect(h.unregisterShortcut).not.toHaveBeenCalled()

    resetState()
    manager = new SnipManager(host, 'win32')
    manager.install()
    const willQuit = h.appOn.mock.calls.find(call => call[0] === 'will-quit')![1] as () => void
    willQuit()
    expect(h.unregisterShortcut).toHaveBeenCalledWith(C().snip.shortcut)

    resetState()
    manager = new SnipManager(host, 'win32')
    h.registerShortcut.mockImplementationOnce(() => { throw new Error('register boom') })
    manager.install()
    expect(h.writeLog).toHaveBeenCalledWith('warn', 'main', expect.stringContaining('注册异常'))
  })

  it('注销抛异常只留痕；shutdown 幂等并清理事件/钩子', () => {
    manager.install()
    h.unregisterShortcut.mockImplementationOnce(() => { throw new Error('unregister boom') })
    manager.shutdown()
    expect(h.writeLog).toHaveBeenCalledWith('warn', 'main', expect.stringContaining('注销失败'))
    expect(h.appRemove).toHaveBeenCalledWith('will-quit', expect.any(Function))
    manager.shutdown()
    expect(h.appRemove).toHaveBeenCalledOnce()
  })

  it('主窗口全关（Windows）收起选择层与贴图；macOS 保留到真正退出', async () => {
    manager.install()
    const pin = await createPinned()
    expect(allClosed).not.toBeNull()
    allClosed!()
    expect(pin.destroyed).toBe(true)

    resetState()
    manager = new SnipManager(host, 'darwin')
    manager.install()
    const macPin = await createPinned()
    expect(macPin.calls).toContain('alwaysOnTop:true:screen-saver')
    expect(macPin.visibleOnAllWorkspaces).toBe(true)
    allClosed!()
    expect(macPin.destroyed).toBe(false)
    manager.shutdown()
    expect(macPin.destroyed).toBe(true)
  })

  it('空快捷键跳过注册（右上角按钮仍可用）', () => {
    manager = new SnipManager(host, 'win32', '')
    manager.install()
    expect(h.registerShortcut).not.toHaveBeenCalled()
    expect(h.writeLog).toHaveBeenCalledWith('info', 'main', expect.stringContaining('快捷键为空'))
  })

  it('截图启动失败且置前列表失败时留痕，不抛到主进程', async () => {
    manager.install()
    const callback = h.registerShortcut.mock.calls[0][1] as () => void
    vi.spyOn(manager, 'startCapture').mockRejectedValueOnce(new Error('capture failed'))
    host.showListWindow.mockRejectedValueOnce(new Error('show fail'))
    callback()
    await vi.waitFor(() => {
      expect(h.writeLog).toHaveBeenCalledWith('warn', 'main', expect.stringContaining('截图提示置前失败'))
    })
  })

  it('已销毁实例不再触发开始/安装', async () => {
    manager.shutdown()
    manager.install()
    expect(h.registerShortcut).not.toHaveBeenCalled()
    const start = vi.spyOn(manager, 'startCapture')
    await manager.startCapture()
    expect(h.captureDisplay).not.toHaveBeenCalled()
    expect(start).toHaveBeenCalled()
  })
})

describe('SnipManager · 抓屏与选择层', () => {
  it('抓屏成功创建全屏选择层并返回会话；重复触发忽略', async () => {
    const result = await manager.startCapture()
    expect(result).toEqual({ started: true })
    const overlay = lastWindow()
    expect(overlay.options).toMatchObject({
      x: 0, y: 0, width: 800, height: 600, frame: false, show: false,
      skipTaskbar: true, alwaysOnTop: true,
    })
    expect(overlay.loadCalls[0]).toMatchObject({ kind: 'file', value: expect.stringContaining('snip.html') })
    expect(h.attachNavigationGuards).toHaveBeenCalledOnce()
    expect(overlay.visible).toBe(false)
    expect(await manager.startCapture()).toEqual({ started: false })

    const session = manager.getSession(overlay.webContents)
    expect(session.image).toContain('data:image/png')
    expect(session.viewport).toEqual({ width: 800, height: 600 })
    expect(session.initialRect).toEqual({ x: 272, y: 210, width: 256, height: 180 })
  })

  it('readyOverlay 显示并聚焦；错误 sender 一律拒绝', async () => {
    const overlay = await beginCapture()
    expect(overlay.calls).toContain('show')
    expect(overlay.focused).toBe(true)
    expect(() => manager.getSession({ id: 999 } as never)).toThrow(C().snip.ui.sessionUnavailable)
    expect(() => manager.readyOverlay({ id: 999 } as never)).toThrow(C().snip.ui.sessionUnavailable)
    expect(() => manager.cancelSelection({ id: 999 } as never)).toThrow(C().snip.ui.sessionUnavailable)
    await expect(manager.confirmSelection({ id: 999 } as never, validRect())).rejects.toThrow(C().snip.ui.sessionUnavailable)
  })

  it('开发态用 dev server 加载 snip.html', async () => {
    process.env.ELECTRON_RENDERER_URL = 'http://localhost:5173/'
    await manager.startCapture()
    const overlay = lastWindow()
    expect(overlay.loadCalls[0]).toEqual({ kind: 'url', value: 'http://localhost:5173/snip.html' })
  })

  it('选择层首次加载失败会重试一次，重试成功则会话继续可用', async () => {
    h.loadRejectCount = 1
    const overlay = await beginCapture()
    await vi.waitFor(() => expect(overlay.loadCalls).toHaveLength(2))
    expect(h.writeLog).toHaveBeenCalledWith('error', 'main', expect.stringContaining('加载失败，重试一次'))
    expect(overlay.destroyed).toBe(false)
    expect(manager.getSession(overlay.webContents).viewport).toEqual({ width: 800, height: 600 })
    expect(h.showMessageBox).not.toHaveBeenCalled()
  })

  it('选择层就绪超时：取消本次截图并提示选择层未能打开', async () => {
    vi.useFakeTimers()
    await manager.startCapture()
    const overlay = lastWindow()
    await vi.advanceTimersByTimeAsync(C().snip.capture.overlayReadyTimeoutMs)
    expect(overlay.destroyed).toBe(true)
    expect(h.showMessageBox).toHaveBeenCalledWith({
      type: 'error',
      title: C().snip.ui.captureFailedTitle,
      message: C().snip.ui.overlayLoadFailedBody,
    })
  })

  it('选择层渲染进程崩溃：立刻收口会话并提示（不留无法交互的全屏空白幕布）', async () => {
    const overlay = await beginCapture()
    overlay.webContents.emit('render-process-gone')
    expect(overlay.destroyed).toBe(true)
    expect(h.showMessageBox).toHaveBeenCalledWith({
      type: 'error',
      title: C().snip.ui.captureFailedTitle,
      message: C().snip.ui.overlayLoadFailedBody,
    })
  })

  it('选择层两次加载失败：立即取消会话并提示选择层未能打开（不再等就绪超时）', async () => {
    vi.useFakeTimers()
    h.loadRejectCount = 2
    await manager.startCapture()
    // 只推进微任务：提示必须来自加载失败回调，而不是就绪超时定时器
    await vi.advanceTimersByTimeAsync(0)
    expect(lastWindow().destroyed).toBe(true)
    expect(h.showMessageBox).toHaveBeenCalledWith({
      type: 'error',
      title: C().snip.ui.captureFailedTitle,
      message: C().snip.ui.overlayLoadFailedBody,
    })
  })

  it('抓屏失败分档提示：权限/无源/未知；不创建选择层', async () => {
    for (const [failure, expectedReason] of [
      ['permission', C().snip.ui.screenPermissionBody],
      ['no-source', C().snip.ui.noDisplaySource],
      ['unknown', C().snip.ui.captureFailedBody],
    ] as const) {
      resetState()
      manager = new SnipManager(host, 'win32')
      h.captureDisplay.mockRejectedValueOnce(new SnipCaptureError(failure))
      const result = await manager.startCapture()
      expect(result).toEqual({ started: false, reason: expectedReason })
      expect(h.created).toHaveLength(0)
      expect(h.showMessageBox).toHaveBeenCalledOnce()
    }
  })

  it('抓屏前隐藏旧贴图并在失败后恢复；成功后取消也恢复', async () => {
    const oldPin = await createPinned()
    oldPin.calls = []
    const overlay = await beginCapture()
    expect(oldPin.calls).toContain('hide')
    expect(overlay.visible).toBe(true)
    manager.cancelSelection(overlay.webContents)
    expect(oldPin.calls).toContain('showInactive')
  })

  it('选择层被外部关闭时清理会话并恢复贴图', async () => {
    const oldPin = await createPinned()
    const overlay = await beginCapture()
    overlay.destroy()
    expect(() => manager.getSession(overlay.webContents)).toThrow(C().snip.ui.sessionUnavailable)
    expect(oldPin.visible).toBe(true)
  })

  it('选择层未就绪即被外部关闭时清掉就绪定时器', async () => {
    await manager.startCapture()
    const overlay = lastWindow()
    overlay.destroy()
    expect(h.writeLog).toHaveBeenCalledWith('info', 'main', '截图选择层已关闭')
  })

  it('抓屏失败提示框自身异常时只留日志', async () => {
    h.captureDisplay.mockRejectedValueOnce(new SnipCaptureError('unknown'))
    h.showMessageBox.mockRejectedValueOnce(new Error('dialog fail'))
    await manager.startCapture()
    await vi.waitFor(() => {
      expect(h.writeLog).toHaveBeenCalledWith('warn', 'main', expect.stringContaining('截图失败提示框异常'))
    })
  })

  it('窗口创建失败与抓屏期间退出都能收口并提示', async () => {
    h.throwNextWindow = true
    expect(await manager.startCapture()).toMatchObject({ started: false })
    expect(h.showMessageBox).toHaveBeenCalled()

    resetState()
    manager = new SnipManager(host, 'win32')
    let resolveCapture!: (value: any) => void
    h.captureDisplay.mockReturnValue(new Promise(resolve => { resolveCapture = resolve }))
    const pending = manager.startCapture()
    await Promise.resolve()
    manager.shutdown()
    resolveCapture(fakeImage())
    await expect(pending).resolves.toEqual({ started: false })
  })
})

describe('SnipManager · 确认/取消与贴图', () => {
  it('确认选区：裁剪、复制剪贴板、在选区原位创建贴图并关闭选择层', async () => {
    const overlay = await beginCapture()
    const result = await manager.confirmSelection(overlay.webContents, validRect())
    expect(result).toEqual({ success: true })
    expect(overlay.destroyed).toBe(true)
    const pin = lastWindow()
    expect(pin.options).toMatchObject({
      x: 100, y: 100, width: 200, height: 150,
      transparent: true, frame: false, skipTaskbar: true, alwaysOnTop: true, show: false,
    })
    expect(pin.loadCalls[0]).toMatchObject({ kind: 'file', value: expect.stringContaining('pin.html') })
    expect(h.clipboardWrite).toHaveBeenCalledOnce()
    const items = h.clipboardWrite.mock.calls[0][0] as Array<{ items: Record<string, unknown> }>
    expect(Object.keys(items[0].items)).toEqual(['image/png'])
    expect((items[0].items['image/png'] as Blob).size).toBeGreaterThan(0)

    expect(manager.getPinState(pin.webContents)).toEqual({ image: 'data:image/png;base64,cG5nLTQwMHgzMDA=' })
    expect(manager.readyPin(pin.webContents)).toEqual({ success: true })
    expect(pin.visible).toBe(true)
    expect(manager.focusPin(pin.webContents)).toEqual({ success: true })
    expect(manager.movePin(pin.webContents, 2000, 2000)).toEqual({ success: true })
    expect(pin.bounds.x).toBe(1568)
    expect(pin.bounds.y).toBe(568)
  })

  it('选区过小拒绝；确认期间再次确认拒绝；取消收口', async () => {
    const overlay = await beginCapture()
    await expect(manager.confirmSelection(overlay.webContents, { x: 0, y: 0, width: 4, height: 4 }))
      .resolves.toEqual({ success: false, reason: C().snip.ui.selectionTooSmall })

    let resolveClipboard!: () => void
    h.clipboardWrite.mockReturnValue(new Promise<void>(resolve => { resolveClipboard = resolve }))
    const first = manager.confirmSelection(overlay.webContents, validRect())
    const second = await manager.confirmSelection(overlay.webContents, validRect())
    expect(second).toEqual({ success: false, reason: C().snip.ui.selectionTooSmall })
    manager.cancelSelection(overlay.webContents)
    resolveClipboard()
    expect(await first).toEqual({ success: false, reason: C().snip.ui.sessionUnavailable })
    expect(overlay.destroyed).toBe(true)
    // 取消后不得在剪贴板写入完成时补建贴图窗口
    expect(h.created).toHaveLength(1)
  })

  it('裁剪空图/空 PNG/贴图窗口创建失败都保持选择层可继续操作', async () => {
    for (const setup of [
      () => { h.cropEmpty = true },
      () => { h.pngEmpty = true },
      () => { h.throwNextWindow = true },
    ]) {
      resetState()
      manager = new SnipManager(host, 'win32')
      const overlay = await beginCapture()
      setup()
      const result = await manager.confirmSelection(overlay.webContents, validRect())
      expect(result.success).toBe(false)
      expect(overlay.destroyed).toBe(false)
    }
  })

  it('贴图渲染进程崩溃：收起贴图并提示贴图未能打开', async () => {
    const pin = await createPinned()
    pin.webContents.emit('render-process-gone')
    expect(pin.destroyed).toBe(true)
    expect(h.showMessageBox).toHaveBeenCalledWith({
      type: 'error',
      title: C().snip.ui.pinLoadFailed,
      message: C().snip.ui.pinLoadFailedBody,
    })
  })

  it('贴图页两次加载失败：收起贴图并提示贴图未能打开，抓屏结果不受影响', async () => {
    const overlay = await beginCapture()
    h.loadRejectCount = 2
    const result = await manager.confirmSelection(overlay.webContents, validRect())
    // 选区本身已成功（剪贴板已写入），失败的是贴图窗口的加载
    expect(result).toEqual({ success: true })
    await vi.waitFor(() => expect(h.showMessageBox).toHaveBeenCalledWith({
      type: 'error',
      title: C().snip.ui.pinLoadFailed,
      message: C().snip.ui.pinLoadFailedBody,
    }))
    const pin = lastWindow()
    expect(pin.destroyed).toBe(true)
    // 会话已正常收口（选择层已销毁）
    expect(overlay.destroyed).toBe(true)
  })

  it('剪贴板写入失败不阻断贴图；取消后会话不可用', async () => {
    const overlay = await beginCapture()
    h.clipboardWrite.mockRejectedValueOnce(new Error('clipboard fail'))
    await expect(manager.confirmSelection(overlay.webContents, validRect())).resolves.toEqual({ success: true })
    expect(h.writeLog).toHaveBeenCalledWith('warn', 'main', expect.stringContaining('剪贴板'))
    expect(() => manager.cancelSelection(overlay.webContents)).toThrow(C().snip.ui.sessionUnavailable)
  })

  it('贴图页就绪超时：关闭贴图并提示', async () => {
    vi.useFakeTimers()
    const pin = await createPinnedWithoutReady()
    await vi.advanceTimersByTimeAsync(C().snip.capture.pinReadyTimeoutMs)
    expect(pin.destroyed).toBe(true)
    expect(h.showMessageBox).toHaveBeenCalled()
  })

  it('贴图窗口被外部关闭后从注册表移除', async () => {
    const pin = await createPinned()
    pin.destroy()
    expect(() => manager.getPinState(pin.webContents)).toThrow(C().snip.ui.sessionUnavailable)
  })

  it('右键菜单：另存/关闭动作；保存中不重复弹框；失败弹中文提示', async () => {
    const pin = await createPinned()
    manager.showPinMenu(pin.webContents)
    expect(h.showPinMenuMock).toHaveBeenCalledOnce()
    const labels = h.showPinMenuMock.mock.calls[0][1]
    expect(labels).toEqual({ save: C().snip.ui.pinMenuSave, close: C().snip.ui.pinMenuClose })
    const actions = h.showPinMenuMock.mock.calls[0][2] as { save: () => void; close: () => void }

    let resolveSave!: (value: string) => void
    h.savePinPngMock.mockReturnValueOnce(new Promise(resolve => { resolveSave = resolve }))
    actions.save()
    actions.save()
    expect(h.savePinPngMock).toHaveBeenCalledOnce()
    resolveSave('C:\\out\\pin.png')
    await vi.waitFor(() => expect(h.writeLog).toHaveBeenCalledWith('info', 'main', expect.stringContaining('贴图另存完成')))

    h.savePinPngMock.mockRejectedValueOnce(new Error('save fail'))
    actions.save()
    await vi.waitFor(() => expect(h.showMessageBox).toHaveBeenCalled())
    expect(h.showMessageBox.mock.calls.at(-1)![0]).toBe(pin)

    h.savePinPngMock.mockRejectedValueOnce(new Error('save fail again'))
    h.showMessageBox.mockRejectedValueOnce(new Error('dialog fail'))
    actions.save()
    await vi.waitFor(() => {
      expect(h.writeLog).toHaveBeenCalledWith('warn', 'main', expect.stringContaining('贴图保存失败提示框异常'))
    })

    actions.close()
    expect(pin.destroyed).toBe(true)
  })

  it('关闭单张贴图/全部贴图；错误 sender 拒绝', async () => {
    const pin = await createPinned()
    expect(() => manager.getPinState({ id: 999 } as never)).toThrow(C().snip.ui.sessionUnavailable)
    expect(manager.closePin(pin.webContents)).toEqual({ success: true })
    expect(pin.destroyed).toBe(true)

    const pin2 = await createPinned()
    manager.closeAllPins()
    expect(pin2.destroyed).toBe(true)
  })

  it('shutdown 销毁选择层与全部贴图', async () => {
    const pin = await createPinned()
    const overlay = await beginCapture()
    manager.shutdown()
    expect(pin.destroyed).toBe(true)
    expect(overlay.destroyed).toBe(true)
  })

  it('focusPin 在贴图未显示时不抢焦点', async () => {
    const pin = await createPinnedWithoutReady()
    pin.calls = []
    manager.focusPin(pin.webContents)
    expect(pin.calls).not.toContain('focus')
  })

  it('保存失败但贴图已销毁时不再弹框', async () => {
    const pin = await createPinned()
    manager.showPinMenu(pin.webContents)
    const actions = h.showPinMenuMock.mock.calls[0][2] as { save: () => void }
    let rejectSave!: (err: Error) => void
    h.savePinPngMock.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectSave = reject }))
    actions.save()
    pin.destroy()
    rejectSave(new Error('save after destroy'))
    await Promise.resolve()
    expect(h.showMessageBox).not.toHaveBeenCalled()
  })
})

async function createPinnedWithoutReady(): Promise<any> {
  const overlay = await beginCapture()
  const result = await manager.confirmSelection(overlay.webContents, validRect())
  expect(result.success).toBe(true)
  // 最后创建的是 pin（overlay 已在 confirm 内销毁）
  return lastWindow()
}
