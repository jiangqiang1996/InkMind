/**
 * status store 覆盖率补充（不改动既有 tests/unit/renderer/stores/status.spec.ts）：
 * - hydrateFromTree：树中无状态文件清除残留缓存条目（外部删 status.json 场景）；
 *   幽灵条目整树重建清除（应用外删除的文件残留锁定）
 * - migratePath：目录移动时精确键与 `oldPath/` 前缀子孙键一并迁移；
 *   非命中键（无关路径/前缀相似但非子孙）保持不动
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useStatusStore } from '@/renderer/stores/status'
import type { FileTreeNodeData } from '@shared/types'

interface StatusApi {
  set: Mock
  syncDelete: Mock
  syncRename: Mock
  syncMove: Mock
}

function makeStatusApi(overrides: Partial<StatusApi> = {}): StatusApi {
  return {
    set: vi.fn().mockResolvedValue({ path: '', kind: 'file', status: 'locked', updatedAt: '1970-01-01T00:00:00.000Z' }),
    syncDelete: vi.fn().mockResolvedValue({ removed: false }),
    syncRename: vi.fn().mockResolvedValue({ migrated: false }),
    syncMove: vi.fn().mockResolvedValue({ migrated: false }),
    ...overrides,
  }
}

describe('status store — 覆盖率补充', () => {
  let api: StatusApi

  beforeEach(() => {
    setActivePinia(createPinia())
    api = makeStatusApi()
    vi.stubGlobal('window', { inkmind: { status: api } })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  describe('hydrateFromTree 残留清除', () => {
    it('文件在树中但状态记录已消失（无 status）时清除残留缓存条目', () => {
      const store = useStatusStore()
      // 预置缓存：模拟 status.json 被外部删除/损坏后主进程视为未锁定（节点不带 status）
      store.entries['正文/章1.txt'] = { status: 'locked', updatedAt: '2026-01-01T00:00:00.000Z' }
      const tree: FileTreeNodeData[] = [
        { type: 'file', name: '章1.txt', path: '正文/章1.txt' },
      ]

      store.hydrateFromTree(tree)

      // 残留条目必须清除：否则 isLocked 跨刷新误报锁定、误拦合法操作
      expect(store.entries['正文/章1.txt']).toBeUndefined()
      expect(store.isLocked('正文/章1.txt')).toBe(false)
    })

    it('嵌套目录中无状态文件同样清除残留缓存条目', () => {
      const store = useStatusStore()
      store.entries['正文/卷一/章2.txt'] = { status: 'locked', updatedAt: '2026-01-01T00:00:00.000Z' }
      const tree: FileTreeNodeData[] = [
        {
          type: 'directory', name: '正文', path: '正文',
          children: [
            {
              type: 'directory', name: '卷一', path: '正文/卷一',
              children: [
                { type: 'file', name: '章2.txt', path: '正文/卷一/章2.txt' },
              ],
            },
          ],
        },
      ]

      store.hydrateFromTree(tree)

      expect(store.entries['正文/卷一/章2.txt']).toBeUndefined()
    })

    it('幽灵条目（缓存有但树中已不存在的文件）被整树重建清除', () => {
      const store = useStatusStore()
      // 应用外删除的文件不会触发 syncDelete：缓存残留 locked 条目
      store.entries['正文/已删除.txt'] = { status: 'locked', updatedAt: '2026-01-01T00:00:00.000Z' }
      store.entries['正文/存在.txt'] = { status: 'unlocked', updatedAt: '2026-01-01T00:00:00.000Z' }
      const tree: FileTreeNodeData[] = [
        // 树中带 locked 状态的文件：水合后保留（覆盖时间戳为水合时刻）
        { type: 'file', name: '章1.txt', path: '正文/章1.txt', status: 'locked' },
        { type: 'file', name: '存在.txt', path: '正文/存在.txt', status: 'unlocked' },
      ]

      store.hydrateFromTree(tree)

      // 树中不存在的路径条目被清除；带状态的树节点保留
      expect(store.entries['正文/已删除.txt']).toBeUndefined()
      expect(store.entries['正文/章1.txt']?.status).toBe('locked')
      expect(store.entries['正文/存在.txt']?.status).toBe('unlocked')
    })
  })

  describe('syncDelete removed 分支', () => {
    it('主进程返回 removed:false（无落盘条目）时缓存条目保留', async () => {
      const store = useStatusStore()
      store.entries['正文/章1.txt'] = { status: 'locked', updatedAt: '2026-01-01T00:00:00.000Z' }
      api.syncDelete.mockResolvedValue({ filePath: '正文/章1.txt', removed: false })

      const result = await store.syncDelete('正文/章1.txt')

      expect(result).toEqual({ filePath: '正文/章1.txt', removed: false })
      // removed:false → 本地缓存不删除（主进程未确认落盘条目消失，不得单方面清缓存）
      expect(store.entries['正文/章1.txt']).toEqual({ status: 'locked', updatedAt: '2026-01-01T00:00:00.000Z' })
    })
  })

  describe('migratePath 子孙键迁移', () => {
    it('syncMove 目录：精确键与 `oldPath/` 前缀子孙键一并迁移到新前缀', async () => {
      const store = useStatusStore()
      store.entries['正文/卷一'] = { status: 'locked', updatedAt: '2026-03-01T00:00:00.000Z' }
      store.entries['正文/卷一/章1.txt'] = { status: 'locked', updatedAt: '2026-03-02T00:00:00.000Z' }
      store.entries['正文/卷一/章2.txt'] = { status: 'unlocked', updatedAt: '2026-03-03T00:00:00.000Z' }
      api.syncMove.mockResolvedValue({ oldPath: '正文/卷一', newPath: '归档/卷一', migrated: true })

      const result = await store.syncMove('正文/卷一', '归档/卷一')

      expect(result).toEqual({ oldPath: '正文/卷一', newPath: '归档/卷一', migrated: true })
      // 精确键迁移
      expect(store.entries['归档/卷一']).toEqual({ status: 'locked', updatedAt: '2026-03-01T00:00:00.000Z' })
      // 子孙键以新前缀重写（后缀保留）
      expect(store.entries['归档/卷一/章1.txt']).toEqual({ status: 'locked', updatedAt: '2026-03-02T00:00:00.000Z' })
      expect(store.entries['归档/卷一/章2.txt']).toEqual({ status: 'unlocked', updatedAt: '2026-03-03T00:00:00.000Z' })
      // 旧键全部清除
      expect(store.entries['正文/卷一']).toBeUndefined()
      expect(store.entries['正文/卷一/章1.txt']).toBeUndefined()
      expect(store.entries['正文/卷一/章2.txt']).toBeUndefined()
    })

    it('前缀相似但非子孙的键不受迁移影响（`oldPath/` 边界）', async () => {
      const store = useStatusStore()
      store.entries['正文/卷一'] = { status: 'locked', updatedAt: '2026-03-01T00:00:00.000Z' }
      // 「正文/卷一续」与 oldPath 前缀字符串相似，但不是 `正文/卷一/` 子孙：必须原样保留
      store.entries['正文/卷一续/章1.txt'] = { status: 'locked', updatedAt: '2026-03-04T00:00:00.000Z' }
      store.entries['其他/无关.txt'] = { status: 'locked', updatedAt: '2026-03-05T00:00:00.000Z' }
      api.syncRename.mockResolvedValue({ oldPath: '正文/卷一', newPath: '归档/卷一', migrated: true })

      await store.syncRename('正文/卷一', '归档/卷一')

      expect(store.entries['归档/卷一']).toEqual({ status: 'locked', updatedAt: '2026-03-01T00:00:00.000Z' })
      expect(store.entries['正文/卷一续/章1.txt']).toEqual({ status: 'locked', updatedAt: '2026-03-04T00:00:00.000Z' })
      expect(store.entries['其他/无关.txt']).toEqual({ status: 'locked', updatedAt: '2026-03-05T00:00:00.000Z' })
    })

    it('migrated:false 时缓存原样保留（主进程未落盘迁移）', async () => {
      const store = useStatusStore()
      store.entries['正文/卷一/章1.txt'] = { status: 'locked', updatedAt: '2026-03-01T00:00:00.000Z' }
      api.syncMove.mockResolvedValue({ oldPath: '正文/卷一', newPath: '归档/卷一', migrated: false })

      const result = await store.syncMove('正文/卷一', '归档/卷一')

      expect(result.migrated).toBe(false)
      expect(store.entries['正文/卷一/章1.txt']).toEqual({ status: 'locked', updatedAt: '2026-03-01T00:00:00.000Z' })
      expect(store.entries['归档/卷一/章1.txt']).toBeUndefined()
    })

    it('目录锁定的继承根随目录迁移到新路径', async () => {
      const store = useStatusStore()
      store.lockedDirectories.add('正文/卷一')
      api.syncMove.mockResolvedValue({ oldPath: '正文/卷一', newPath: '归档/卷一', migrated: true })
      await store.syncMove('正文/卷一', '归档/卷一')
      expect(store.lockedDirectories.has('正文/卷一')).toBe(false)
      expect(store.lockedDirectories.has('归档/卷一')).toBe(true)
      expect(store.isLocked('归档/卷一/章1.txt')).toBe(true)
    })
  })
})
