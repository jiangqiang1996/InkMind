import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => unknown>(),
  manager: null as any,
  managerUninstall: vi.fn(),
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: any[]) => unknown) => {
      h.handlers.set(channel, handler)
    },
  },
}))

vi.mock('../../../src/main/snip/snip-manager.js', () => {
  class SnipManager {
    host: any
    install = vi.fn()
    shutdown = vi.fn()
    startCapture = vi.fn(async () => ({ started: true }))
    getSession = vi.fn(() => ({ image: 'data:image/png;base64,AA', viewport: { width: 800, height: 600 }, initialRect: { x: 0, y: 0, width: 10, height: 10 } }))
    readyOverlay = vi.fn(() => ({ success: true }))
    confirmSelection = vi.fn(async () => ({ success: true }))
    cancelSelection = vi.fn(() => ({ success: true }))
    getPinState = vi.fn(() => ({ image: 'data:image/png;base64,AA' }))
    readyPin = vi.fn(() => ({ success: true }))
    focusPin = vi.fn(() => ({ success: true }))
    movePin = vi.fn(() => ({ success: true }))
    showPinMenu = vi.fn(() => ({ success: true }))
    closePin = vi.fn(() => ({ success: true }))
    constructor(host: any) {
      this.host = host
      this.install.mockImplementation(() => { this.host.onAllPrimaryWindowsClosed(() => {}) })
      h.manager = this
    }
  }
  return { SnipManager }
})

import { C } from '@shared/app-config'
import { registerSnipIpc, shutdownSnipFeature } from '../../../src/main/ipc/snip.js'

const channels = C().ipcChannels
const sender = { id: 7 }

function handler(channel: string): (...args: any[]) => any {
  const found = h.handlers.get(channel)
  if (!found) throw new Error(`missing handler ${channel}`)
  return found
}

function fakeWindowManager() {
  return {
    showListWindow: vi.fn(async () => undefined),
    onAllPrimaryWindowsClosed: vi.fn(() => vi.fn()),
  } as any
}

beforeEach(() => {
  shutdownSnipFeature()
  h.handlers.clear()
  h.manager = null
  h.managerUninstall.mockReset()
})

describe('snip IPC', () => {
  it('注册全部频道并安装 manager；窗口宿主钩子委托', async () => {
    const wm = fakeWindowManager()
    registerSnipIpc(wm)
    expect(h.manager).not.toBeNull()
    expect(h.manager.install).toHaveBeenCalledOnce()
    expect(wm.onAllPrimaryWindowsClosed).toHaveBeenCalledWith(expect.any(Function))
    for (const key of [
      'SNIP_START', 'SNIP_SESSION_GET', 'SNIP_READY', 'SNIP_CONFIRM', 'SNIP_CANCEL',
      'PIN_STATE_GET', 'PIN_READY', 'PIN_FOCUS', 'PIN_MOVE', 'PIN_MENU', 'PIN_CLOSE',
    ]) {
      expect(h.handlers.has((channels as any)[key])).toBe(true)
    }
    await h.manager.host.showListWindow()
    expect(wm.showListWindow).toHaveBeenCalledOnce()
  })

  it('选择层频道转发 sender 与参数', async () => {
    registerSnipIpc(fakeWindowManager())
    await expect(handler(channels.SNIP_START)({ sender })).resolves.toEqual({ started: true })
    expect(h.manager.startCapture).toHaveBeenCalledOnce()
    expect(handler(channels.SNIP_SESSION_GET)({ sender })).toEqual(expect.objectContaining({ image: expect.any(String) }))
    expect(h.manager.getSession).toHaveBeenCalledWith(sender)
    expect(handler(channels.SNIP_READY)({ sender })).toEqual({ success: true })
    expect(h.manager.readyOverlay).toHaveBeenCalledWith(sender)
    await expect(handler(channels.SNIP_CONFIRM)({ sender }, { rect: { x: 1, y: 2, width: 30, height: 40 } }))
      .resolves.toEqual({ success: true })
    expect(h.manager.confirmSelection).toHaveBeenCalledWith(sender, { x: 1, y: 2, width: 30, height: 40 })
    expect(handler(channels.SNIP_CANCEL)({ sender })).toEqual({ success: true })
    expect(h.manager.cancelSelection).toHaveBeenCalledWith(sender)
  })

  it('选区参数非法时入口拒绝且不进入 manager', () => {
    registerSnipIpc(fakeWindowManager())
    const confirm = handler(channels.SNIP_CONFIRM)
    expect(() => confirm({ sender }, null)).toThrow(C().snip.ui.invalidRect)
    expect(() => confirm({ sender }, { rect: { x: 0, y: 0, width: 10 } })).toThrow(C().snip.ui.invalidRect)
    expect(() => confirm({ sender }, { rect: { x: 0, y: 0, width: 10, height: Number.NaN } })).toThrow(C().snip.ui.invalidRect)
    expect(h.manager.confirmSelection).not.toHaveBeenCalled()
  })

  it('贴图频道转发 sender 与坐标；坐标非法入口拒绝', () => {
    registerSnipIpc(fakeWindowManager())
    expect(handler(channels.PIN_STATE_GET)({ sender })).toEqual({ image: expect.any(String) })
    expect(handler(channels.PIN_READY)({ sender })).toEqual({ success: true })
    expect(handler(channels.PIN_FOCUS)({ sender })).toEqual({ success: true })
    expect(handler(channels.PIN_MENU)({ sender })).toEqual({ success: true })
    expect(handler(channels.PIN_CLOSE)({ sender })).toEqual({ success: true })
    expect(handler(channels.PIN_MOVE)({ sender }, { x: 10, y: 20 })).toEqual({ success: true })
    expect(h.manager.movePin).toHaveBeenCalledWith(sender, 10, 20)

    const move = handler(channels.PIN_MOVE)
    expect(() => move({ sender }, null)).toThrow(C().snip.ui.invalidPosition)
    expect(() => move({ sender }, { x: Number.POSITIVE_INFINITY, y: 0 })).toThrow(C().snip.ui.invalidPosition)
    expect(() => move({ sender }, { x: 1 })).toThrow(C().snip.ui.invalidPosition)
  })

  it('shutdown 调用 manager 并清空；未注册时无操作', async () => {
    registerSnipIpc(fakeWindowManager())
    shutdownSnipFeature()
    expect(h.manager.shutdown).toHaveBeenCalledOnce()
    expect(() => handler(channels.SNIP_START)({ sender })).toThrow(C().snip.ui.sessionUnavailable)

    vi.resetModules()
    const fresh = await import('../../../src/main/ipc/snip.js')
    expect(() => fresh.shutdownSnipFeature()).not.toThrow()
  })
})
