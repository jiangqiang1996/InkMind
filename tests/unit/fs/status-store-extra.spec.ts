/**
 * status-store 补充覆盖（-extra，不改动既有 status-store.spec.ts）
 *
 * 补充覆盖点（对齐全量重构后的 fail-closed + 内容级 revision 契约）：
 * - countTxtFiles：非 ENOENT 读取故障（对文件路径统计）经 writeLog 留痕后降级返回 0
 * - evictStatusStoreCache：逐出后 load 不再命中缓存实例（返回全新实例）
 * - load：首查 stat 瞬时故障（EBUSY）失败关闭——不按「文件缺失」自愈、不备份重建、不发布缓存；
 *   读前/读后 stat 元数据漂移按竞态拒绝；缓存发布前 stat 故障同样失败关闭
 * - save：落盘失败、落盘后写后复核 stat 故障、磁盘被外部改写（内容级 CAS 拒绝）、
 *   写后复核内容与落盘不符，四条失败路径均逐出缓存并上抛，未落盘/被拒变更不得经缓存暴露给后续 load
 * - backupAndRebuild：.bak 备份写入失败时失败关闭（不再被吞噬），原档逐字节保留
 * - rebuild v2：非对象条目/非法 status 丢弃、缺省 updatedAt 补当前时间、丢弃后回写规范化结果
 * - rebuild 旧代际（v1）：不做迁移，备份 .bak 后重建空结构
 * - syncRename：精确键迁移与无关键跳过；子孙键按相对段重接（目录重命名后锁定态不丢）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, stat } from 'node:fs/promises'
import type * as FsPromises from 'node:fs/promises'
import type { Stats } from 'node:fs'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { StatusStore, countTxtFiles, evictStatusStoreCache } from '../../../src/main/fs/status-store.js'
import { rmWithRetry } from '../../helpers/cleanup'

// 故障注入开关（hoisted）：
// - statFault：对命中后缀的第 from..from+times-1 次 stat（按路径计数，装填时归零）注入故障，
//   覆盖 load 首查 / 读前读后 / 缓存发布 / save 写前写后复核共用同一 stat 入口
// - statShift：按「同一路径的第 N 次 stat」平移 mtimeMs，驱动读期竞态分支
// - failWrite：接下来 N 次 writeTextAtomically 注入故障（可选限定目标后缀，驱动 .bak 备份失败）
// - readOverride：指定路径的第 N 次 readFile 返回受控内容（驱动写后复核内容不符）
const ctl = vi.hoisted(() => ({
  statFault: null as null | { suffix: string; from: number; times: number; message: string; gen: number },
  statFaultHits: new Map<string, { gen: number; n: number }>(),
  statShift: null as null | { suffix: string; from: number; to: number; deltaMs: number },
  failWrite: null as null | { times: number; suffix?: string },
  readOverride: null as null | { suffix: string; call: number; content: string },
  statCounts: new Map<string, number>(),
  readCounts: new Map<string, number>(),
}))

/** 路径归一：Windows 反斜杠统一为 '/'，使后缀匹配与平台无关 */
function pathKey(value: unknown): string {
  return String(value).replace(/\\/g, '/')
}

/** 装填 stat 故障并归零该后缀的命中计数（from 为装填后该路径的第 N 次 stat） */
function armStatFault(suffix: string, from: number, times: number, message: string): void {
  ctl.statFaultHits.clear()
  ctl.statFault = { suffix, from, times, message, gen: (ctl.statFault?.gen ?? 0) + 1 }
}

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  return {
    ...actual,
    stat: (async (...args: Parameters<typeof actual.stat>) => {
      const key = pathKey(args[0])
      const seen = (ctl.statCounts.get(key) ?? 0) + 1
      ctl.statCounts.set(key, seen)
      const fault = ctl.statFault
      if (fault && key.endsWith(fault.suffix)) {
        const hits = ctl.statFaultHits.get(fault.suffix)
        const n = hits && hits.gen === fault.gen ? hits.n + 1 : 1
        ctl.statFaultHits.set(fault.suffix, { gen: fault.gen, n })
        if (n >= fault.from && n < fault.from + fault.times) {
          const err = new Error(fault.message) as NodeJS.ErrnoException
          err.code = 'EBUSY'
          throw err
        }
      }
      const info = (await actual.stat(...args)) as Stats
      const shift = ctl.statShift
      if (shift && key.endsWith(shift.suffix) && seen >= shift.from && seen <= shift.to) {
        return { ...info, mtimeMs: Number(info.mtimeMs) + shift.deltaMs }
      }
      return info
    }) as typeof actual.stat,
    readFile: (async (...args: Parameters<typeof actual.readFile>) => {
      const key = pathKey(args[0])
      const seen = (ctl.readCounts.get(key) ?? 0) + 1
      ctl.readCounts.set(key, seen)
      const override = ctl.readOverride
      if (override && key.endsWith(override.suffix) && seen === override.call) {
        return override.content as Awaited<ReturnType<typeof actual.readFile>>
      }
      return actual.readFile(...args)
    }) as typeof actual.readFile,
  }
})

