/**
 * 串行任务队列单测（src/main/fs/serial-queue.ts）
 * 覆盖：严格按入队顺序执行、单个任务失败只影响该调用方（后续任务照常执行）、
 * 独立实例互不阻塞（不同存储目标不共用队列）。
 */
import { describe, it, expect } from 'vitest'
import { createSerialQueue } from '../../../src/main/fs/serial-queue.js'

describe('createSerialQueue', () => {
  it('按入队顺序串行执行（前一个未结束时后一个不开始）', async () => {
    const queue = createSerialQueue()
    const order: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })

    const first = queue.run(async () => {
      order.push('first:start')
      await firstGate
      order.push('first:end')
    })
    const second = queue.run(async () => { order.push('second') })
    await Promise.resolve()
    expect(order).toEqual(['first:start'])
    releaseFirst()
    await Promise.all([first, second])
    expect(order).toEqual(['first:start', 'first:end', 'second'])
  })

  it('单任务失败不中断队列：rejection 交还调用方，后续任务照常执行', async () => {
    const queue = createSerialQueue()
    const order: string[] = []

    const failed = queue.run(async () => { throw new Error('boom') })
    const next = queue.run(async () => { order.push('next') })

    await expect(failed).rejects.toThrow('boom')
    await expect(next).resolves.toBeUndefined()
    expect(order).toEqual(['next'])
  })

  it('独立实例互不阻塞（各自维护自己的尾指针）', async () => {
    const a = createSerialQueue()
    const b = createSerialQueue()
    let releaseA!: () => void
    const gateA = new Promise<void>(resolve => { releaseA = resolve })
    const blocked = a.run(() => gateA)
    await expect(b.run(async () => 'b-done')).resolves.toBe('b-done')
    releaseA()
    await blocked
  })
})
