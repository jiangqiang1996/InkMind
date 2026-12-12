import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useStatusStore } from '@/renderer/stores/status'
import type { FileTreeNodeData } from '@shared/types'

interface StatusApi {
  set: ReturnType<typeof vi.fn>
  syncDelete: ReturnType<typeof vi.fn>
  syncRename: ReturnType<typeof vi.fn>
  syncMove: ReturnType<typeof vi.fn>
}

function makeStatusApi(overrides: Partial<StatusApi> = {}): StatusApi {
  return {
    // setStatus 以主进程返回的 updatedAt 为单一事实源：桩须携带落盘时间戳
    set: vi.fn().mockResolvedValue({ path: '', kind: 'file', status: 'locked', updatedAt: '1970-01-01T00:00:00.000Z' }),
    syncDelete: vi.fn().mockResolvedValue({ removed: false }),
    syncRename: vi.fn().mockResolvedValue({ migrated: false }),
    syncMove: vi.fn().mockResolvedValue({ migrated: false }),
    ...overrides,
  }
}

describe('status store', () => {
  let api: StatusApi

  beforeEach(() => {
    vi.restoreAllMocks()
    api = makeStatusApi()
    globalThis.window = { inkmind: { status: api } } as unknown as Window & typeof globalThis
    setActivePinia(createPinia())
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('has correct default state', () => {
    const store = useStatusStore()
    expect(store.entries).toEqual({})
    expect(store.lockedDirectories.size).toBe(0)
  })

  it('setStatus success updates entries', async () => {
    const store = useStatusStore()
    const fixedNow = '2026-06-15T12:00:00.000Z'
    // updatedAt 取主进程落盘返回值（不再用渲染层本地时钟）：桩直接给出落盘时间戳
    api.set.mockResolvedValue({ path: '/chapters/ch1.txt', kind: 'file', status: 'locked', updatedAt: fixedNow })

    await store.setStatus('/chapters/ch1.txt', 'file', 'locked')

    expect(api.set).toHaveBeenCalledWith({
      path: '/chapters/ch1.txt',
      kind: 'file',
      status: 'locked',
    })
    expect(store.entries['/chapters/ch1.txt']).toEqual({
      status: 'locked',
      updatedAt: fixedNow,
    })
  })

  it('setStatus on a directory records the inherited-lock root', async () => {
    const store = useStatusStore()
    await store.setStatus('正文', 'directory', 'locked')
    expect(store.lockedDirectories.has('正文')).toBe(true)
    expect(store.isLocked('正文/卷一/章1.txt')).toBe(true)
    await store.setStatus('正文', 'directory', 'unlocked')
    expect(store.lockedDirectories.has('正文')).toBe(false)
  })

  it('setStatus error throws', async () => {
    const store = useStatusStore()
    const err = new Error('IPC failure')
    api.set.mockRejectedValue(err)

    await expect(store.setStatus('/chapters/ch1.txt', 'file', 'locked')).rejects.toThrow('IPC failure')
  })

  it('hydrateFromTree populates entries from tree nodes', () => {
    const store = useStatusStore()
    const fixedNow = '2026-09-04T08:00:00.000Z'
    vi.spyOn(Date.prototype, 'toISOString').mockReturnValue(fixedNow)
    const tree: FileTreeNodeData[] = [
      {
        type: 'file',
        name: '章1.txt',
        path: '正文/章1.txt',
        status: 'locked',
        lockDirect: true,
      },
      {
        type: 'directory',
        name: '正文',
        path: '正文',
        status: 'locked',
        lockDirect: true,
        children: [
          {
            type: 'file',
            name: '章2.txt',
            path: '正文/章2.txt',
            status: 'unlocked',
          },
          // 无 status / status 为 null 的文件节点不应产生条目
          { type: 'file', name: '无状态.txt', path: '正文/无状态.txt' },
          { type: 'file', name: '空状态.txt', path: '正文/空状态.txt', status: null },
        ],
      },
    ]

    store.hydrateFromTree(tree)

    // 树节点不携带 updatedAt，期望值中的 updatedAt 必须由实现生成（独立于输入构造）
    expect(store.entries).toEqual({
      '正文/章1.txt': { status: 'locked', updatedAt: fixedNow },
      '正文': { status: 'locked', updatedAt: fixedNow },
      '正文/章2.txt': { status: 'unlocked', updatedAt: fixedNow },
    })
    // 直接锁定的目录进入继承集合（后代只带继承状态，不重复登记）
    expect(store.lockedDirectories.has('正文')).toBe(true)
  })

  it('isLocked returns true for locked files', () => {
    const store = useStatusStore()
    store.entries['正文/章1.txt'] = { status: 'locked', updatedAt: '' }
    expect(store.isLocked('正文/章1.txt')).toBe(true)
  })

  it('isLocked returns true for descendants of a locked directory', () => {
    const store = useStatusStore()
    store.lockedDirectories.add('正文/卷一')
    expect(store.isLocked('正文/卷一/章1.txt')).toBe(true)
    expect(store.isLocked('正文/卷一续/章1.txt')).toBe(false)
  })

  it('isLocked returns false for unlocked or missing files', () => {
    const store = useStatusStore()
    store.entries['正文/章1.txt'] = { status: 'unlocked', updatedAt: '' }
    expect(store.isLocked('正文/章1.txt')).toBe(false)
    expect(store.isLocked('正文/不存在.txt')).toBe(false)
  })

  it('syncDelete success removes from entries', async () => {
    const store = useStatusStore()
    store.entries['/chapters/ch1.txt'] = {
      status: 'locked',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    api.syncDelete.mockResolvedValue({ path: '/chapters/ch1.txt', removed: true })

    await store.syncDelete('/chapters/ch1.txt')

    expect(api.syncDelete).toHaveBeenCalledWith({ filePath: '/chapters/ch1.txt' })
    expect(store.entries['/chapters/ch1.txt']).toBeUndefined()
  })

  it('syncDelete on a directory clears descendants and direct locks', async () => {
    const store = useStatusStore()
    store.entries['正文/卷一'] = { status: 'locked', updatedAt: '' }
    store.entries['正文/卷一/章1.txt'] = { status: 'locked', updatedAt: '' }
    store.lockedDirectories.add('正文/卷一')
    api.syncDelete.mockResolvedValue({ path: '正文/卷一', removed: true })

    await store.syncDelete('正文/卷一')

    expect(store.entries['正文/卷一']).toBeUndefined()
    expect(store.entries['正文/卷一/章1.txt']).toBeUndefined()
    expect(store.lockedDirectories.size).toBe(0)
  })

  it('syncRename success transfers entries', async () => {
    const store = useStatusStore()
    store.entries['/chapters/old.txt'] = {
      status: 'locked',
      updatedAt: '2026-03-01T00:00:00.000Z',
    }
    api.syncRename.mockResolvedValue({ oldPath: '/chapters/old.txt', newPath: '/chapters/new.txt', migrated: true })

    await store.syncRename('/chapters/old.txt', '/chapters/new.txt')

    expect(api.syncRename).toHaveBeenCalledWith({
      oldPath: '/chapters/old.txt',
      newPath: '/chapters/new.txt',
    })
    expect(store.entries['/chapters/old.txt']).toBeUndefined()
    expect(store.entries['/chapters/new.txt']).toEqual({
      status: 'locked',
      updatedAt: '2026-03-01T00:00:00.000Z',
    })
  })

  it('syncRename when oldPath has no status does not transfer', async () => {
    const store = useStatusStore()
    // migrated: true 但本地无 oldPath 条目：不得把 undefined 展开写入新路径
    api.syncRename.mockResolvedValue({ oldPath: '/chapters/nonexistent.txt', newPath: '/chapters/new.txt', migrated: true })

    await store.syncRename('/chapters/nonexistent.txt', '/chapters/new.txt')

    expect(store.entries['/chapters/new.txt']).toBeUndefined()
  })

  it('syncMove success transfers entries', async () => {
    const store = useStatusStore()
    store.entries['/chapters/src.txt'] = {
      status: 'locked',
      updatedAt: '2026-04-01T00:00:00.000Z',
    }
    api.syncMove.mockResolvedValue({ oldPath: '/chapters/src.txt', newPath: '/chapters/dst.txt', migrated: true })

    await store.syncMove('/chapters/src.txt', '/chapters/dst.txt')

    expect(api.syncMove).toHaveBeenCalledWith({
      oldPath: '/chapters/src.txt',
      newPath: '/chapters/dst.txt',
    })
    expect(store.entries['/chapters/src.txt']).toBeUndefined()
    expect(store.entries['/chapters/dst.txt']).toEqual({
      status: 'locked',
      updatedAt: '2026-04-01T00:00:00.000Z',
    })
  })
})