vi.mock('../../../src/main/fs/json-ops.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/fs/json-ops.js')>()
  return {
    ...actual,
    writeTextAtomically: (async (...args: Parameters<typeof actual.writeTextAtomically>) => {
      const fail = ctl.failWrite
      const target = pathKey(args[0])
      if (fail && fail.times > 0 && (fail.suffix === undefined || target.endsWith(fail.suffix))) {
        fail.times--
        const err = new Error('模拟故障: EIO') as NodeJS.ErrnoException
        err.code = 'EIO'
        throw err
      }
      return actual.writeTextAtomically(...args)
    }) as typeof actual.writeTextAtomically,
  }
})

const { mockWriteLog } = vi.hoisted(() => ({ mockWriteLog: vi.fn() }))

vi.mock('../../../src/main/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/logger.js')>()
  return { ...actual, writeLog: mockWriteLog }
})

let tmpDir: string

function statusPathOf(dir: string): string {
  return join(dir, '.inkmind', 'status.json')
}

function resetCtl(): void {
  ctl.statFault = null
  ctl.statFaultHits.clear()
  ctl.statShift = null
  ctl.failWrite = null
  ctl.readOverride = null
  ctl.statCounts.clear()
  ctl.readCounts.clear()
  mockWriteLog.mockReset()
}

/** main 域指定级别的留痕文案 */
function logMessages(level: string): string[] {
  return mockWriteLog.mock.calls
    .filter(call => call[0] === level && call[1] === 'main')
    .map(call => String(call[2]))
}

async function seedStatus(content: string): Promise<string> {
  await mkdir(join(tmpDir, '.inkmind'), { recursive: true })
  const path = statusPathOf(tmpDir)
  await writeFile(path, content, 'utf-8')
  return path
}

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'status-store-extra-'))
  resetCtl()
})

afterEach(async () => {
  resetCtl()
  await rmWithRetry(tmpDir)
})

describe('countTxtFiles（补充）', () => {
  it('非 ENOENT 读取故障留痕后按 0 降级', async () => {
    const filePath = join(tmpDir, 'not-a-dir.txt')
    await writeFile(filePath, '内容', 'utf-8')
    // 对普通文件路径统计：readdir 报 ENOTDIR（非 ENOENT）→ 留痕 + 返回 0
    await expect(countTxtFiles(filePath)).resolves.toBe(0)
    const warn = logMessages('warn')
    expect(warn).toHaveLength(1)
    expect(warn[0]).toContain('status_txt_count_failed')
    expect(warn[0]).toContain('ENOTDIR')
  })
})

