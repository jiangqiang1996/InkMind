/**
 * 06-status-tracking IPC 处理器单元测试（锁定/未锁定 二态模型）
 *
 * 覆盖：
 * - 4 个 status IPC 处理器（set/sync-delete/sync-rename/sync-move）
 * - 错误路径：缺少 cwd（小说窗口未打开）、非法输入
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    })
  }
}))

const { mockStoreInstance } = vi.hoisted(() => ({
  mockStoreInstance: {
    setStatus: vi.fn(),
    syncDelete: vi.fn(),
    syncRename: vi.fn(),
    syncMove: vi.fn(),
    save: vi.fn()
  }
}))

vi.mock('../../../src/main/fs/status-store.js', () => ({
  StatusStore: {
    load: vi.fn().mockResolvedValue(mockStoreInstance)
  }
}))

import { registerStatusIpc } from '../../../src/main/ipc/status.js'
import type { WindowManager } from '../../../src/main/window-manager.js'

const mockWindowManager = {
  getNovelCwdByEvent: vi.fn()
} as unknown as Record<string, ReturnType<typeof vi.fn>>

function getHandler(channel: string) {
  const h = handlers.get(channel)
  if (!h) throw new Error(`Handler not found for channel: ${channel}`)
  return h
}

describe('registerStatusIpc', () => {
  beforeEach(() => {
    handlers.clear()
    vi.clearAllMocks()
    mockWindowManager.getNovelCwdByEvent.mockReturnValue('/mock/cwd')
    registerStatusIpc(mockWindowManager as unknown as WindowManager)
  })


  describe('status:set', () => {
    it('cwd 为 null 时抛出异常', async () => {
      mockWindowManager.getNovelCwdByEvent.mockReturnValue(null)
      const handler = getHandler('status:set')
      await expect(handler({}, { path: 'test.md', kind: 'file', status: 'locked' })).rejects.toThrow('小说窗口未打开')
    })

    it('设置锁定状态并保存', async () => {
      mockStoreInstance.setStatus.mockReturnValue({ status: 'locked' })
      const handler = getHandler('status:set')
      const result = await handler({}, { path: 'test.md', kind: 'file', status: 'locked' })
      expect(result).toEqual({ status: 'locked' })
      expect(mockStoreInstance.setStatus).toHaveBeenCalledWith('test.md', 'file', 'locked')
      expect(mockStoreInstance.save).toHaveBeenCalledWith('/mock/cwd')
    })

    it('设置解锁状态并保存', async () => {
      mockStoreInstance.setStatus.mockReturnValue({ status: 'unlocked' })
      const handler = getHandler('status:set')
      const result = await handler({}, { path: 'test.md', kind: 'file', status: 'unlocked' })
      expect(result).toEqual({ status: 'unlocked' })
      expect(mockStoreInstance.setStatus).toHaveBeenCalledWith('test.md', 'file', 'unlocked')
      expect(mockStoreInstance.save).toHaveBeenCalledWith('/mock/cwd')
    })
  })

  describe('status:sync-delete', () => {
    it('同步删除状态条目', async () => {
      mockStoreInstance.syncDelete.mockReturnValue({ filePath: 'test.md', removed: true })
      const handler = getHandler('status:sync-delete')
      const result = await handler({}, { filePath: 'test.md' })
      expect(result).toEqual({ filePath: 'test.md', removed: true })
      expect(mockStoreInstance.syncDelete).toHaveBeenCalledWith('test.md')
      expect(mockStoreInstance.save).toHaveBeenCalledWith('/mock/cwd')
    })

    it('cwd 为 null 时抛出异常', async () => {
      mockWindowManager.getNovelCwdByEvent.mockReturnValue(null)
      const handler = getHandler('status:sync-delete')
      await expect(handler({}, { filePath: 'test.md' })).rejects.toThrow('小说窗口未打开')
    })
  })

  describe('status:sync-rename', () => {
    it('同步重命名状态条目', async () => {
      mockStoreInstance.syncRename.mockReturnValue({ oldPath: 'a.md', newPath: 'b.md', migrated: true })
      const handler = getHandler('status:sync-rename')
      const result = await handler({}, { oldPath: 'a.md', newPath: 'b.md' })
      expect(result).toEqual({ oldPath: 'a.md', newPath: 'b.md', migrated: true })
      expect(mockStoreInstance.syncRename).toHaveBeenCalledWith('a.md', 'b.md')
      expect(mockStoreInstance.save).toHaveBeenCalledWith('/mock/cwd')
    })

    it('cwd 为 null 时抛出异常', async () => {
      mockWindowManager.getNovelCwdByEvent.mockReturnValue(null)
      const handler = getHandler('status:sync-rename')
      await expect(handler({}, { oldPath: 'a.md', newPath: 'b.md' })).rejects.toThrow('小说窗口未打开')
    })
  })

  describe('status:sync-move', () => {
    it('同步移动状态条目', async () => {
      mockStoreInstance.syncMove.mockReturnValue({ oldPath: 'a.md', newPath: 'b.md', migrated: true })
      const handler = getHandler('status:sync-move')
      const result = await handler({}, { oldPath: 'a.md', newPath: 'b.md' })
      expect(result).toEqual({ oldPath: 'a.md', newPath: 'b.md', migrated: true })
      expect(mockStoreInstance.syncMove).toHaveBeenCalledWith('a.md', 'b.md')
      // sync-move 与 sync-rename/sync-delete 一致：变更后立即落盘
      expect(mockStoreInstance.save).toHaveBeenCalledWith('/mock/cwd')
    })

    it('cwd 为 null 时抛出异常', async () => {
      mockWindowManager.getNovelCwdByEvent.mockReturnValue(null)
      const handler = getHandler('status:sync-move')
      await expect(handler({}, { oldPath: 'a.md', newPath: 'b.md' })).rejects.toThrow('小说窗口未打开')
    })
  })

  describe('runtime input validation', () => {
    const cases: Array<[channel: string, data: Record<string, unknown>, message: string]> = [
      ['status:set', { path: '../outside.md', kind: 'file' }, '状态路径无效'],
      ['status:set', { path: '/absolute.md', kind: 'file' }, '状态路径无效'],
      // 空路径段与纯空白段（editor.ts/agent.ts 同口径）：requireString 只裁剪首尾，段级校验负责 a//b、a/ /b
      ['status:set', { path: 'a//b.md', kind: 'file' }, '状态路径无效'],
      ['status:set', { path: 'a/ /b.md', kind: 'file' }, '状态路径无效'],
      ['status:set', { path: '.', kind: 'file' }, '状态路径无效'],
      ['status:set', { path: 'C:/abs.md', kind: 'file' }, '状态路径无效'],
      ['status:set', { path: `正文/${'x'.repeat(4097)}.md`, kind: 'file' }, '状态路径无效'],
      ['status:set', { path: '正文/a.txt', kind: 'file', status: 'invalid' }, '状态值无效'],
      // draft 是 v1 遗留状态值，二态模型（locked/unlocked）下必须拒绝
      ['status:set', { path: '正文/a.txt', kind: 'file', status: 'draft' }, '状态值无效'],
      ['status:set', { path: '正文/a.txt', kind: 'chapter', status: 'locked' }, '锁定条目类型无效'],
    ]
    it.each(cases)('rejects malformed chapter input %s %#', async (channel, data, message) => {
      await expect(getHandler(channel)({}, data)).rejects.toThrow(message)
    })

    it('rejects traversal in sync paths', async () => {
      await expect(
        getHandler('status:sync-rename')({}, { oldPath: '正文/a.txt', newPath: '../outside.txt' })
      ).rejects.toThrow('状态路径无效')
      expect(mockStoreInstance.syncRename).not.toHaveBeenCalled()
    })
  })

  describe('handler registration', () => {
    it('应该注册所有 4 个 status handler', () => {
      const channels = [
        'status:set',
        'status:sync-delete', 'status:sync-rename', 'status:sync-move'
      ]
      for (const channel of channels) {
        expect(handlers.has(channel)).toBe(true)
      }
    })
  })
})