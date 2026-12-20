/**
 * 锁定台账存储单元测试（锁定/未锁定 二态模型，schemaVersion 3：文件与目录分表）
 *
 * 覆盖：load/save/getStatus/setStatus/isLocked/lockSourceOf/hasLockedUnder/
 * syncDelete/syncRename/syncMove/getAllEntries/countTxtFiles，以及目录锁定对后代的继承
 * 与 schema 无效自愈（备份重建，历史代际数据不做迁移）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile as readStatusFile } from 'node:fs/promises'

// node:fs/promises 的 stat 注入缝（默认透传真实实现）：loadForRead「首次 stat 通过、
// 装载读取已消失」的窗口竞态需要受控注入（ESM 命名空间不可 spyOn）
const statCtl = vi.hoisted(() => ({ calls: 0, failFromCall: null as null | number }))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const stat = async (...args: Parameters<typeof actual.stat>) => {
    statCtl.calls += 1
    if (statCtl.failFromCall !== null && statCtl.calls >= statCtl.failFromCall) {
      throw Object.assign(new Error('ENOENT: no such file or directory, stat'), { code: 'ENOENT' })
    }
    return actual.stat(...args)
  }
  return { ...actual, stat, default: { ...actual, stat } }
})
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { StatusStore, countTxtFiles } from '../../../src/main/fs/status-store'
import { rmWithRetry } from '../../helpers/cleanup'

describe('StatusStore', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'status-store-test-'))
  })

  afterEach(async () => {
    await rmWithRetry(tmpDir)
  })

  describe('load（自愈机制）', () => {
    it('status.json 不存在时创建默认结构（schemaVersion 3）', async () => {
      const store = await StatusStore.load(tmpDir)
      const statusPath = join(tmpDir, '.inkmind', 'status.json')
      const raw = await readStatusFile(statusPath, 'utf-8')
      const data = JSON.parse(raw)
      expect(data.schemaVersion).toBe(3)
      expect(data.files).toEqual({})
      expect(data.directories).toEqual({})
      expect(store.getAllEntries()).toEqual({ files: {}, directories: {} })
    })

    it('status.json 不可解析时备份原始内容后重建', async () => {
      const statusPath = join(tmpDir, '.inkmind', 'status.json')
      await mkdir(join(tmpDir, '.inkmind'), { recursive: true })
      await writeFile(statusPath, 'not-json', 'utf-8')
      const store = await StatusStore.load(tmpDir)
      expect(store.getAllEntries()).toEqual({ files: {}, directories: {} })
      // JSON.parse 失败走 load() 的 catch 分支：与 rebuild → backupAndRebuild 统一，先备份再重建（避免不可逆丢失）
      expect(existsSync(statusPath + '.bak')).toBe(true)
      expect(await readStatusFile(statusPath + '.bak', 'utf-8')).toBe('not-json')
      const data = JSON.parse(await readStatusFile(statusPath, 'utf-8'))
      expect(data).toEqual({ schemaVersion: 3, files: {}, directories: {} })
    })

    it('status.json 读取阶段失败（raw 为空）时 rethrow，不备份重建', async () => {
      // 用目录占位 status.json：existsSync 通过但 readFile 抛 EISDIR——模拟 EBUSY/权限类瞬时读取失败
      const statusPath = join(tmpDir, '.inkmind', 'status.json')
      await mkdir(statusPath, { recursive: true })
      await expect(StatusStore.load(tmpDir)).rejects.toThrow()
      // 禁止自愈清空：不得生成 .bak，也不得覆盖原路径
      expect(existsSync(statusPath + '.bak')).toBe(false)
    })

    it('status.json 可解析但 schema 非法时备份并重建', async () => {
      const statusPath = join(tmpDir, '.inkmind', 'status.json')
      await mkdir(join(tmpDir, '.inkmind'), { recursive: true })
      const broken = JSON.stringify({ schemaVersion: 99, junk: true })
      await writeFile(statusPath, broken, 'utf-8')
      const store = await StatusStore.load(tmpDir)
      expect(store.getAllEntries()).toEqual({ files: {}, directories: {} })
      // 走 rebuild() 的 backupAndRebuild 路径：旧文件备份至 .bak
      expect(existsSync(statusPath + '.bak')).toBe(true)
      expect(await readStatusFile(statusPath + '.bak', 'utf-8')).toBe(broken)
      const data = JSON.parse(await readStatusFile(statusPath, 'utf-8'))
      expect(data).toEqual({ schemaVersion: 3, files: {}, directories: {} })
    })

    it('旧代际（chapters 表）不迁移：备份后重建为空台账', async () => {
      const statusPath = join(tmpDir, '.inkmind', 'status.json')
      await mkdir(join(tmpDir, '.inkmind'), { recursive: true })
      const legacy = JSON.stringify({ schemaVersion: 2, chapters: { '正文/章1.txt': { status: 'locked', updatedAt: 'x' } } })
      await writeFile(statusPath, legacy, 'utf-8')
      const store = await StatusStore.load(tmpDir)
      expect(store.isLocked('正文/章1.txt')).toBe(false)
      expect(await readStatusFile(statusPath + '.bak', 'utf-8')).toBe(legacy)
    })
  })

  describe('getStatus / setStatus', () => {
    it('未标记的条目返回 unlocked 默认状态', async () => {
      const store = await StatusStore.load(tmpDir)
      const result = store.getStatus('正文/卷1/章1.txt', 'file')
      expect(result.status).toBe('unlocked')
      expect(result.updatedAt).toBeNull()
    })

    it('标记为 locked 后可查询直接状态', async () => {
      const store = await StatusStore.load(tmpDir)
      store.setStatus('正文/卷1/章1.txt', 'file', 'locked')
      const result = store.getStatus('正文/卷1/章1.txt', 'file')
      expect(result.status).toBe('locked')
      expect(result.updatedAt).toBeTruthy()
      expect(store.isDirectlyLocked('正文/卷1/章1.txt', 'file')).toBe(true)
    })

    it('锁定可切换为解锁', async () => {
      const store = await StatusStore.load(tmpDir)
      store.setStatus('正文/卷1/章1.txt', 'file', 'locked')
      store.setStatus('正文/卷1/章1.txt', 'file', 'unlocked')
      expect(store.getStatus('正文/卷1/章1.txt', 'file').status).toBe('unlocked')
      expect(store.isLocked('正文/卷1/章1.txt')).toBe(false)
    })

    it('isLocked 正确反映锁定状态', async () => {
      const store = await StatusStore.load(tmpDir)
      expect(store.isLocked('正文/卷1/章1.txt')).toBe(false)
      store.setStatus('正文/卷1/章1.txt', 'file', 'locked')
      expect(store.isLocked('正文/卷1/章1.txt')).toBe(true)
    })

    it('目录锁定对全部后代继承，解锁父目录即整体释放', async () => {
      const store = await StatusStore.load(tmpDir)
      store.setStatus('正文', 'directory', 'locked')
      expect(store.isLocked('正文/卷1/章1.txt')).toBe(true)
      expect(store.isLocked('正文/卷1')).toBe(true)
      expect(store.lockSourceOf('正文/卷1/章1.txt')).toBe('ancestor')
      expect(store.isLocked('设计/世界观/规则.md')).toBe(false)
      store.setStatus('正文', 'directory', 'unlocked')
      expect(store.isLocked('正文/卷1/章1.txt')).toBe(false)
    })

    it('祖先目录解锁后，后代自身的直接锁定仍然生效', async () => {
      const store = await StatusStore.load(tmpDir)
      store.setStatus('正文/卷1/章1.txt', 'file', 'locked')
      store.setStatus('正文', 'directory', 'locked')
      store.setStatus('正文', 'directory', 'unlocked')
      expect(store.isLocked('正文/卷1/章1.txt')).toBe(true)
      expect(store.lockSourceOf('正文/卷1/章1.txt')).toBe('self')
    })

    it('hasLockedUnder 检测目录子树内的锁定条目', async () => {
      const store = await StatusStore.load(tmpDir)
      expect(store.hasLockedUnder('正文')).toBe(false)
      store.setStatus('正文/卷1/章1.txt', 'file', 'locked')
      expect(store.hasLockedUnder('正文')).toBe(true)
      expect(store.hasLockedUnder('正文/卷2')).toBe(false)
      expect(store.hasLockedUnder('正文/卷1/章1.txt')).toBe(true)
      // 未锁定条目不得被当成锁定命中；目录表内的锁定条目同样计入
      store.setStatus('正文/卷1/章0.txt', 'file', 'unlocked')
      store.setStatus('正文/卷1/子目录', 'directory', 'locked')
      expect(store.hasLockedUnder('正文/卷1')).toBe(true)
    })

    it('大小写不敏感平台按文件系统身份命中锁定（换一种拼写不能绕过）', async () => {
      const store = await StatusStore.load(tmpDir)
      store.setStatus('正文/卷1/Chapter-A.txt', 'file', 'locked')
      // Windows/macOS 同一物理文件；Linux 大小写敏感，两个路径是不同文件
      const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin'
      expect(store.isLocked('正文/卷1/chapter-a.txt')).toBe(caseInsensitive)
      // 反斜杠拼写同样归一到 POSIX 键
      expect(store.isLocked('正文\\卷1\\chapter-a.txt')).toBe(caseInsensitive)
    })
  })

  describe('同身份键的解锁与删除（大小写/分隔符变体）', () => {
    const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin'

    it('大小写变体写解锁后不得留下旧锁（isLocked 不再命中）', async () => {
      const store = await StatusStore.load(tmpDir)
      store.setStatus('正文/卷1/Chapter-A.txt', 'file', 'locked')
      store.setStatus('正文/卷1/chapter-a.txt', 'file', 'unlocked')
      expect(store.isLocked('正文/卷1/Chapter-A.txt')).toBe(caseInsensitive ? false : true)
      if (caseInsensitive) expect(Object.keys(store.getAllEntries().files)).toHaveLength(1)
    })

    it('大小写变体删除同样命中旧键（不留下陈旧锁）', async () => {
      const store = await StatusStore.load(tmpDir)
      store.setStatus('正文/卷1/Chapter-A.txt', 'file', 'locked')
      const result = store.syncDelete('正文/卷1/chapter-a.txt')
      expect(result.removed).toBe(caseInsensitive)
      expect(store.isLocked('正文/卷1/Chapter-A.txt')).toBe(caseInsensitive ? false : true)
    })

    it('目录重命名按身份匹配旧前缀（大小写变体也能迁移子孙锁）', async () => {
      const store = await StatusStore.load(tmpDir)
      store.setStatus('正文/Vol-1/Chapter-A.txt', 'file', 'locked')
      const result = store.syncRename('正文/vol-1', '正文/vol-2')
      expect(result.migrated).toBe(caseInsensitive)
      if (caseInsensitive) expect(store.isLocked('正文/vol-2/Chapter-A.txt')).toBe(true)
    })
  })

  describe('syncDelete', () => {
    it('删除已标记的条目', async () => {
      const store = await StatusStore.load(tmpDir)
      store.setStatus('正文/卷1/章1.txt', 'file', 'locked')
      const result = store.syncDelete('正文/卷1/章1.txt')
      expect(result.removed).toBe(true)
      expect(store.getStatus('正文/卷1/章1.txt', 'file').status).toBe('unlocked')
    })

    it('删除目录时连带清理全部后代的直接条目（文件与目录两张表）', async () => {
      const store = await StatusStore.load(tmpDir)
      store.setStatus('正文/卷1', 'directory', 'locked')
      store.setStatus('正文/卷1/章1.txt', 'file', 'locked')
      store.setStatus('正文/卷2/章1.txt', 'file', 'locked')
      const result = store.syncDelete('正文/卷1')
      expect(result.removed).toBe(true)
      expect(store.isDirectlyLocked('正文/卷1', 'directory')).toBe(false)
      expect(store.isDirectlyLocked('正文/卷1/章1.txt', 'file')).toBe(false)
      expect(store.isDirectlyLocked('正文/卷2/章1.txt', 'file')).toBe(true)
    })

    it('幂等：删除不存在的条目', async () => {
      const store = await StatusStore.load(tmpDir)
      const result = store.syncDelete('不存在的文件.txt')
      expect(result.removed).toBe(false)
    })
  })

  describe('syncRename', () => {
    it('重命名时迁移状态到新路径', async () => {
      const store = await StatusStore.load(tmpDir)
      store.setStatus('正文/卷1/章1.txt', 'file', 'locked')
      const result = store.syncRename('正文/卷1/章1.txt', '正文/卷1/新章.txt')
      expect(result.migrated).toBe(true)
      expect(store.getStatus('正文/卷1/新章.txt', 'file').status).toBe('locked')
      expect(store.getStatus('正文/卷1/章1.txt', 'file').status).toBe('unlocked')
    })

    it('目录重命名迁移目录条目与后代条目', async () => {
      const store = await StatusStore.load(tmpDir)
      store.setStatus('正文/卷1', 'directory', 'locked')
      const result = store.syncRename('正文/卷1', '正文/第一卷')
      expect(result.migrated).toBe(true)
      expect(store.isDirectlyLocked('正文/第一卷', 'directory')).toBe(true)
      expect(store.isLocked('正文/第一卷/章1.txt')).toBe(true)
    })

    it('子孙键拼写与入参不一致（分隔符变体）时按归一形态重接，不产出损坏键', async () => {
      // 台账键来自外部写入时可能是反斜杠拼写：前缀按文件系统身份命中，
      // 相对段改从归一键切出（偏移按 oldPath 原样长度硬切会切出残段）
      const store = await StatusStore.load(tmpDir)
      store.setStatus('正文\\卷1\\章1.txt', 'file', 'locked')
      const result = store.syncRename('正文/卷1', '正文/第一卷')
      expect(result.migrated).toBe(true)
      expect(store.getStatus('正文/第一卷/章1.txt', 'file').status).toBe('locked')
      expect(store.getStatus('正文/卷1/章1.txt', 'file').status).toBe('unlocked')
    })

    it('重命名不存在的条目返回 migrated=false', async () => {
      const store = await StatusStore.load(tmpDir)
      const result = store.syncRename('不存在.txt', '新.txt')
      expect(result.migrated).toBe(false)
    })
  })

  describe('syncMove', () => {
    it('移动时迁移状态到新路径', async () => {
      const store = await StatusStore.load(tmpDir)
      store.setStatus('正文/卷1/章1.txt', 'file', 'locked')
      const result = store.syncMove('正文/卷1/章1.txt', '正文/卷2/章1.txt')
      expect(result.migrated).toBe(true)
      expect(store.getStatus('正文/卷2/章1.txt', 'file').status).toBe('locked')
    })
  })

  describe('save（持久化）', () => {
    it('保存后重新加载状态不丢失', async () => {
      const store = await StatusStore.load(tmpDir)
      store.setStatus('正文/卷1/章1.txt', 'file', 'locked')
      store.setStatus('正文/卷1', 'directory', 'locked')
      await store.save(tmpDir)
      const store2 = await StatusStore.load(tmpDir)
      expect(store2.getStatus('正文/卷1/章1.txt', 'file').status).toBe('locked')
      expect(store2.isDirectlyLocked('正文/卷1', 'directory')).toBe(true)
    })
  })

  describe('getAllEntries', () => {
    it('返回文件与目录两张表的快照', async () => {
      const store = await StatusStore.load(tmpDir)
      store.setStatus('正文/章1.txt', 'file', 'locked')
      store.setStatus('正文', 'directory', 'unlocked')
      const all = store.getAllEntries()
      expect(all.files['正文/章1.txt'].status).toBe('locked')
      expect(all.directories['正文'].status).toBe('unlocked')
      expect(Object.keys(all.files).length).toBe(1)
      expect(Object.keys(all.directories).length).toBe(1)
    })
  })

  describe('countTxtFiles', () => {
    it('递归统计 .txt 文件数量', async () => {
      await mkdir(join(tmpDir, '正文', '卷1'), { recursive: true })
      await writeFile(join(tmpDir, '正文', '卷1', '章1.txt'), 'content', 'utf-8')
      await writeFile(join(tmpDir, '正文', '卷1', '章2.txt'), 'content', 'utf-8')
      await writeFile(join(tmpDir, '正文', '前言.md'), '# 前言', 'utf-8')
      const count = await countTxtFiles(join(tmpDir, '正文'))
      expect(count).toBe(2)
    })

    it('目录不存在时返回 0', async () => {
      const count = await countTxtFiles(join(tmpDir, '不存在的目录'))
      expect(count).toBe(0)
    })
  })

  describe('loadForRead 只读装载（写执法热路径）', () => {
    it('台账缺失：空快照返回且不制造台账文件', async () => {
      const store = await StatusStore.loadForRead(tmpDir)
      expect(store.isLocked('正文/任意.txt')).toBe(false)
      expect(existsSync(join(tmpDir, '.inkmind'))).toBe(false)
    })

    it('台账在首次 stat 与装载读取之间消失：noCreate 按空快照返回，不重建台账', async () => {
      // 注入窗口：外层 stat（第 1 次）看到文件，loadInner 的 statMetadata（第 2 次）已 ENOENT——
      // 查锁不落盘契约，绝不走 createDefault 重建台账或复活 .inkmind 目录壳
      await mkdir(join(tmpDir, '.inkmind'), { recursive: true })
      const statusPath = join(tmpDir, '.inkmind', 'status.json')
      await writeFile(statusPath, '{}', 'utf-8')
      statCtl.calls = 0
      statCtl.failFromCall = 2
      try {
        const store = await StatusStore.loadForRead(tmpDir)
        expect(store.isLocked('正文/任意.txt')).toBe(false)
      } finally {
        statCtl.failFromCall = null
      }
      await expect(readStatusFile(statusPath, 'utf-8')).resolves.toBe('{}')
    })

    it('台账 JSON 损坏时 fail-closed 拒绝装载且不重写/备份', async () => {
      await mkdir(join(tmpDir, '.inkmind'), { recursive: true })
      const statusPath = join(tmpDir, '.inkmind', 'status.json')
      await writeFile(statusPath, '{broken', 'utf-8')
      await expect(StatusStore.loadForRead(tmpDir)).rejects.toThrow('状态文件损坏')
      await expect(readStatusFile(statusPath, 'utf-8')).resolves.toBe('{broken')
      expect(existsSync(`${statusPath}.bak`)).toBe(false)
    })

    it('台账 schema 非法时 fail-closed 拒绝装载且不重写', async () => {
      await mkdir(join(tmpDir, '.inkmind'), { recursive: true })
      const statusPath = join(tmpDir, '.inkmind', 'status.json')
      const legacy = JSON.stringify({ schemaVersion: 2, files: {} })
      await writeFile(statusPath, legacy, 'utf-8')
      await expect(StatusStore.loadForRead(tmpDir)).rejects.toThrow('状态文件损坏或形态无效')
      await expect(readStatusFile(statusPath, 'utf-8')).resolves.toBe(legacy)
    })

    it('台账条目形态需规范化时 fail-closed 拒绝装载且不重写', async () => {
      await mkdir(join(tmpDir, '.inkmind'), { recursive: true })
      const statusPath = join(tmpDir, '.inkmind', 'status.json')
      const dirty = JSON.stringify({ schemaVersion: 3, files: { '正文/a.txt': { status: 'locked' } }, directories: {} })
      await writeFile(statusPath, dirty, 'utf-8')
      await expect(StatusStore.loadForRead(tmpDir)).rejects.toThrow('状态文件损坏或形态无效')
      await expect(readStatusFile(statusPath, 'utf-8')).resolves.toBe(dirty)
    })
  })
})