describe('缓存生命周期', () => {
  it('mtime 未变时 load 命中缓存返回同一实例；evictStatusStoreCache 逐出后返回全新实例', async () => {
    const store1 = await StatusStore.load(tmpDir)
    store1.setStatus('正文/章1.txt', 'file', 'locked')
    const store2 = await StatusStore.load(tmpDir)
    // 缓存命中：同一实例，内存态变更可见
    expect(store2).toBe(store1)
    expect(store2.isLocked('正文/章1.txt')).toBe(true)

    evictStatusStoreCache(tmpDir)
    const store3 = await StatusStore.load(tmpDir)
    // 逐出后全量重读磁盘：全新实例，未落盘的内存态变更不可见
    expect(store3).not.toBe(store1)
    expect(store3.isLocked('正文/章1.txt')).toBe(false)
  })

  it('load 首查 stat 瞬时失败（EBUSY）失败关闭：不按缺失自愈、不备份重建、不发布缓存', async () => {
    const valid = JSON.stringify({
      schemaVersion: 3,
      files: { '正文/章1.txt': { status: 'locked', updatedAt: '2024-01-01T00:00:00.000Z' } },
    })
    await seedStatus(valid)

    armStatFault('.inkmind/status.json', 1, 1, '模拟故障: EBUSY')
    // 瞬时 stat 故障不得被当成「文件不存在」走自愈创建：整体失败关闭
    await expect(StatusStore.load(tmpDir)).rejects.toThrow('模拟故障: EBUSY')
    expect(logMessages('error').some(message => message.includes('status_stat_failed'))).toBe(true)
    // 禁止自愈清空：既不重建 status.json 也不产出 .bak
    expect(existsSync(statusPathOf(tmpDir) + '.bak')).toBe(false)
    expect(await readFile(statusPathOf(tmpDir), 'utf-8')).toBe(valid)
    // 故障恢复后内容完好（锁定态不丢）
    const recovered = await StatusStore.load(tmpDir)
    expect(recovered.isLocked('正文/章1.txt')).toBe(true)
  })

  it('读前/读后 stat 元数据漂移按竞态拒绝（readStableSnapshot 防线）', async () => {
    const valid = JSON.stringify({
      schemaVersion: 3,
      files: { '正文/章1.txt': { status: 'locked', updatedAt: '2024-01-01T00:00:00.000Z' } },
    })
    await seedStatus(valid)
    // status.json 上的第 3 次 stat（load 首查 → 读前 → 读后）平移 mtime：读前读后不一致即竞态
    ctl.statShift = { suffix: '.inkmind/status.json', from: 3, to: 3, deltaMs: 5000 }
    await expect(StatusStore.load(tmpDir)).rejects.toThrow('状态文件读取期间发生变化')
    expect(logMessages('warn').some(message => message.includes('status_read_raced'))).toBe(true)
    expect(logMessages('error').some(message => message.includes('status_read_failed'))).toBe(true)
    // 竞态路径不触碰数据：原档保留且不产备份
    expect(existsSync(statusPathOf(tmpDir) + '.bak')).toBe(false)
    expect(await readFile(statusPathOf(tmpDir), 'utf-8')).toBe(valid)
  })

  it('缓存发布前 stat 失败：load 失败关闭且不缓存（cacheAndReturn 分支）', async () => {
    // 目录不存在 → createDefault（首查 stat ENOENT、读前读后复核各 1 次），第 4 次 stat 是缓存发布前复核
    armStatFault('.inkmind/status.json', 4, 1, '模拟故障: EBUSY')
    await expect(StatusStore.load(tmpDir)).rejects.toThrow('模拟故障: EBUSY')
    expect(logMessages('error').some(message => message.includes('status_cache_publish_stat_failed'))).toBe(true)
    // 未发布缓存：再次 load 走完整创建/读取路径，不复用失败实例
    const retry = await StatusStore.load(tmpDir)
    expect(retry.getAllEntries()).toEqual({ files: {}, directories: {} })
  })
})

