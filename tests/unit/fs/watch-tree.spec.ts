/**
 * watchTree 单元测试 - 覆盖 watch 回调的过滤/透传/空 filename 分支、
 * 错误监听接线与 close 委托
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { Mock } from 'vitest'
import { realpathSync } from 'node:fs'
import type { FSWatcher } from 'node:fs'

const { mockWatchCb } = vi.hoisted(() => {
  let capturedCallback: ((event: string, filename: string | null) => void) | null = null
  let capturedErrorListeners: Array<(err: Error) => void> = []
  let capturedWatcher: { close: Mock } | null = null
  return {
    mockWatchCb: {
      getCallback: () => capturedCallback,
      setCallback: (cb: typeof capturedCallback) => { capturedCallback = cb },
      getErrorListeners: () => capturedErrorListeners,
      setErrorListeners: (listeners: typeof capturedErrorListeners) => { capturedErrorListeners = listeners },
      getWatcher: () => capturedWatcher,
      setWatcher: (watcher: typeof capturedWatcher) => { capturedWatcher = watcher },
      reset: () => { capturedCallback = null; capturedErrorListeners = []; capturedWatcher = null },
    }
  }
})

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('node:fs')
  return {
    ...actual,
    watch: vi.fn((_path: string, _options: { recursive?: boolean }, callback: (event: string, filename: string | null) => void) => {
      mockWatchCb.setCallback(callback)
      const errorListeners: Array<(err: Error) => void> = []
      mockWatchCb.setErrorListeners(errorListeners)
      const fakeWatcher = {
        close: vi.fn(),
        on: vi.fn((event: string, handler: (err: Error) => void) => {
          if (event === 'error') errorListeners.push(handler)
        }),
        ref: vi.fn(),
        unref: vi.fn(),
      }
      // 捕获假 watcher：供 close 委托断言使用（watcher 泄漏回归可见）
      mockWatchCb.setWatcher(fakeWatcher)
      return fakeWatcher
    }),
    FSWatcher: class {},
  }
})

import { watchTree } from '../../../src/main/fs/file-ops'
import { watch } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'

describe('watchTree callback', () => {
  let tmpDir: string
  let onChange: Mock
  // watchTree 返回的 FSWatcher：afterEach 统一 close，断言失败也不泄漏
  let watcher: FSWatcher | undefined

  beforeEach(async () => {
    mockWatchCb.reset()
    vi.mocked(watch).mockClear()
    tmpDir = await mkdtemp(join(tmpdir(), 'watchtree-test-'))
    onChange = vi.fn()
  })

  afterEach(async () => {
    watcher?.close()
    watcher = undefined
    await rmWithRetry(tmpDir)
  })

  it('以 recursive: true 在 realpath 长形态根上启动监听', () => {
    watcher = watchTree(tmpDir, onChange)
    // recursive 是 watchTree 正确性的关键：漏传或传错时子目录事件将全部丢失；
    // 监听根取 realpath 长形态：Windows 8.3 短名路径下 libuv 事件文件名按长形态返回、
    // 却按短形态根长度剥离前缀，rel 会残留根叶名尾部（前缀过滤型消费方整体失配）
    expect(watch).toHaveBeenCalledWith(realpathSync.native(tmpDir), { recursive: true }, expect.any(Function))
  })

  it('watcher.close 委托到底层 fs.watch 返回对象的 close', () => {
    watcher = watchTree(tmpDir, onChange)
    const fakeWatcher = mockWatchCb.getWatcher()
    expect(fakeWatcher).toBeTruthy()
    watcher.close()
    // close 必须透传到底层对象，否则真实 FSWatcher 句柄泄漏
    expect(fakeWatcher!.close).toHaveBeenCalled()
  })

  it('filename 为 null 时直接返回', () => {
    watcher = watchTree(tmpDir, onChange)
    const cb = mockWatchCb.getCallback()
    expect(cb).toBeDefined()

    // 触发回调，filename 为 null
    cb!('change', null)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('.inkmind 目录事件被过滤', () => {
    watcher = watchTree(tmpDir, onChange)
    const cb = mockWatchCb.getCallback()
    expect(cb).toBeDefined()

    // 触发 .inkmind 目录事件
    cb!('change', '.inkmind/status.json')
    expect(onChange).not.toHaveBeenCalled()

    onChange.mockClear()
    cb!('change', '.inkmind')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('平台原生分隔符的 .inkmind 路径同样被过滤（Windows 反斜杠）', () => {
    watcher = watchTree(tmpDir, onChange)
    const cb = mockWatchCb.getCallback()
    expect(cb).toBeDefined()

    // Windows 上 fs.watch 回调 filename 使用反斜杠分隔；join 保证取当前平台分隔符，
    // watchTree 经 join/relative + toPosix 归一化后过滤行为与正斜杠输入一致
    cb!('change', join('.inkmind', 'status.json'))
    expect(onChange).not.toHaveBeenCalled()
  })

  it('正常文件变更触发 onChange', () => {
    watcher = watchTree(tmpDir, onChange)
    const cb = mockWatchCb.getCallback()
    expect(cb).toBeDefined()

    // 触发正常文件变更
    cb!('change', 'test/file.md')
    expect(onChange).toHaveBeenCalledWith('change', 'test/file.md')
  })

  it('平台原生分隔符的普通路径透传并归一化为 POSIX 相对路径（Windows 反斜杠）', () => {
    watcher = watchTree(tmpDir, onChange)
    const cb = mockWatchCb.getCallback()
    expect(cb).toBeDefined()

    // 反斜杠分隔的子目录文件事件应透传，且 rel 已归一化为正斜杠
    cb!('change', join('test', 'file.md'))
    expect(onChange).toHaveBeenCalledWith('change', 'test/file.md')
  })

  it('非 change 事件被统一折叠为 change（设计契约：调用方重新读取文件树）', () => {
    watcher = watchTree(tmpDir, onChange)
    const cb = mockWatchCb.getCallback()
    expect(cb).toBeDefined()

    // rename（新增/删除）事件同样以 'change' 通知——这是刻意简化，
    // 调用方不依赖事件类型，而是收到通知后重新读取文件树
    cb!('rename', 'new-file.md')
    expect(onChange).toHaveBeenCalledWith('change', 'new-file.md')
  })

  it('watch 出错时错误被记录而不抛出，且 watcher 被关闭（防日志风暴）', () => {
    watcher = watchTree(tmpDir, onChange)
    const errorListeners = mockWatchCb.getErrorListeners()
    expect(errorListeners).toHaveLength(1)

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    errorListeners[0](new Error('watch failure'))
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('watchTree 监听失败'), expect.any(Error))
    // 失效 watcher 立即关闭：底层错误可反复触发，不关则日志风暴
    expect(mockWatchCb.getWatcher()!.close).toHaveBeenCalledTimes(1)
    // 一次性留痕：后续 error 不再重复写日志
    errorListeners[0](new Error('watch failure again'))
    expect(errSpy).toHaveBeenCalledTimes(1)
    errSpy.mockRestore()
  })
})
