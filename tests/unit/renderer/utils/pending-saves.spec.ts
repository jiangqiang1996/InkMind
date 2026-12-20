import { describe, expect, it, vi } from 'vitest'
import {
  flushPendingSaveForPath,
  flushPendingSaves,
  flushPendingSavesUnder,
  hasPendingSaveForPath,
  hasPendingSaves,
  hasPendingSavesUnder,
  registerPendingSave,
} from '../../../../src/renderer/utils/pending-saves.js'

describe('pending-saves：关窗/离开路由前的编辑落盘登记', () => {
  it('无登记或无待落盘时不报待落盘、flush 不调用任何探针', async () => {
    const flush = vi.fn()
    const off = registerPendingSave({ hasPending: () => false, flush })
    try {
      expect(hasPendingSaves()).toBe(false)
      await expect(flushPendingSaves()).resolves.toBe(true)
      expect(flush).not.toHaveBeenCalled()
    } finally {
      off()
    }
  })

  it('任一探针有待落盘即报告，flush 并行收口全部待落盘项并返回全部成功', async () => {
    let pendingA = true
    let pendingB = true
    const flushA = vi.fn(async () => { pendingA = false })
    const flushB = vi.fn(async () => { pendingB = false })
    const offA = registerPendingSave({ hasPending: () => pendingA, flush: flushA })
    const offB = registerPendingSave({ hasPending: () => pendingB, flush: flushB })
    const offClean = registerPendingSave({ hasPending: () => false, flush: vi.fn() })
    try {
      expect(hasPendingSaves()).toBe(true)
      await expect(flushPendingSaves()).resolves.toBe(true)
      expect(flushA).toHaveBeenCalledTimes(1)
      expect(flushB).toHaveBeenCalledTimes(1)
    } finally {
      offA()
      offB()
      offClean()
    }
  })

  it('单个探针抛错不阻断其余探针（allSettled 隔离），但整体判失败', async () => {
    let pendingOk = true
    const ok = vi.fn(async () => { pendingOk = false })
    const offBad = registerPendingSave({ hasPending: () => true, flush: () => { throw new Error('保存失败') } })
    const offOk = registerPendingSave({ hasPending: () => pendingOk, flush: ok })
    try {
      await expect(flushPendingSaves()).resolves.toBe(false)
      expect(ok).toHaveBeenCalledTimes(1)
    } finally {
      offBad()
      offOk()
    }
  })

  it('探针 flush 后仍待落盘或显式返回 false：整体判失败（宿主据此中止关闭/离开）', async () => {
    const offStuck = registerPendingSave({ hasPending: () => true, flush: vi.fn(async () => undefined) })
    const offFailed = registerPendingSave({ hasPending: () => true, flush: vi.fn(async () => false) })
    try {
      await expect(flushPendingSaves()).resolves.toBe(false)
    } finally {
      offStuck()
      offFailed()
    }
  })

  it('hasPending 探针自身抛错按「无待落盘」处理，不拦住用户关窗', () => {
    const off = registerPendingSave({ hasPending: () => { throw new Error('状态读取失败') }, flush: vi.fn() })
    try {
      expect(hasPendingSaves()).toBe(false)
    } finally {
      off()
    }
  })

  it('注销后探针不再参与裁决', async () => {
    const off = registerPendingSave({ hasPending: () => true, flush: vi.fn() })
    off()
    expect(hasPendingSaves()).toBe(false)
  })

  it('按路径查询与收口只命中对应探针；path 读取或 flush 抛错按失败隔离', async () => {
    let pending = true
    const flush = vi.fn(async () => { pending = false })
    const offA = registerPendingSave({ hasPending: () => pending, flush, path: () => '正文/a.mind' })
    const offB = registerPendingSave({ hasPending: () => true, flush: vi.fn(), path: () => '正文/b.mind' })
    const offNoPath = registerPendingSave({ hasPending: () => true, flush: vi.fn() })
    const offThrows = registerPendingSave({ hasPending: () => true, flush: vi.fn(), path: () => { throw new Error('路径失效') } })
    const offFlushThrows = registerPendingSave({ hasPending: () => true, flush: () => { throw new Error('保存失败') }, path: () => '正文/a.mind' })
    try {
      expect(hasPendingSaveForPath('正文/a.mind')).toBe(true)
      expect(hasPendingSaveForPath('正文/missing.mind')).toBe(false)
      expect(hasPendingSaveForPath('正文/a.mind')).toBe(true)
      expect(await flushPendingSaveForPath('正文/a.mind')).toBe(false)
      expect(flush).toHaveBeenCalledTimes(1)
      expect(hasPendingSaveForPath('正文/missing.mind')).toBe(false)
    } finally {
      offA()
      offB()
      offNoPath()
      offThrows()
      offFlushThrows()
    }
  })

  it('按路径及子路径查询与收口：目录自身/子路径命中，其他前缀与抛错路径隔离', async () => {
    let pendingSelf = true
    let pendingChild = true
    const flushSelf = vi.fn(async () => { pendingSelf = false })
    const flushChild = vi.fn(async () => { pendingChild = false })
    const offSelf = registerPendingSave({ hasPending: () => pendingSelf, flush: flushSelf, path: () => '正文' })
    const offChild = registerPendingSave({ hasPending: () => pendingChild, flush: flushChild, path: () => '正文/a.mind' })
    const offOther = registerPendingSave({ hasPending: () => true, flush: vi.fn(), path: () => '正文2/b.mind' })
    const offThrows = registerPendingSave({ hasPending: () => true, flush: vi.fn(), path: () => { throw new Error('路径失效') } })
    const offNoPath = registerPendingSave({ hasPending: () => true, flush: vi.fn() })
    try {
      expect(hasPendingSavesUnder('正文')).toBe(true)
      expect(hasPendingSavesUnder('其它')).toBe(false)
      await expect(flushPendingSavesUnder('正文')).resolves.toBe(true)
      expect(flushSelf).toHaveBeenCalledTimes(1)
      expect(flushChild).toHaveBeenCalledTimes(1)
      expect(pendingSelf).toBe(false)
      expect(pendingChild).toBe(false)
      expect(hasPendingSavesUnder('正文')).toBe(false)
      await expect(flushPendingSavesUnder('正文2')).resolves.toBe(false)
      await expect(flushPendingSavesUnder('其它')).resolves.toBe(true)
    } finally {
      offSelf()
      offChild()
      offOther()
      offThrows()
      offNoPath()
    }
  })

  it('按路径收口成功且干净后返回 true', async () => {
    let pending = true
    const off = registerPendingSave({
      hasPending: () => pending,
      flush: async () => { pending = false },
      path: () => '正文/ok.tl',
    })
    try {
      expect(await flushPendingSaveForPath('正文/ok.tl')).toBe(true)
      expect(hasPendingSaveForPath('正文/ok.tl')).toBe(false)
    } finally {
      off()
    }
  })
})
