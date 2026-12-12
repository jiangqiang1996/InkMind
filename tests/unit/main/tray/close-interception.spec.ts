/**
 * 托盘收窗拦截（src/main/tray/close-interception.ts）单测：
 * close 事件按 shouldIntercept 裁决 preventDefault + hide；判定与隐藏回调都经注入方传入，
 * 本 spec 用 EventEmitter 桩覆盖全部判定分支（不拉起真实 BrowserWindow）。
 */
import { describe, it, expect, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { attachTrayCloseInterception } from '../../../../src/main/tray/close-interception.js'

/** BrowserWindow 桩：只提供 close 事件源与 hide；类型断言绕过 Electron 全量形状 */
function makeWindow(): Electron.BrowserWindow & EventEmitter {
  const win = new EventEmitter() as unknown as Electron.BrowserWindow & EventEmitter
  ;(win as unknown as { hide: ReturnType<typeof vi.fn> }).hide = vi.fn()
  return win
}

function makeCloseEvent(): { preventDefault: ReturnType<typeof vi.fn> } {
  return { preventDefault: vi.fn() }
}

function hideOf(win: Electron.BrowserWindow & EventEmitter): ReturnType<typeof vi.fn> {
  return (win as unknown as { hide: ReturnType<typeof vi.fn> }).hide
}

describe('attachTrayCloseInterception', () => {
  it('shouldIntercept 为 true：preventDefault + hide + onHide 回调', () => {
    const win = makeWindow()
    const onHide = vi.fn()
    attachTrayCloseInterception(win, { shouldIntercept: () => true, onHide })
    const event = makeCloseEvent()
    win.emit('close', event)
    expect(event.preventDefault).toHaveBeenCalledTimes(1)
    expect(hideOf(win)).toHaveBeenCalledTimes(1)
    expect(onHide).toHaveBeenCalledTimes(1)
  })

  it('shouldIntercept 为 false（托盘关闭或退出中）：不拦截，窗口照常关闭', () => {
    const win = makeWindow()
    const onHide = vi.fn()
    attachTrayCloseInterception(win, { shouldIntercept: () => false, onHide })
    const event = makeCloseEvent()
    win.emit('close', event)
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(hideOf(win)).not.toHaveBeenCalled()
    expect(onHide).not.toHaveBeenCalled()
  })

  it('多次 close 事件逐次裁决（判定结果可随状态翻转）', () => {
    const win = makeWindow()
    let intercept = false
    const onHide = vi.fn()
    attachTrayCloseInterception(win, { shouldIntercept: () => intercept, onHide })
    const first = makeCloseEvent()
    win.emit('close', first)
    expect(first.preventDefault).not.toHaveBeenCalled()
    intercept = true
    const second = makeCloseEvent()
    win.emit('close', second)
    expect(second.preventDefault).toHaveBeenCalledTimes(1)
    expect(hideOf(win)).toHaveBeenCalledTimes(1)
    expect(onHide).toHaveBeenCalledTimes(1)
  })
})
