/**
 * 06-status-tracking IPC 补充单元测试（串行队列的失败延续与队列替换语义）
 *
 * 覆盖：
 * - enqueueStatusMutation：操作抛错时 result 向调用方传播业务错误，
 *   tail 仍 settle 使后继操作不被阻断（前驱失败被 catch 吞掉的契约）
 * - 队列条目被后继操作替换时，finally 自引用比对不误删新队列尾部
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { WindowManager } from '../../../src/main/window-manager.js'

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    })
  }
}))

const { mockStoreInstance, mockLoad } = vi.hoisted(() => ({
  mockStoreInstance: {
    setStatus: vi.fn(),
    syncDelete: vi.fn(),
    syncRename: vi.fn(),
    syncMove: vi.fn(),
    save: vi.fn()
  },
  mockLoad: vi.fn()
}))

vi.mock('../../../src/main/fs/status-store.js', () => ({
  StatusStore: { load: mockLoad }
}))

import { registerStatusIpc } from '../../../src/main/ipc/status.js'

const mockWindowManager = {
  getNovelCwdByEvent: vi.fn()
}

function getHandler(channel: string) {
  const h = handlers.get(channel)
  if (!h) throw new Error(`Handler not found for channel: ${channel}`)
  return h
}

describe('registerStatusIpc 队列语义补充', () => {
  beforeEach(() => {
    handlers.clear()
    vi.clearAllMocks()
    mockWindowManager.getNovelCwdByEvent.mockReturnValue('/mock/cwd')
    mockLoad.mockResolvedValue(mockStoreInstance)
    registerStatusIpc(mockWindowManager as unknown as WindowManager)
  })

  it('操作抛错时向调用方传播，且后继操作不被失败前驱阻断', async () => {
    // 第一次 setChapter 抛业务错误：result 必须原样 reject 给渲染端
    mockStoreInstance.setStatus
      .mockImplementationOnce(() => { throw new Error('磁盘写入失败') })
      .mockReturnValueOnce({ status: 'unlocked' })
    const handler = getHandler('status:set')
    await expect(handler({}, { path: 'a.md', kind: 'file', status: 'locked' })).rejects.toThrow('磁盘写入失败')
    // 失败的操作在 setStatus 即中止，不触发落盘
    expect(mockStoreInstance.save).not.toHaveBeenCalled()
    // tail 恒 settle：同 cwd 的第二次操作仍入队并成功（前驱失败被吞掉、不阻断队列）
    await expect(handler({}, { path: 'b.md', kind: 'file', status: 'unlocked' })).resolves.toEqual({ status: 'unlocked' })
    expect(mockStoreInstance.save).toHaveBeenCalledTimes(1)
    expect(mockStoreInstance.save).toHaveBeenCalledWith('/mock/cwd')
  })

  it('队列条目被后继操作替换时，前驱 finally 不误删新队列尾部', async () => {
    // 首次 load 挂起为可控 deferred：resolve 前 handler1 的 tail 一直占用队列槽位
    const deferred = Promise.withResolvers<unknown>()
    mockLoad.mockImplementationOnce(() => deferred.promise)
    mockStoreInstance.setStatus.mockReturnValue({ status: 'locked' })
    const handler = getHandler('status:set')
    const first = handler({}, { path: 'a.md', kind: 'file', status: 'locked' })
    // 等待首次 load 被消费（入队 handler2 前确保 handler1 已占用队列槽位）
    await vi.waitFor(() => expect(mockLoad).toHaveBeenCalledTimes(1))
    const second = handler({}, { path: 'b.md', kind: 'file', status: 'unlocked' })
    // 释放挂起的 load：handler1 settle 时 Map 条目已被 handler2 的 tail 替换，
    // finally 的自引用比对必须跳过删除（否则 handler2 的队列条目丢失）
    deferred.resolve(mockStoreInstance)
    await expect(first).resolves.toEqual({ status: 'locked' })
    await expect(second).resolves.toEqual({ status: 'locked' })
    expect(mockLoad).toHaveBeenCalledTimes(2)
    expect(mockStoreInstance.save).toHaveBeenCalledTimes(2)
  })
})