describe('save（补充）', () => {
  it('落盘失败时逐出缓存并上抛，未落盘变更不经缓存暴露', async () => {
    const store = await StatusStore.load(tmpDir)
    store.setStatus('正文/章1.txt', 'file', 'locked')
    ctl.failWrite = { times: 1 }
    await expect(store.save(tmpDir)).rejects.toThrow('模拟故障: EIO')
    expect(logMessages('error').some(message => message.includes('status_save_write_failed'))).toBe(true)
    // 缓存已逐出：后续 load 从磁盘重载，看不到未落盘的内存态变更
    const reloaded = await StatusStore.load(tmpDir)
    expect(reloaded).not.toBe(store)
    expect(reloaded.isLocked('正文/章1.txt')).toBe(false)
  })

  it('写后复核 stat 失败：save 失败关闭并逐出缓存，数据完好可重读', async () => {
    const store = await StatusStore.load(tmpDir)
    store.setStatus('正文/章1.txt', 'file', 'locked')
    await store.save(tmpDir)
    // 正常 save 后 load 命中缓存（同一实例）
    expect(await StatusStore.load(tmpDir)).toBe(store)

    store.setStatus('正文/章2.txt', 'file', 'locked')
    // save 内 status.json 的 stat 序列：写前复核 2 次（第 1、2 次）→ 写后复核首个 stat（第 3 次）失败
    armStatFault('.inkmind/status.json', 3, 1, '模拟故障: EBUSY')
    await expect(store.save(tmpDir)).rejects.toThrow('模拟故障: EBUSY')
    expect(logMessages('error').some(message => message.includes('status_save_postcheck_failed'))).toBe(true)
    const reloaded = await StatusStore.load(tmpDir)
    expect(reloaded).not.toBe(store)
    // 数据已落盘：重读实例可见两次变更
    expect(reloaded.isLocked('正文/章1.txt')).toBe(true)
    expect(reloaded.isLocked('正文/章2.txt')).toBe(true)
  })

  it('磁盘被外部改写后 save 按内容级 CAS 拒绝（不覆盖外部内容）', async () => {
    const store = await StatusStore.load(tmpDir)
    store.setStatus('正文/章1.txt', 'file', 'locked')
    await store.save(tmpDir)

    // 外部改写（另一进程/工具改了 status.json）：内容级 revision 失配
    const external = JSON.stringify({
      schemaVersion: 3,
      files: { '正文/章9.txt': { status: 'locked', updatedAt: '2025-01-01T00:00:00.000Z' } },
    })
    await writeFile(statusPathOf(tmpDir), external, 'utf-8')

    store.setStatus('正文/章2.txt', 'file', 'unlocked')
    await expect(store.save(tmpDir)).rejects.toThrow('状态文件已被外部修改，拒绝覆盖')
    expect(logMessages('warn').some(message => message.includes('status_save_cas_rejected'))).toBe(true)
    // 外部内容不被覆盖
    expect(await readFile(statusPathOf(tmpDir), 'utf-8')).toBe(external)
  })

  it('写后复核内容与落盘不符：save 失败关闭并逐出缓存', async () => {
    const store = await StatusStore.load(tmpDir)
    store.setStatus('正文/章1.txt', 'file', 'locked')
    // status.json 的读取序列：createDefault 复核 1 次 → save 写前复核 1 次 → 写后复核 1 次（第 3 次受控）
    ctl.readOverride = {
      suffix: '.inkmind/status.json',
      call: 3,
      content: JSON.stringify({ schemaVersion: 3, files: {} }),
    }
    await expect(store.save(tmpDir)).rejects.toThrow('状态文件读取期间发生变化')
    expect(logMessages('warn').some(message => message.includes('status_save_postcheck_failed'))).toBe(true)
    // 缓存逐出：重读走磁盘真值
    const reloaded = await StatusStore.load(tmpDir)
    expect(reloaded).not.toBe(store)
    // 写盘本身已成功，落盘内容（章1 锁定）完好
    expect(reloaded.isLocked('正文/章1.txt')).toBe(true)
  })
})

describe('backupAndRebuild（备份失败时失败关闭）', () => {
  it('.bak 写入失败时 load 上抛，原档逐字节保留（不重建、不清空）', async () => {
    const broken = 'not-json'
    await seedStatus(broken)
    // .bak 路径被目录占用：备份写入必然失败（rename 目标为目录 → EPERM）
    await mkdir(statusPathOf(tmpDir) + '.bak', { recursive: true })
    ctl.failWrite = { times: 1, suffix: '.bak' }
    await expect(StatusStore.load(tmpDir)).rejects.toThrow()
    expect(logMessages('error').some(message => message.includes('status_backup_failed'))).toBe(true)
    // 备份不可用即不自愈：原损坏档原样保留
    expect(await readFile(statusPathOf(tmpDir), 'utf-8')).toBe(broken)
  })
})

