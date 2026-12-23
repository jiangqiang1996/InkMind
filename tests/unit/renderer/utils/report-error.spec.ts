/**
 * report-error 单测（src/renderer/utils/report-error.ts）：
 * 贴图/截图窗口的异常上报单一实现——Error 取 stack（缺失回退 message）、其它值 String 化；
 * 日志桥异步失败或同步抛错一律吞掉，上报本身绝不二次抛出。
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { reportRendererError } from '@renderer/utils/report-error'

function stubLog(write: unknown): void {
  vi.stubGlobal('window', { inkmind: { log: { write } } })
}

afterEach(() => vi.unstubAllGlobals())

describe('reportRendererError', () => {
  it('Error 转发 stack 到日志桥（带来源）', () => {
    const write = vi.fn(async () => undefined)
    stubLog(write)
    const error = new Error('渲染失败')
    reportRendererError('pin-window', error)
    expect(write).toHaveBeenCalledWith('error', error.stack, 'pin-window')
  })

  it('Error 无 stack 时回退 message', () => {
    const write = vi.fn(async () => undefined)
    stubLog(write)
    const error = new Error('只有消息')
    error.stack = undefined
    reportRendererError('snip-overlay', error)
    expect(write).toHaveBeenCalledWith('error', '只有消息', 'snip-overlay')
  })

  it('非 Error 值 String 化后转发', () => {
    const write = vi.fn(async () => undefined)
    stubLog(write)
    reportRendererError('pin-window', 42)
    expect(write).toHaveBeenCalledWith('error', '42', 'pin-window')
  })

  it('日志桥异步失败被吞掉（不产生未处理拒绝）', async () => {
    const write = vi.fn(() => Promise.reject(new Error('磁盘已满')))
    stubLog(write)
    expect(() => reportRendererError('pin-window', '失败')).not.toThrow()
    await Promise.resolve()
    expect(write).toHaveBeenCalledTimes(1)
  })

  it('日志桥同步抛错不向外传播', () => {
    stubLog(() => { throw new Error('桥接不可用') })
    expect(() => reportRendererError('pin-window', '失败')).not.toThrow()
  })

  it('日志桥缺失（无 window 桥）不向外传播', () => {
    vi.stubGlobal('window', undefined)
    expect(() => reportRendererError('pin-window', '失败')).not.toThrow()
  })
})
