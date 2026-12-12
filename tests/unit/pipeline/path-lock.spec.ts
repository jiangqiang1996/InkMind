// 写目标串行锁
//
// 同一本小说里多个单元可能声明重叠的输出路径；withPathLock 串行化同键写入，
// 不同键互不阻塞。CAS 冲突处理归版本仓库（写入冲突即抛 writeConflictDetected），
// 本模块只做路径互斥。
import { describe, expect, it, vi } from 'vitest'
import { withPathLock, writePathsConflict } from '../../../src/main/pipeline/path-lock.js'

const tick = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** 记录进出顺序的任务（用于观察临界区是否真被串行化） */
function tracer(name: string, order: string[], delay = 15): () => Promise<string> {
  return async (): Promise<string> => {
    order.push(`${name}:enter`)
    await tick(delay)
    order.push(`${name}:exit`)
    return name
  }
}

describe('withPathLock 互斥', () => {
  it('同键写入串行（后进入者等前者完成）', async () => {
    const order: string[] = []
    await Promise.all([
      withPathLock(['正文/0001-开端.txt'], tracer('a', order, 25)),
      withPathLock(['正文/0001-开端.txt'], tracer('b', order, 1)),
    ])
    expect(order).toEqual(['a:enter', 'a:exit', 'b:enter', 'b:exit'])
  })

  it('不同键并行（互不阻塞）', async () => {
    const order: string[] = []
    await Promise.all([
      withPathLock(['正文/0001-开端.txt'], tracer('a', order, 25)),
      withPathLock(['正文/0002-承接.txt'], tracer('b', order, 1)),
    ])
    expect(order).toEqual(['a:enter', 'b:enter', 'b:exit', 'a:exit'])
  })

  it('目录声明的尾斜杠归一到同键（章纲/ 与章纲 不会各锁一份）', async () => {
    const order: string[] = []
    await Promise.all([
      withPathLock(['章纲/'], tracer('a', order, 25)),
      withPathLock(['章纲'], tracer('b', order, 1)),
    ])
    expect(order).toEqual(['a:enter', 'a:exit', 'b:enter', 'b:exit'])
  })

  it('目录与后代文件互斥（章纲/ 与 章纲/0001.md 是同一产物）', async () => {
    const order: string[] = []
    await Promise.all([
      withPathLock(['章纲/'], tracer('a', order, 25)),
      withPathLock(['章纲/0001-开端.md'], tracer('b', order, 1)),
    ])
    expect(order).toEqual(['a:enter', 'a:exit', 'b:enter', 'b:exit'])
  })

  it('同目录的兄弟文件仍可并行（前缀互斥不扩大到整棵目录）', async () => {
    const order: string[] = []
    await Promise.all([
      withPathLock(['正文/0001.txt'], tracer('a', order, 25)),
      withPathLock(['正文/0002.txt'], tracer('b', order, 1)),
    ])
    expect(order).toEqual(['a:enter', 'b:enter', 'b:exit', 'a:exit'])
  })

  it('路径顺序不影响互斥键（同一组路径两种序次是同一把锁）', async () => {
    const order: string[] = []
    await Promise.all([
      withPathLock(['a.md', 'b.md'], tracer('x', order)),
      withPathLock(['b.md', 'a.md'], tracer('y', order)),
    ])
    expect(order).toEqual(['x:enter', 'x:exit', 'y:enter', 'y:exit'])
  })

  it('路径重复只算一把锁', async () => {
    const order: string[] = []
    await Promise.all([
      withPathLock(['a.md', 'a.md'], tracer('x', order)),
      withPathLock(['a.md'], tracer('y', order)),
    ])
    expect(order).toEqual(['x:enter', 'x:exit', 'y:enter', 'y:exit'])
  })

  it('分隔符与大小写归一后仍是同一把锁（Windows 与 macOS 文件系统语义）', async () => {
    const order: string[] = []
    await Promise.all([
      withPathLock(['正文\\第一卷\\0001.txt'], tracer('x', order, 25)),
      withPathLock(['正文/第一卷/0001.TXT'], tracer('y', order, 1)),
    ])
    expect(order).toEqual(['x:enter', 'x:exit', 'y:enter', 'y:exit'])
  })

  it('大小写归一走平台感知单源：大小写敏感文件系统（Linux）上变体互不冲突', () => {
    // 无条件 toLowerCase 会把 Linux 上两个不同文件折成同一把锁键（保守方向但损失并行度）；
    // 归一必须经 filesystemPathKey——大小写敏感平台保持严格区分
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
    try {
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
      expect(writePathsConflict('正文/A.txt', '正文/a.txt')).toBe(false)
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
      expect(writePathsConflict('正文/A.txt', '正文/a.txt')).toBe(true)
    } finally {
      Object.defineProperty(process, 'platform', descriptor)
    }
  })

  it('无路径即不加锁（纯对话型任务不参与写互斥）', async () => {
    await expect(withPathLock([], async () => 'done')).resolves.toBe('done')
  })

  it('任务抛错即释放锁（后续写入不被永久阻塞）', async () => {
    const failing = async (): Promise<string> => { throw new Error('写入失败') }
    await expect(withPathLock(['a.md'], failing)).rejects.toThrow(/写入失败/)
    await expect(withPathLock(['a.md'], async () => 'ok')).resolves.toBe('ok')
  })

  it('等待前已中止：不进入临界区', async () => {
    const controller = new AbortController()
    controller.abort()
    const task = vi.fn(async () => '不应执行')
    await expect(withPathLock(['a.md'], task, controller.signal)).rejects.toThrow('中止')
    expect(task).not.toHaveBeenCalled()
  })

  it('排队中中止：移除等待者、不启动任务，后续同键写入照常放行', async () => {
    let releaseFirst: (() => void) | undefined
    const first = withPathLock(['a.md'], () => new Promise<void>(resolve => { releaseFirst = resolve }))
    await tick(0)
    const controller = new AbortController()
    const task = vi.fn(async () => '不应执行')
    const queued = withPathLock(['a.md'], task, controller.signal)
    const rejected = expect(queued).rejects.toThrow('中止')
    controller.abort()
    await rejected
    releaseFirst?.()
    await first
    await expect(withPathLock(['a.md'], async () => 'ok')).resolves.toBe('ok')
    expect(task).not.toHaveBeenCalled()
  })

  it('返回临界区的返回值', async () => {
    await expect(withPathLock(['a.md'], async () => ({ written: 1 }))).resolves.toEqual({ written: 1 })
  })

  it('锁表在临界区结束后释放（不留残留键）', async () => {
    await withPathLock(['a.md'], async () => 'ok')
    await tick(0)
    // 释放后同键再进仍是串行（说明是新链而非旧链尾巴）
    const order: string[] = []
    await Promise.all([
      withPathLock(['a.md'], tracer('x', order)),
      withPathLock(['a.md'], tracer('y', order)),
    ])
    expect(order).toEqual(['x:enter', 'x:exit', 'y:enter', 'y:exit'])
  })
})
