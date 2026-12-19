import { describe, expect, it, vi } from 'vitest'
import { flushPendingSaves, hasPendingSaves, registerPendingSave } from '../../../../src/renderer/utils/pending-saves.js'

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
})