describe('rebuild（补充）', () => {
  it('v2 非法条目丢弃、缺省 updatedAt 补当前时间，并回写规范化结果', async () => {
    await seedStatus(JSON.stringify({
      schemaVersion: 3,
      files: {
        'junk.txt': 'not-an-object',
        'weird.txt': { status: 'archived' },
        'locked.txt': { status: 'locked' },
        'ok.txt': { status: 'unlocked', updatedAt: '2024-01-01T00:00:00.000Z' },
      },
    }))
    const store = await StatusStore.load(tmpDir)
    const chapters = store.getAllEntries().files
    // 非对象条目与非法 status 条目被丢弃
    expect(Object.keys(chapters).sort()).toEqual(['locked.txt', 'ok.txt'])
    // 缺省 updatedAt 补当前时间（ISO 字符串）
    expect(chapters['locked.txt'].updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(chapters['ok.txt'].updatedAt).toBe('2024-01-01T00:00:00.000Z')
    // 丢弃过非法条目 → 规范化结果立即回写磁盘
    evictStatusStoreCache(tmpDir)
    const onDisk = JSON.parse(await readFile(statusPathOf(tmpDir), 'utf-8'))
    expect(Object.keys(onDisk.files).sort()).toEqual(['locked.txt', 'ok.txt'])
  })

  it('v1 旧代际数据不做迁移：备份 .bak 后重建空结构', async () => {
    const legacy = JSON.stringify({
      schemaVersion: 1,
      files: { 'done.txt': { status: 'completed', updatedAt: 12345 } },
    })
    await seedStatus(legacy)
    const store = await StatusStore.load(tmpDir)
    expect(store.getAllEntries()).toEqual({ files: {}, directories: {} })
    expect(await readFile(statusPathOf(tmpDir) + '.bak', 'utf-8')).toBe(legacy)
    expect(logMessages('warn').some(message => message.includes('status_rebuilt'))).toBe(true)
  })
})

describe('syncRename（目录前缀批量迁移）', () => {
  it('精确键迁移、无关键保持不动，旧前缀键不留幽灵', async () => {
    const store = await StatusStore.load(tmpDir)
    store.setStatus('正文/卷1', 'file', 'locked')
    store.setStatus('资料库/notes.md', 'file', 'locked')

    const result = store.syncRename('正文/卷1', '正文/第一卷')
    expect(result.migrated).toBe(true)
    // 精确键整体换名
    expect(store.isLocked('正文/第一卷')).toBe(true)
    // 旧键清除（不留幽灵键）
    expect(store.isLocked('正文/卷1')).toBe(false)
    // 无关键不受影响
    expect(store.isLocked('资料库/notes.md')).toBe(true)
  })

  // 目录重命名后子孙锁定态必须随键迁移（src 已修复：子孙键按「相对段」重接，分隔符保留）
  it('子孙键迁移保留路径分隔符：目录重命名后锁定态不丢', async () => {
    const store = await StatusStore.load(tmpDir)
    store.setStatus('正文/卷1/章1.txt', 'file', 'locked')
    store.setStatus('正文/卷1/卷首/章0.txt', 'file', 'locked')

    store.syncRename('正文/卷1', '正文/第一卷')

    expect(store.isLocked('正文/第一卷/章1.txt')).toBe(true)
    expect(store.isLocked('正文/第一卷/卷首/章0.txt')).toBe(true)
    expect(store.isLocked('正文/卷1/章1.txt')).toBe(false)
  })
})

describe('load 损坏路径（0 字节文件）', () => {
  it('status.json 为 0 字节空文件时按 JSON 损坏留痕，备份 0 字节 .bak 后重建', async () => {
    await seedStatus('')
    const store = await StatusStore.load(tmpDir)
    expect(store.getAllEntries()).toEqual({ files: {}, directories: {} })
    // 损坏留痕统一走 status_corrupt_json（与读期竞态、schema 无效的取证形态可辨认）
    const warn = logMessages('warn')
    expect(warn.some(message => message.includes('status_corrupt_json'))).toBe(true)
    expect(warn.some(message => message.includes('status_rebuilt'))).toBe(true)
    // 空文件备份产物为 0 字节 .bak，保留取证一致性
    expect(existsSync(statusPathOf(tmpDir) + '.bak')).toBe(true)
    expect((await stat(statusPathOf(tmpDir) + '.bak')).size).toBe(0)
    expect(JSON.parse(await readFile(statusPathOf(tmpDir), 'utf-8'))).toEqual({ schemaVersion: 3, files: {}, directories: {} })
  })
})
