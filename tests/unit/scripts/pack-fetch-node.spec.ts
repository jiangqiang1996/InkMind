// 打包期 Node 运行时补齐（scripts/pack/fetch-node.mjs）异步并发原语单测：
// 解压并发池必须用异步子进程（不得 spawnSync 冻结其余下载/哈希 worker），
// 且取消/失败时须等待在跑 worker 收尾并由调用方统一清理 staging。
import { describe, expect, it } from 'vitest'
import { runBoundedPool, spawnProcess } from '../../../scripts/pack/fetch-node.mjs'

const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

describe('runBoundedPool', () => {
  it('按上限并发并完成全部条目；空清单与上限大于条目数均正常返回', async () => {
    let active = 0
    let maxActive = 0
    const seen: number[] = []
    await runBoundedPool([1, 2, 3, 4, 5], async item => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await wait(5)
      active -= 1
      seen.push(item)
    }, 2)
    expect(maxActive).toBe(2)
    expect(seen.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5])

    await runBoundedPool([], async () => { throw new Error('不应执行') }, 3)
    const single: number[] = []
    await runBoundedPool([7], async item => { single.push(item) }, 10)
    expect(single).toEqual([7])
  })

  it('首个 worker 失败后停止派发新任务，等待在跑 worker 收尾后再抛第一个错误', async () => {
    const started: number[] = []
    let runningFinished = false
    await expect(runBoundedPool([1, 2, 3, 4], async item => {
      started.push(item)
      if (item === 1) {
        await wait(5)
        throw new Error('boom')
      }
      await wait(25)
      runningFinished = true
    }, 2)).rejects.toThrow('boom')
    expect(started).toEqual([1, 2])
    expect(runningFinished).toBe(true)
  })
})

describe('spawnProcess', () => {
  it('收集 stdout / stderr 与退出码（不阻塞事件循环的异步子进程）', async () => {
    const ok = await spawnProcess(process.execPath, ['-e', "process.stdout.write('out'); process.stderr.write('err')"])
    expect(ok).toEqual({ status: 0, signal: null, stdout: 'out', stderr: 'err' })
    const failed = await spawnProcess(process.execPath, ['-e', 'process.exit(3)'])
    expect(failed.status).toBe(3)
  })

  it('spawn 失败（命令不存在）原样 reject 错误对象', async () => {
    await expect(spawnProcess(`inkmind-missing-${process.pid}`, [])).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('已取消的 signal 直接 reject，不启动子进程', async () => {
    const controller = new AbortController()
    controller.abort(new Error('已取消'))
    await expect(spawnProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { signal: controller.signal }))
      .rejects.toThrow('已取消')

    const nonError = new AbortController()
    nonError.abort('字符串原因')
    await expect(spawnProcess(process.execPath, ['-e', 'process.exit(0)'], { signal: nonError.signal }))
      .rejects.toThrow('进程已取消')
  })

  it('运行中取消会杀子进程并以取消原因 reject', async () => {
    const controller = new AbortController()
    const pending = spawnProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { signal: controller.signal })
    setTimeout(() => controller.abort(new Error('超时取消')), 50)
    await expect(pending).rejects.toThrow('超时取消')
  })
})
