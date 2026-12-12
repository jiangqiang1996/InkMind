// 串行任务队列（主进程文件写入的共享小件）：把「读-改-写」整文件操作排成顺序执行，
// 避免并发 IPC 互相覆盖丢写入。rejection 语义原样交还调用方，队列本身恒不中断。
//
// 与 `settings/settings-write-queue.ts` 的区别：那边是可重入锁（同一调用链里再次取锁不死锁，
// 且跨两个存储目标）；本模块是不可重入的极简队列，供各单文件存储目标（模板 / 自定义代理 /
// settings.yaml 等）自建实例使用。

interface SerialQueue {
  /** 排队执行；返回本次任务自己的 Promise（失败只影响该调用方） */
  run<T>(task: () => Promise<T>): Promise<T>
}

/** 新建一个独立的串行队列（每个存储目标一个实例，不要跨目标共用） */
export function createSerialQueue(): SerialQueue {
  let tail: Promise<unknown> = Promise.resolve()
  return {
    run<T>(task: () => Promise<T>): Promise<T> {
      const result = tail.then(task)
      tail = result.catch(() => undefined)
      return result
    },
  }
}
