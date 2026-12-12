/**
 * createPersistedConfig 共享工厂单元测试
 *
 * 说明：本模块不读 localStorage 也不依赖 Pinia——持久化经注入的 read/write（IPC 桩）完成，
 * 用例以受控 deferred 精确编排 load/save 时序。
 * 覆盖契约：load 成功归一化回填 / 失败降级 fallback 且 loadedOnce 不置位（允许重试）/
 * 在途请求复用、reload 不复用在途（等在途结算后发起全新读取）、
 * save 成功以响应归一化回填（响应缺失回退提交值）/ 失败保持原数据 / saving 并发互斥、
 * saveVersion 竞态守卫（load 在途期间 save 成功 → 迟到的响应与失败均过期丢弃）。
 */
import { describe, it, expect, vi } from 'vitest'
import { createPersistedConfig } from '@/renderer/stores/persisted-config'

interface Items {
  entries: string[]
}

/** 出厂默认：每次调用产出新副本（与真实 store 的 fallback 同契约） */
function makeFallback(): Items {
  return { entries: ['fallback'] }
}

/** 测试归一化：合法形状逐字段拷贝，缺失/损坏回退出厂默认（与真实 store 的归一化同语义） */
function normalizePayload(payload: unknown): Items {
  const entries = (payload as { entries?: unknown } | null | undefined)?.entries
  return Array.isArray(entries) ? { entries: [...entries] as string[] } : makeFallback()
}

/** 时序控制用 deferred：精确编排 load/save 的交错 */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason?: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createHarness(overrides: {
  read?: () => Promise<unknown>
  write?: (next: Items) => Promise<unknown>
} = {}) {
  const fallback = vi.fn(makeFallback)
  const normalize = vi.fn(normalizePayload)
  const read = vi.fn(overrides.read ?? (async () => ({ entries: ['remote'] })))
  const write = vi.fn(overrides.write ?? (async (next: Items): Promise<unknown> => next))
  const config = createPersistedConfig<Items>({ fallback, normalize, read, write })
  return { config, fallback, normalize, read, write }
}

