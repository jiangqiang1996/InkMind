// 设置写入共享队列（main/settings/settings-write-queue）：
// 跨模块串行互斥 + 持锁任务内可重入（factory-reset → ensureWorkspaceStructure → healStalledImportStates
// 会嵌套申请同一把 config 锁；非重入队列会死锁并把后续所有配置写堵死）。
import { describe, it, expect } from 'vitest'
import {
  withConfigWriteLock,
  withSettingsFileLock,
} from '../../../src/main/settings/settings-write-queue.js'

const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0))

describe('withConfigWriteLock', () => {
  it('并发任务串行执行（非重入调用排队）', async () => {
    const order: string[] = []
    const first = withConfigWriteLock(async () => {
      order.push('first-start')
      await tick()
      order.push('first-end')
    })
    const second = withConfigWriteLock(async () => {
      order.push('second')
    })
    await Promise.all([first, second])
    expect(order).toEqual(['first-start', 'first-end', 'second'])
  })

  it('持锁任务内重入直接执行（不会被自己的外层任务堵死）', async () => {
    const order: string[] = []
    await withConfigWriteLock(async () => {
      order.push('outer-start')
      await withConfigWriteLock(async () => {
        order.push('inner')
      })
      order.push('outer-end')
    })
    expect(order).toEqual(['outer-start', 'inner', 'outer-end'])
  })

  it('任务结算后游离续体继承的锁上下文失效：仍按队列排队', async () => {
    const order: string[] = []
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const outer = withConfigWriteLock(async () => {
      order.push('outer-start')
      // 分离的异步续体（不 await）：任务结算后它仍持有旧的 ALS 上下文
      setTimeout(() => {
        void withConfigWriteLock(async () => { order.push('detached') })
      }, 0)
      await gate
      order.push('outer-end')
    })
    const queued = withConfigWriteLock(async () => { order.push('queued') })
    release()
    await outer
    await queued
    // 让 detached 的 setTimeout 与后续队列都跑完
    for (let i = 0; i < 5; i += 1) await tick()
    expect(order).toEqual(['outer-start', 'outer-end', 'queued', 'detached'])
  })

  it('任务抛错不堵队列：后续任务照常执行', async () => {
    const order: string[] = []
    await expect(withConfigWriteLock(async () => {
      order.push('boom')
      throw new Error('写盘失败')
    })).rejects.toThrow('写盘失败')
    await withConfigWriteLock(async () => { order.push('after') })
    expect(order).toEqual(['boom', 'after'])
  })
})

describe('withSettingsFileLock', () => {
  it('持锁任务内重入直接执行', async () => {
    const order: string[] = []
    await withSettingsFileLock(async () => {
      order.push('outer')
      await withSettingsFileLock(async () => { order.push('inner') })
    })
    expect(order).toEqual(['outer', 'inner'])
  })

  it('两条队列互不阻塞（不同文件的锁独立）', async () => {
    const order: string[] = []
    const settings = withSettingsFileLock(async () => {
      order.push('settings-start')
      await tick()
      order.push('settings-end')
    })
    const config = withConfigWriteLock(async () => {
      order.push('config')
    })
    await Promise.all([settings, config])
    // config 队列不必等 settings 队列（两者保护不同文件）
    expect(order.indexOf('config')).toBeLessThan(order.indexOf('settings-end'))
  })
})
