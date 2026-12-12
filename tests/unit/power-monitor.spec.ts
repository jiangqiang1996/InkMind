/**
 * power-monitor 电源事件韧性单测（Electron powerMonitor 桩）：
 * 桌面应用跨睡眠/唤醒的恢复链路——唤醒重建目录监听、睡眠/锁屏/解锁留痕、
 * 安装幂等（重复安装返回同一卸载器，不重复订阅）、卸载摘除全部订阅并允许重新安装。
 * 断言面：powerMonitor.on/off 的事件与处理函数引用、钩子调用、writeLog 留痕。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type * as PowerMonitor from '../../src/main/power-monitor.js'

const h = vi.hoisted(() => ({
  on: vi.fn(),
  off: vi.fn(),
  writeLog: vi.fn(),
}))

vi.mock('electron', () => ({ powerMonitor: { on: h.on, off: h.off } }))
vi.mock('../../src/main/logger.js', () => ({ writeLog: h.writeLog }))

/** 模块级安装标记是单例：每用例取全新模块实例，避免幂等标记跨用例泄漏 */
async function loadModule(): Promise<typeof PowerMonitor> {
  vi.resetModules()
  return await import('../../src/main/power-monitor.js')
}

interface Hooks {
  rearmWatchers: () => void
}

function makeHooks(overrides: Partial<Hooks> = {}): Hooks {
  return { rearmWatchers: vi.fn(), ...overrides }
}

/** 已订阅事件名（按订阅顺序） */
function subscribedEvents(): unknown[] {
  return h.on.mock.calls.map(call => call[0])
}

/** 该事件最近一次订阅的处理函数（on 的第二个实参；重复安装不重复订阅，末次即生效者） */
function handlerFor(event: string): () => void {
  const call = h.on.mock.calls.filter(([name]) => name === event).at(-1)
  if (!call) throw new Error(`事件 ${event} 未订阅`)
  return call[1] as () => void
}

/** writeLog 留痕文本（第三参消息），用于断言留痕而非依赖日志落盘 */
function logTexts(level?: string): string[] {
  return h.writeLog.mock.calls.filter(call => level === undefined || call[0] === level).map(call => String(call[2]))
}

beforeEach(() => {
  vi.resetAllMocks()
})

describe('installPowerMonitor 订阅与幂等', () => {
  it('安装订阅四类电源事件并留痕，返回卸载器', async () => {
    const { installPowerMonitor } = await loadModule()
    const uninstall = installPowerMonitor(makeHooks())

    expect(subscribedEvents()).toEqual(['resume', 'suspend', 'lock-screen', 'unlock-screen'])
    expect(h.writeLog).toHaveBeenCalledWith('info', 'main', '电源事件监听已安装（powerMonitor）')
    expect(typeof uninstall).toBe('function')
  })

  it('重复安装返回同一卸载器且不重复订阅、不换钩子', async () => {
    const { installPowerMonitor } = await loadModule()
    const first = makeHooks()
    const second = makeHooks()
    const uninstall = installPowerMonitor(first)
    const again = installPowerMonitor(second)

    expect(again).toBe(uninstall)
    expect(h.on).toHaveBeenCalledTimes(4)
    // 二次安装的钩子未被接管：唤醒仍走首次安装的钩子
    handlerFor('resume')()
    expect(first.rearmWatchers).toHaveBeenCalledTimes(1)
    expect(second.rearmWatchers).not.toHaveBeenCalled()
  })

  it('卸载摘除全部订阅（处理函数引用与订阅一致）并允许重新安装', async () => {
    const { installPowerMonitor } = await loadModule()
    const uninstall = installPowerMonitor(makeHooks())
    const subscribed = h.on.mock.calls.map(call => [call[0], call[1]])

    uninstall()

    expect(h.off.mock.calls.map(call => [call[0], call[1]])).toEqual(subscribed)
    const next = installPowerMonitor(makeHooks())
    expect(next).not.toBe(uninstall)
    expect(h.on).toHaveBeenCalledTimes(8)
  })
})

describe('电源事件处理', () => {
  it('唤醒重建文件监听', async () => {
    const { installPowerMonitor } = await loadModule()
    const hooks = makeHooks()
    installPowerMonitor(hooks)

    handlerFor('resume')()

    expect(hooks.rearmWatchers).toHaveBeenCalledTimes(1)
    expect(logTexts().some(text => text.includes('系统唤醒'))).toBe(true)
  })

  it('睡眠/锁屏/解锁各自留痕且不触发唤醒钩子', async () => {
    const { installPowerMonitor } = await loadModule()
    const hooks = makeHooks()
    installPowerMonitor(hooks)

    handlerFor('suspend')()
    handlerFor('lock-screen')()
    handlerFor('unlock-screen')()

    expect(logTexts().some(text => text.includes('系统进入睡眠'))).toBe(true)
    expect(logTexts().some(text => text.includes('屏幕锁定'))).toBe(true)
    expect(logTexts().some(text => text.includes('屏幕解锁'))).toBe(true)
    expect(hooks.rearmWatchers).not.toHaveBeenCalled()
  })

  it('唤醒钩子抛错时留痕，不抛到主进程', async () => {
    const { installPowerMonitor } = await loadModule()
    const hooks = makeHooks({
      rearmWatchers: vi.fn(() => { throw new Error('watcher 重建失败') }),
    })
    installPowerMonitor(hooks)

    handlerFor('resume')()

    expect(logTexts('error').some(text => text.includes('唤醒重建文件监听失败') && text.includes('watcher 重建失败'))).toBe(true)
  })

  it('Error 无堆栈与非 Error 抛出值都回退到可读文本留痕', async () => {
    const { installPowerMonitor } = await loadModule()
    const noStack = new Error('watcher 重建失败')
    Object.defineProperty(noStack, 'stack', { value: undefined })
    installPowerMonitor(makeHooks({ rearmWatchers: () => { throw noStack } }))

    handlerFor('resume')()
    expect(logTexts('error').some(text => text.includes('唤醒重建文件监听失败') && text.includes('watcher 重建失败'))).toBe(true)

    h.writeLog.mockClear()
    installPowerMonitor(makeHooks())
    const { installPowerMonitor: reinstall } = await loadModule()
    reinstall(makeHooks({ rearmWatchers: () => { throw '监听句柄不可用' } }))
    handlerFor('resume')()
    expect(logTexts('error').some(text => text.includes('唤醒重建文件监听失败') && text.includes('监听句柄不可用'))).toBe(true)
  })
})