describe('createPersistedConfig 共享工厂', () => {
  it('初始状态：数据为出厂默认副本，未加载且无在途标记', () => {
    const { config } = createHarness()
    expect(config.data.value).toEqual({ entries: ['fallback'] })
    expect(config.loading.value).toBe(false)
    expect(config.loadedOnce.value).toBe(false)
    expect(config.saving.value).toBe(false)
    expect(config.error.value).toBeNull()
  })

  describe('load', () => {
    it('成功：归一化回填远端数据，loadedOnce 翻转，loading 归位', async () => {
      const { config } = createHarness()
      await config.load()
      expect(config.data.value).toEqual({ entries: ['remote'] })
      expect(config.loadedOnce.value).toBe(true)
      expect(config.loading.value).toBe(false)
      expect(config.error.value).toBeNull()
    })

    it('在途复用：并发 load 只发起一次 IPC 读取，期间 loading 置位', async () => {
      const pending = deferred<unknown>()
      const { config, read } = createHarness({ read: () => pending.promise })

      const first = config.load()
      const second = config.load()

      // 在途请求复用：第二次调用不得再次发起 IPC（async load 每次返回新包装 Promise，
      // 可观察契约以读取次数为准）
      expect(read).toHaveBeenCalledTimes(1)
      expect(config.loading.value).toBe(true)

      pending.resolve({ entries: ['remote'] })
      await Promise.all([first, second])
      expect(config.loading.value).toBe(false)
      expect(config.data.value).toEqual({ entries: ['remote'] })
    })

    it('失败：记录可读错误细节并降级出厂默认，loadedOnce 不置位；重试成功可恢复', async () => {
      let shouldFail = true
      const { config } = createHarness({
        read: async () => {
          if (shouldFail) throw new Error('IPC 超时')
          return { entries: ['remote'] }
        },
      })

      await config.load()
      expect(config.error.value).toBe('IPC 超时')
      expect(config.data.value).toEqual({ entries: ['fallback'] })
      expect(config.loadedOnce.value).toBe(false)
      expect(config.loading.value).toBe(false)

      // 失败不置位 loadedOnce：面板允许重试
      shouldFail = false
      await config.load()
      expect(config.loadedOnce.value).toBe(true)
      expect(config.error.value).toBeNull()
      expect(config.data.value).toEqual({ entries: ['remote'] })
    })

    it('失败降级每次调用 fallback 产出新副本：不复用已被原地改写的旧数据', async () => {
      const { config } = createHarness({
        read: async () => {
          throw new Error('读不了')
        },
      })

      await config.load()
      const firstDegraded = config.data.value
      // 消费方违规原地改写降级副本——下一次降级不得带上污染
      firstDegraded.entries.push('污染')

      await config.load()
      expect(config.data.value).toEqual({ entries: ['fallback'] })
      expect(config.data.value).not.toBe(firstDegraded)
    })
  })

  describe('reload', () => {
    it('不复用在途请求：先等旧 load 结算，再发起全新读取并落地新值', async () => {
      const firstRead = deferred<unknown>()
      let readCalls = 0
      const { config, read } = createHarness({
        read: () => {
          readCalls += 1
          return readCalls === 1 ? firstRead.promise : Promise.resolve({ entries: ['fresh'] })
        },
      })

      const loadPromise = config.load()
      const reloadPromise = config.reload()

      // 旧请求未结算前，reload 不得把它当最新值复用
      expect(read).toHaveBeenCalledTimes(1)

      firstRead.resolve({ entries: ['old'] })
      await loadPromise
      await reloadPromise

      expect(read).toHaveBeenCalledTimes(2)
      expect(config.data.value).toEqual({ entries: ['fresh'] })
    })

    it('无在途请求时直接发起一次读取', async () => {
      const { config, read } = createHarness()
      await config.reload()
      expect(read).toHaveBeenCalledTimes(1)
      expect(config.data.value).toEqual({ entries: ['remote'] })
    })

    it('在途 load 以拒绝收场：reload 等其结算后仍发起全新读取，不被旧请求的失败带偏', async () => {
      // 敌意抛出物：load 的 catch 内 describeThrown 再次抛出，在途 promise 以拒绝收场
      const hostile = { get message(): string { throw new Error('hostile payload') } }
      const firstRead = deferred<unknown>()
      const { config, read } = createHarness({
        read: vi.fn()
          .mockImplementationOnce(() => firstRead.promise)
          .mockImplementation(async () => ({ entries: ['fresh'] })),
      })

      const loadPromise = config.load()
      loadPromise.catch(() => {})
      const reloadPromise = config.reload()
      firstRead.reject(hostile)
      await expect(loadPromise).rejects.toThrow('hostile payload')
      await reloadPromise

      // 全新读取照常发起并落地：跨窗口变更不被在途请求的失败吞掉
      expect(read).toHaveBeenCalledTimes(2)
      expect(config.data.value).toEqual({ entries: ['fresh'] })
      expect(config.loadedOnce.value).toBe(true)
      expect(config.error.value).toBeNull()
    })
  })

  describe('save', () => {
    it('成功：返回 true，数据以写响应归一化回填（主进程去重后以响应为准）', async () => {
      const { config } = createHarness({
        write: async () => ({ entries: ['去重后'] }),
      })

      const ok = await config.save({ entries: ['a', 'a'] })
      expect(ok).toBe(true)
      expect(config.data.value).toEqual({ entries: ['去重后'] })
      expect(config.saving.value).toBe(false)
      expect(config.error.value).toBeNull()
    })

    it('写响应缺失数据字段：回退本次提交值归一化', async () => {
      const { config } = createHarness({ write: async () => null })

      const ok = await config.save({ entries: ['提交值'] })
      expect(ok).toBe(true)
      expect(config.data.value).toEqual({ entries: ['提交值'] })
    })

    it('失败：返回 false，记录错误并保持内存数据；再次保存成功后 error 清空', async () => {
      let shouldFail = true
      const { config } = createHarness({
        write: async (next: Items) => {
          if (shouldFail) throw new Error('磁盘已满')
          return next
        },
      })
      await config.load() // data = ['remote']

      expect(await config.save({ entries: ['edited'] })).toBe(false)
      expect(config.error.value).toBe('磁盘已满')
      // 失败不回填：保持保存前的内存数据
      expect(config.data.value).toEqual({ entries: ['remote'] })
      expect(config.saving.value).toBe(false)

      shouldFail = false
      expect(await config.save({ entries: ['edited'] })).toBe(true)
      expect(config.error.value).toBeNull()
      expect(config.data.value).toEqual({ entries: ['edited'] })
    })

    it('并发互斥：saving 在途时第二次保存直接拒绝为 false，不发起第二次写入', async () => {
      const pending = deferred<unknown>()
      const { config, write } = createHarness({ write: () => pending.promise })

      const first = config.save({ entries: ['第一次'] })
      expect(config.saving.value).toBe(true)

      // busy 拒绝：不排队补跑
      await expect(config.save({ entries: ['第二次'] })).resolves.toBe(false)
      expect(write).toHaveBeenCalledTimes(1)

      pending.resolve({ entries: ['第一次'] })
      await expect(first).resolves.toBe(true)
    })
  })

  describe('saveVersion 竞态守卫', () => {
    it('load 在途期间 save 成功：迟到的 load 响应过期丢弃，不覆盖刚保存的数据', async () => {
      const pendingRead = deferred<unknown>()
      const { config } = createHarness({ read: () => pendingRead.promise })

      const loadPromise = config.load()
      // load 未结算时保存成功（saveVersion 推进）
      await config.save({ entries: ['saved'] })

      // load 响应此刻才到达——内容已过期
      pendingRead.resolve({ entries: ['stale'] })
      await loadPromise

      expect(config.data.value).toEqual({ entries: ['saved'] })
      // 过期响应仍视为完成加载：避免面板反复重试
      expect(config.loadedOnce.value).toBe(true)
      expect(config.error.value).toBeNull()
      expect(config.loading.value).toBe(false)
    })

    it('load 在途期间 save 成功后 load 失败：过期失败静默丢弃，不置 error 也不降级默认', async () => {
      const pendingRead = deferred<unknown>()
      const { config } = createHarness({ read: () => pendingRead.promise })

      const loadPromise = config.load()
      await config.save({ entries: ['saved'] })

      pendingRead.reject(new Error('迟到的失败'))
      await loadPromise

      // 置 error 会把面板打回错误态、降级会覆盖用户刚保存的表——均不得发生
      expect(config.error.value).toBeNull()
      expect(config.data.value).toEqual({ entries: ['saved'] })
      expect(config.loading.value).toBe(false)
    })
  })

  describe('降级留痕（日志桥）', () => {
    it('读取失败写文件日志；日志桥自身拒绝时不产生未处理 rejection', async () => {
      const logWrite = vi.fn().mockRejectedValue(new Error('日志落盘失败'))
      vi.stubGlobal('window', { inkmind: { log: { write: logWrite } } })
      const { config } = createHarness({
        read: async () => { throw new Error('IPC 超时') },
      })

      await config.load()

      expect(config.error.value).toBe('IPC 超时')
      expect(config.data.value).toEqual({ entries: ['fallback'] })
      // 留痕调用已发生（控制台不落盘时也能凭日志文件定位配置读取失败）
      expect(logWrite).toHaveBeenCalledWith('warn', '配置读取失败: IPC 超时', 'persisted-config')
      await Promise.resolve()
      vi.unstubAllGlobals()
    })

    it('保存失败写文件日志；日志桥自身拒绝时不产生未处理 rejection', async () => {
      const logWrite = vi.fn().mockRejectedValue(new Error('日志落盘失败'))
      vi.stubGlobal('window', { inkmind: { log: { write: logWrite } } })
      const { config } = createHarness({
        write: async () => { throw new Error('磁盘已满') },
      })

      expect(await config.save({ entries: ['a'] })).toBe(false)
      expect(config.error.value).toBe('磁盘已满')
      expect(logWrite).toHaveBeenCalledWith('warn', '配置保存失败: 磁盘已满', 'persisted-config')
      await Promise.resolve()
      vi.unstubAllGlobals()
    })
  })
})
