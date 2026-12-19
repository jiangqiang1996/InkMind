import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { effectScope } from 'vue'
import { C } from '@shared/app-config'
import { useSaveTimers, type SaveScheduler } from '@/renderer/composables/useSaveTimers'

// Provide window global for the composable (vitest node environment lacks it).
// 模块级赋值、整个文件生效；vi.useFakeTimers 会替换全局定时器，window.setTimeout 与 globalThis.setTimeout 指向同一被替换实现
(globalThis as unknown as { window: typeof globalThis & { inkmind?: { log?: { write: typeof logWrite } } } }).window = globalThis

/** 防抖保存失败的日志桥桩：留痕必须同时落文件日志（控制台不落盘时靠它取证） */
const logWrite = vi.fn().mockResolvedValue(undefined)
;(globalThis as unknown as { window: typeof globalThis & { inkmind?: { log?: { write: typeof logWrite } } } }).window.inkmind = { log: { write: logWrite } } as never

let scheduler: SaveScheduler
describe('useSaveTimers', () => {

  beforeEach(() => {
    vi.useFakeTimers()
    logWrite.mockClear()
    scheduler = useSaveTimers()
  })

  afterEach(() => {
    // 先冲刷挂起定时器再恢复真实时钟，避免未推进的定时器泄漏到测试之外
    vi.runAllTimers()
    vi.useRealTimers()
  })

  describe('schedule', () => {
    it('returns version 1 on first call for a key', () => {
      const version = scheduler.schedule('key1', vi.fn())
      expect(version).toBe(1)
    })

    it('increments version on subsequent calls for the same key', () => {
      const v1 = scheduler.schedule('key1', vi.fn())
      const v2 = scheduler.schedule('key1', vi.fn())
      const v3 = scheduler.schedule('key1', vi.fn())
      expect(v1).toBe(1)
      expect(v2).toBe(2)
      expect(v3).toBe(3)
    })

    it('uses a single monotonic version counter across keys', () => {
      const v1 = scheduler.schedule('a', vi.fn())
      const v2 = scheduler.schedule('b', vi.fn())
      const v1b = scheduler.schedule('a', vi.fn())
      // 版本号跨键共用一条单调序列：不同键的任务版本永不相等，isCurrent 不会跨键误判
      expect(v1).toBe(1)
      expect(v2).toBe(2)
      expect(v1b).toBe(3)
    })

    it('clear 后重新调度不复用旧版本号（旧异步写入不能冒充最新任务）', () => {
      const first = scheduler.schedule('key1', vi.fn())
      scheduler.clear('key1')
      const second = scheduler.schedule('key1', vi.fn())
      expect(second).toBeGreaterThan(first)
      // 旧任务被 clear 取消；即便旧句柄仍在途，isCurrent 也不再认它
      expect(scheduler.isCurrent('key1', first)).toBe(false)
      expect(scheduler.isCurrent('key1', second)).toBe(true)
    })


    it('executes the task after the default delay', async () => {
      const task = vi.fn()
      scheduler.schedule('key1', task)
      expect(task).not.toHaveBeenCalled()
      // 钉住默认防抖窗口下界（DEFAULT_SAVE_DELAY=300）：299ms 不执行，300ms 执行
      await vi.advanceTimersByTimeAsync(299)
      expect(task).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(task).toHaveBeenCalledTimes(1)
    })

    it('executes the task with the correct version number', async () => {
      const task = vi.fn()
      const version = scheduler.schedule('key1', task)
      await vi.advanceTimersByTimeAsync(300)
      expect(task).toHaveBeenCalledWith(version)
    })

    it('executes the task after a custom delay', async () => {
      const task = vi.fn()
      scheduler.schedule('key1', task, 500)
      await vi.advanceTimersByTimeAsync(499)
      expect(task).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(task).toHaveBeenCalledTimes(1)
    })

    it('only executes the latest task when scheduled rapidly for the same key', async () => {
      const task1 = vi.fn()
      const task2 = vi.fn()
      scheduler.schedule('key1', task1)
      scheduler.schedule('key1', task2)
      await vi.advanceTimersByTimeAsync(600)
      // 第二次调度清除了第一个定时器：行为验证（替代对 clearTimeout 参数形状的断言）
      expect(task1).not.toHaveBeenCalled()
      expect(task2).toHaveBeenCalledTimes(1)
    })
  })

  describe('isCurrent', () => {
    it('returns true for the latest version', () => {
      const version = scheduler.schedule('key1', vi.fn())
      expect(scheduler.isCurrent('key1', version)).toBe(true)
    })

    it('returns false for a stale version', () => {
      const v1 = scheduler.schedule('key1', vi.fn())
      scheduler.schedule('key1', vi.fn())
      expect(scheduler.isCurrent('key1', v1)).toBe(false)
    })

    it('returns false for an unknown key', () => {
      expect(scheduler.isCurrent('nonexistent', 1)).toBe(false)
    })

    it('returns false after the timer is cleared', () => {
      const version = scheduler.schedule('key1', vi.fn())
      scheduler.clear('key1')
      expect(scheduler.isCurrent('key1', version)).toBe(false)
    })
  })

  describe('clear', () => {
    it('prevents the task from executing', async () => {
      const task = vi.fn()
      scheduler.schedule('key1', task)
      scheduler.clear('key1')
      await vi.advanceTimersByTimeAsync(300)
      expect(task).not.toHaveBeenCalled()
    })

    it('留下不可复用的墓碑版本：在途旧写入立即失去 current 身份', () => {
      const version = scheduler.schedule('key1', vi.fn())
      scheduler.clear('key1')
      expect(scheduler.isCurrent('key1', version)).toBe(false)
      // 墓碑占用一个单调版本号：clear 后再调度拿到的版本严格大于墓碑，
      // 在途旧写入的版本号永无可能「复活」成 current
      const next = scheduler.schedule('key1', vi.fn())
      expect(next).toBeGreaterThan(version)
      expect(scheduler.isCurrent('key1', version)).toBe(false)
      expect(scheduler.isCurrent('key1', next)).toBe(true)
    })

    it('is a no-op when clearing an unknown key', async () => {
      // 可观察契约：既有 pending 任务不受未知 key 清理影响，到期仍执行
      const task = vi.fn()
      scheduler.schedule('key1', task)
      expect(() => scheduler.clear('unknown')).not.toThrow()
      await vi.advanceTimersByTimeAsync(300)
      expect(task).toHaveBeenCalledTimes(1)
    })
  })

  describe('cancelPending', () => {
    it('prevents the pending task from executing', async () => {
      const task = vi.fn()
      scheduler.schedule('key1', task)
      scheduler.cancelPending('key1')
      await vi.advanceTimersByTimeAsync(300)
      expect(task).not.toHaveBeenCalled()
    })

    it('keeps the version so isCurrent still returns true', () => {
      const version = scheduler.schedule('key1', vi.fn())
      scheduler.cancelPending('key1')
      expect(scheduler.isCurrent('key1', version)).toBe(true)
    })

    it('is a no-op when cancelling an unknown key', async () => {
      // 可观察契约：既有 pending 任务不受未知 key 取消影响，到期仍执行
      const task = vi.fn()
      scheduler.schedule('key1', task)
      expect(() => scheduler.cancelPending('unknown')).not.toThrow()
      await vi.advanceTimersByTimeAsync(300)
      expect(task).toHaveBeenCalledTimes(1)
    })
  })

  describe('clearMany', () => {
    it('clears the specified keys while leaving others intact', async () => {
      const task1 = vi.fn()
      const task2 = vi.fn()
      const task3 = vi.fn()
      scheduler.schedule('a', task1)
      scheduler.schedule('b', task2)
      scheduler.schedule('c', task3)
      scheduler.clearMany(['a', 'c'])
      await vi.advanceTimersByTimeAsync(300)
      expect(task1).not.toHaveBeenCalled()
      expect(task3).not.toHaveBeenCalled()
      expect(task2).toHaveBeenCalledTimes(1)
    })

    it('accepts any iterable of keys', async () => {
      const task = vi.fn()
      scheduler.schedule('x', task)
      scheduler.clearMany(new Set(['x']))
      await vi.advanceTimersByTimeAsync(300)
      expect(task).not.toHaveBeenCalled()
    })
  })

  describe('clearAll', () => {
    it('clears every scheduled timer', async () => {
      const task1 = vi.fn()
      const task2 = vi.fn()
      const task3 = vi.fn()
      scheduler.schedule('a', task1)
      scheduler.schedule('b', task2)
      scheduler.schedule('c', task3)
      scheduler.clearAll()
      await vi.advanceTimersByTimeAsync(300)
      expect(task1).not.toHaveBeenCalled()
      expect(task2).not.toHaveBeenCalled()
      expect(task3).not.toHaveBeenCalled()
    })

    it('is a no-op when no timers exist', async () => {
      expect(() => scheduler.clearAll()).not.toThrow()
      // 空 clearAll 不损伤调度能力：之后登记的任务到期仍执行
      const task = vi.fn()
      scheduler.schedule('key1', task)
      await vi.advanceTimersByTimeAsync(300)
      expect(task).toHaveBeenCalledTimes(1)
    })
  })

  describe('task execution cleanup', () => {
    it('removes the timer entry after the task executes', async () => {
      scheduler.schedule('key1', vi.fn())
      await vi.advanceTimersByTimeAsync(300)
      // After the timer fires, the internal timer entry is deleted.
      // Scheduling again starts from the previous version (1) + 1 = 2.
      const newVersion = scheduler.schedule('key1', vi.fn())
      expect(newVersion).toBe(2)
    })

    it('does not remove the version entry after task execution', async () => {
      const version = scheduler.schedule('key1', vi.fn())
      await vi.advanceTimersByTimeAsync(300)
      // The version is NOT deleted by the timer callback — only the timer handle is.
      // isCurrent should still return true for the executed version.
      expect(scheduler.isCurrent('key1', version)).toBe(true)
    })
  })

  describe('任务失败留痕', () => {
    it('task 抛错（同步）时双通道留痕（文件日志 + console.error）且版本号固定', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
      const version = scheduler.schedule('doc-a', () => { throw new Error('write failed') })
      // 不得产生未捕获异常/rejection：到期执行被就地捕获
      await vi.advanceTimersByTimeAsync(C().editor.saveDebounceMs)
      expect(consoleError).toHaveBeenCalledTimes(1)
      expect(consoleError.mock.calls[0][0]).toContain('key=doc-a')
      expect(consoleError.mock.calls[0][0]).toContain(`version=${version}`)
      expect(consoleError.mock.calls[0][1]).toBeInstanceOf(Error)
      // 文件日志同步落盘：控制台不落盘时也能凭日志文件定位防抖保存失败
      expect(logWrite).toHaveBeenCalledWith('error', expect.stringContaining('key=doc-a'), 'use-save-timers')
      expect(logWrite.mock.calls[0][1]).toContain(`version=${version}`)
      expect(logWrite.mock.calls[0][1]).toContain('write failed')
      // 版本号已固定：调用方仍可经 isCurrent 判定这次（失败的）写入是最新版本
      expect(scheduler.isCurrent('doc-a', version)).toBe(true)
      consoleError.mockRestore()
    })

    it('日志桥缺失时保存失败仍按控制台留痕收口（不抛未捕获 rejection）', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
      // 无 window.inkmind.log：失败路径的可选链降级，不得连带抛出
      const withBridge = (globalThis as unknown as { window: typeof globalThis & { inkmind?: { log?: { write: typeof logWrite } } } }).window.inkmind
      delete (globalThis as unknown as { window: typeof globalThis & { inkmind?: { log?: { write: typeof logWrite } } } }).window.inkmind
      try {
        scheduler.schedule('doc-c', () => { throw new Error('bridge missing') })
        await vi.advanceTimersByTimeAsync(C().editor.saveDebounceMs)
        expect(consoleError).toHaveBeenCalledTimes(1)
        expect(consoleError.mock.calls[0][0]).toContain('key=doc-c')
      } finally {
        ;(globalThis as unknown as { window: typeof globalThis & { inkmind?: { log?: { write: typeof logWrite } } } }).window.inkmind = withBridge
        consoleError.mockRestore()
      }
    })

    it('task 返回 rejected Promise 时同样留痕不产生未捕获 rejection', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
      const rejection = new Error('async write failed')
      scheduler.schedule('doc-b', async () => { throw rejection })
      await vi.advanceTimersByTimeAsync(C().editor.saveDebounceMs)
      expect(consoleError).toHaveBeenCalledTimes(1)
      expect(consoleError.mock.calls[0][1]).toBe(rejection)
      expect(logWrite).toHaveBeenCalledWith('error', expect.stringContaining('async write failed'), 'use-save-timers')
      // 失败后调度器仍可继续使用：同 key 再调度版本递增并正常执行
      const retry = vi.fn()
      const v2 = scheduler.schedule('doc-b', retry)
      expect(v2).toBe(2)
      await vi.advanceTimersByTimeAsync(C().editor.saveDebounceMs)
      expect(retry).toHaveBeenCalledTimes(1)
      consoleError.mockRestore()
    })

    it('日志桥自身拒绝：留痕降级为静默，不产生未处理 rejection', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
      // 留痕 promise 的 catch 必须吞掉日志桥自身的失败，否则双通道留痕会连带
      // 在渲染进程产生未捕获 rejection
      logWrite.mockRejectedValueOnce(new Error('日志落盘失败'))
      scheduler.schedule('doc-d', () => { throw new Error('磁盘只读') })
      await vi.advanceTimersByTimeAsync(C().editor.saveDebounceMs)
      // 双通道留痕中的控制台侧照常执行，文件日志侧的失败被吞掉
      expect(consoleError).toHaveBeenCalledTimes(1)
      expect(logWrite).toHaveBeenCalledWith('error', expect.stringContaining('磁盘只读'), 'use-save-timers')
      await Promise.resolve()
      consoleError.mockRestore()
    })
  })

  describe('effectScope 生命周期兜底', () => {
    it('scope 内创建：scope.stop 触发 clearAll，挂起任务不再执行', async () => {
      const scope = effectScope()
      let scoped!: SaveScheduler
      scope.run(() => { scoped = useSaveTimers() })
      const task = vi.fn()
      const version = scoped.schedule('scope-key', task)
      expect(version).toBe(1)

      scope.stop()
      await vi.advanceTimersByTimeAsync(C().editor.saveDebounceMs)
      // 定时器与版本号一并清理（clearAll 语义）
      expect(task).not.toHaveBeenCalled()
      expect(scoped.isCurrent('scope-key', version)).toBe(false)
    })

    it('scope 外创建（无活动 scope）：不注册 dispose，手动 clearAll 语义不变', async () => {
      // beforeEach 的 scheduler 在 scope 外创建：getCurrentScope() 为 undefined 分支
      const task = vi.fn()
      scheduler.schedule('no-scope', task)
      scheduler.clearAll()
      await vi.advanceTimersByTimeAsync(C().editor.saveDebounceMs)
      expect(task).not.toHaveBeenCalled()
    })
  })
})