import { describe, expect, it, vi } from 'vitest'
import { flushPendingSaves, hasPendingSaves, registerPendingSave } from '../../../../src/renderer/utils/pending-saves.js'

describe('pending-saves：关窗/离开路由前的编辑落盘登记', () => {
  it('无登记或无待落盘时不报待落盘、flush 不调用任何探针', async () => {
    const flush = vi.fn()
    const off = registerPendingSave({ hasPending: () => false, flush })
    try {
      expect(hasPendingSaves()).toBe(false)
      await flushPendingSaves()
      expect(flush).not.toHaveBeenCalled()
    } finally {
      off()
    }
  })

  it('任一探针有待落盘即报告，flush 并行收口全部待落盘项', async () => {
    const flushA = vi.fn(async () => undefined)
    const flushB = vi.fn(async () => undefined)
    const offA = registerPendingSave({ hasPending: () => true, flush: flushA })
    const offB = registerPendingSave({ hasPending: () => true, flush: flushB })
    const offClean = registerPendingSave({ hasPending: () => false, flush: vi.fn() })
    try {
      expect(hasPendingSaves()).toBe(true)
      await flushPendingSaves()
      expect(flushA).toHaveBeenCalledTimes(1)
      expect(flushB).toHaveBeenCalledTimes(1)
    } finally {
      offA()
      offB()
      offClean()
    }
  })

  it('单个探针抛错不阻断其余探针（allSettled 隔离）', async () => {
    const ok = vi.fn()
    const offBad = registerPendingSave({ hasPending: () => true, flush: () => { throw new Error('保存失败') } })
    const offOk = registerPendingSave({ hasPending: () => true, flush: ok })
    try {
      await expect(flushPendingSaves()).resolves.toBeUndefined()
      expect(ok).toHaveBeenCalledTimes(1)
    } finally {
      offBad()
      offOk()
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
