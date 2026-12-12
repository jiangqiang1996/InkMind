/**
 * status-store 补充覆盖分片二（-extra2）
 *
 * 覆盖 status-store-extra.spec.ts 未触达的三类分支：
 * - 代际守卫：load/create/备份重建期间 evictStatusStoreCache 逐出（缓存代号推进）后，
 *   在途任务按「状态存储生命周期已结束」失败关闭，且绝不把在途结果发布为缓存；
 * - 缓存发布裁决：发布前文件元数据漂移（concurrent_change 拒绝发布）；
 * - 首次创建的独占创建竞态（wx 的 EEXIST 重读 / 非 EEXIST 失败关闭）、创建后复核
 *   失败与复核内容不符；
 * - 备份重建三处复核（替换前代号守卫 / 备份后代号守卫 / 替换后代号守卫）、
 *   写前复核 stat 失败与并发拒绝、备份写失败；
 * - save 写前复核失败；syncRename 同路径恒无迁移。
 *
 * 注入方式：node:fs/promises 的 stat/readFile/writeFile/mkdir 与 json-ops.writeTextAtomically
 * 逐条受控（默认委托真实实现）；statFault 支持 ENOENT 形态（驱动「文件在读前消失」），
 * hooks 让用例在指定序号的 stat/readFile/mkdir/原子写回调内触发缓存逐出或外部写入，
 * 精确复现「树快照与 stat 之间出现外部文件」等真实竞态窗口。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import type * as FsPromises from 'node:fs/promises'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { StatusStore, evictStatusStoreCache } from '../../../src/main/fs/status-store.js'
import { rmWithRetry } from '../../helpers/cleanup'

const ctl = vi.hoisted(() => ({
  /** stat 故障：命中后缀的第 from..from+times-1 次 stat 抛指定 code（默认 EBUSY） */
  statFault: null as null | { suffix: string; from: number; times: number; code: string; message: string; gen: number },
  statFaultHits: new Map<string, { gen: number; n: number }>(),
  statFaultGen: 0,
  statCounts: new Map<string, number>(),
  readCounts: new Map<string, number>(),
  mkdirCounts: new Map<string, number>(),
  /** readOverride：指定路径的第 call 次 readFile 返回受控内容 */
  readOverride: null as null | { suffix: string; call: number; content: string },
  /** writeFile 故障：仅对 flag='wx' 的创建写入生效（不影响原子写临时文件） */
  failCreateWrite: null as null | { suffix: string; code: string; message: string },
  /** mkdir 故障：命中后缀的 mkdir 抛指定 code */
  failMkdir: null as null | { suffix: string; code: string; message: string },
  /** json-ops.writeTextAtomically 故障：命中后缀的原子写抛指定 code */
  failAtomicWrite: null as null | { suffix: string; code: string; message: string },
  /** 钩子：在指定 fs 操作的第 n 次回调内执行（驱动缓存逐出/外部写入等时序注入） */
  onStat: null as null | { n: number; action: () => void },
  onReadFile: null as null | { n: number; action: () => void },
  onMkdir: null as null | { n: number; action: () => void },
  onAtomicWrite: null as null | { n: number; action: () => void },
  atomicWriteCount: 0,
}))

function pathKey(value: unknown): string {
  return String(value).replace(/\\/g, '/')
}

function errno(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException
  err.code = code
  return err
}

/** 装填 stat 故障并归零该后缀的命中计数（from 为装填后该路径的第 N 次 stat） */
function armStatFault(suffix: string, from: number, times: number, code = 'EBUSY', message = '模拟故障: EBUSY'): void {
  ctl.statFaultHits.clear()
  ctl.statFaultGen += 1
  ctl.statFault = { suffix, from, times, code, message, gen: ctl.statFaultGen }
}

/** 在下一条（也即下一次满足条件的）fs 操作回调里执行一次动作 */
function atNext(operation: 'stat' | 'readFile' | 'mkdir' | 'atomicWrite', n: number, action: () => void): void {
  if (operation === 'stat') ctl.onStat = { n, action }
  else if (operation === 'readFile') ctl.onReadFile = { n, action }
  else if (operation === 'mkdir') ctl.onMkdir = { n, action }
  else ctl.onAtomicWrite = { n, action }
}

/** 一次性消费钩子：命中序号即清空并执行（避免递归自触发） */
function consumeHook(holder: 'onStat' | 'onReadFile' | 'onMkdir', n: number): void {
  const hook = ctl[holder]
  if (!hook || hook.n !== n) return
  ctl[holder] = null
  hook.action()
}

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  return {
    ...actual,
    stat: (async (...args: Parameters<typeof actual.stat>) => {
      const key = pathKey(args[0])
      const seen = (ctl.statCounts.get(key) ?? 0) + 1
      ctl.statCounts.set(key, seen)
      consumeHook('onStat', seen)
      const fault = ctl.statFault
      if (fault && key.endsWith(fault.suffix)) {
        const hits = ctl.statFaultHits.get(fault.suffix)
        const n = hits && hits.gen === fault.gen ? hits.n + 1 : 1
        ctl.statFaultHits.set(fault.suffix, { gen: fault.gen, n })
        if (n >= fault.from && n < fault.from + fault.times) throw errno(fault.code, fault.message)
      }
      return actual.stat(...args)
    }) as typeof actual.stat,
    readFile: (async (...args: Parameters<typeof actual.readFile>) => {
      const key = pathKey(args[0])
      const seen = (ctl.readCounts.get(key) ?? 0) + 1
      ctl.readCounts.set(key, seen)
      consumeHook('onReadFile', seen)
      const override = ctl.readOverride
      if (override && key.endsWith(override.suffix) && seen === override.call) {
        return override.content as Awaited<ReturnType<typeof actual.readFile>>
      }
      return actual.readFile(...args)
    }) as typeof actual.readFile,
    writeFile: (async (...args: Parameters<typeof actual.writeFile>) => {
      const key = pathKey(args[0])
      const flag = (args[2] as { flag?: string } | undefined)?.flag
      if (ctl.failCreateWrite && flag === 'wx' && key.endsWith(ctl.failCreateWrite.suffix)) {
        const fail = ctl.failCreateWrite
        ctl.failCreateWrite = null
        throw errno(fail.code, fail.message)
      }
      return actual.writeFile(...args)
    }) as typeof actual.writeFile,
    mkdir: (async (...args: Parameters<typeof actual.mkdir>) => {
      const key = pathKey(args[0])
      const seen = (ctl.mkdirCounts.get(key) ?? 0) + 1
      ctl.mkdirCounts.set(key, seen)
      const fail = ctl.failMkdir
      if (fail && key.endsWith(fail.suffix)) {
        ctl.failMkdir = null
        throw errno(fail.code, fail.message)
      }
      const result = await actual.mkdir(...args)
      // 钩子在目录创建之后触发（模拟「外部进程观察到新目录后抢先落盘」的竞态窗口）
      consumeHook('onMkdir', seen)
      return result
    }) as typeof actual.mkdir,
  }
})

vi.mock('../../../src/main/fs/json-ops.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/fs/json-ops.js')>()
  return {
    ...actual,
    writeTextAtomically: (async (...args: Parameters<typeof actual.writeTextAtomically>) => {
      ctl.atomicWriteCount += 1
      const key = pathKey(args[0])
      const hook = ctl.onAtomicWrite
      if (hook && hook.n === ctl.atomicWriteCount) {
        ctl.onAtomicWrite = null
        hook.action()
      }
      const fail = ctl.failAtomicWrite
      if (fail && key.endsWith(fail.suffix)) {
        ctl.failAtomicWrite = null
        throw errno(fail.code, fail.message)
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

function statusPath(): string {
  return join(tmpDir, '.inkmind', 'status.json')
}

function resetCtl(): void {
  ctl.statFault = null
  ctl.statFaultHits.clear()
  ctl.statCounts.clear()
  ctl.readCounts.clear()
  ctl.mkdirCounts.clear()
  ctl.readOverride = null
  ctl.failCreateWrite = null
  ctl.failMkdir = null
  ctl.failAtomicWrite = null
  ctl.onStat = null
  ctl.onReadFile = null
  ctl.onMkdir = null
  ctl.onAtomicWrite = null
  ctl.atomicWriteCount = 0
  mockWriteLog.mockReset()
}

function logMessages(level: string): string[] {
  return mockWriteLog.mock.calls
    .filter(call => call[0] === level && call[1] === 'main')
    .map(call => String(call[2]))
}

/** 播种损坏档（JSON 不可解析）——重建链路的入口 */
async function seedBrokenStatus(): Promise<string> {
  const broken = 'not-json'
  await mkdir(join(tmpDir, '.inkmind'), { recursive: true })
  await writeFile(statusPath(), broken, 'utf-8')
  return broken
}

/** 播种合法 v2 档（锁定一章） */
async function seedValidStatus(filePath = '正文/章1.txt'): Promise<string> {
  const content = JSON.stringify({
    schemaVersion: 3,
    files: { [filePath]: { status: 'locked', updatedAt: '2024-01-01T00:00:00.000Z' } },
  })
  await mkdir(join(tmpDir, '.inkmind'), { recursive: true })
  await writeFile(statusPath(), content, 'utf-8')
  return content
}

/** 外部写入的合法档（另一进程抢先落盘的内容） */
function externalStatus(): string {
  return JSON.stringify({
    schemaVersion: 3,
    files: { '外部/章9.txt': { status: 'locked', updatedAt: '2025-05-05T00:00:00.000Z' } },
  }, null, 2)
}

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'status-store-x2-'))
  resetCtl()
})

afterEach(async () => {
  resetCtl()
  await rmWithRetry(tmpDir)
})

describe('readStableSnapshot 文件消失防线', () => {
  it('读前 stat 发现文件已消失：按「状态文件不存在」失败关闭，不静默按空处理', async () => {
    await seedValidStatus()
    // load 首查 stat（#1）通过；读前 stat（#2）报 ENOENT → readStableSnapshot 的 before 为 null
    armStatFault('.inkmind/status.json', 2, 1, 'ENOENT', 'ENOENT: no such file or directory')

    await expect(StatusStore.load(tmpDir)).rejects.toThrow('状态文件不存在:')
    expect(logMessages('error').some(message => message.includes('status_read_failed'))).toBe(true)
    // 不触碰数据：无备份产物
    expect(existsSync(statusPath() + '.bak')).toBe(false)
  })
})

describe('缓存发布裁决', () => {
  it('读取期间代号推进：在途结果可用但不发布为缓存', async () => {
    await seedValidStatus()
    // 读后 stat（#3）内逐出：代号推进后 cacheAndReturn 的首次代号判定即失配
    atNext('stat', 3, () => evictStatusStoreCache(tmpDir))

    const first = await StatusStore.load(tmpDir)
    expect(first.isLocked('正文/章1.txt')).toBe(true)

    // 未发布缓存：再次 load 全量重读磁盘，返回全新实例
    const second = await StatusStore.load(tmpDir)
    expect(second).not.toBe(first)
    expect(second.isLocked('正文/章1.txt')).toBe(true)
  })

  it('缓存发布复核期间代号推进：同样不发布缓存且不报错', async () => {
    await seedValidStatus()
    // 缓存发布复核 stat（#4）内逐出
    atNext('stat', 4, () => evictStatusStoreCache(tmpDir))

    const first = await StatusStore.load(tmpDir)
    expect(first.isLocked('正文/章1.txt')).toBe(true)

    const second = await StatusStore.load(tmpDir)
    expect(second).not.toBe(first)
  })

  it('发布前文件元数据漂移：拒绝发布缓存并留痕 concurrent_change', async () => {
    await seedValidStatus()
    // 缓存发布复核 stat（#4）之前外部改写 status.json（等价内容、不同字节）→ 元数据失配
    const external = externalStatus()
    atNext('stat', 4, () => writeFileSync(statusPath(), external, 'utf-8'))

    const store = await StatusStore.load(tmpDir)
    expect(store.isLocked('正文/章1.txt')).toBe(true)
    expect(logMessages('warn').some(message => message.includes('status_cache_publish_rejected')
      && message.includes('reason=concurrent_change'))).toBe(true)
    // 未发布缓存：重读得到反映磁盘真值的新实例
    const reloaded = await StatusStore.load(tmpDir)
    expect(reloaded).not.toBe(store)
    expect(reloaded.isLocked('外部/章9.txt')).toBe(true)
  })
})

describe('首次创建（wx 独占创建）', () => {
  it('首查后代号推进：按「状态存储生命周期已结束」失败关闭，且不建目录', async () => {
    atNext('stat', 1, () => evictStatusStoreCache(tmpDir))

    await expect(StatusStore.load(tmpDir)).rejects.toThrow('状态存储生命周期已结束')
    expect(existsSync(join(tmpDir, '.inkmind'))).toBe(false)
    expect(existsSync(statusPath())).toBe(false)
  })

  it('建目录期间代号推进：失败关闭，只留空配置目录不留状态档', async () => {
    // createDefault 的 mkdir 回调内推进代号 → mkdir 之后的代号守卫失配
    atNext('mkdir', 1, () => evictStatusStoreCache(tmpDir))

    await expect(StatusStore.load(tmpDir)).rejects.toThrow('状态存储生命周期已结束')
    expect(existsSync(join(tmpDir, '.inkmind'))).toBe(true)
    expect(existsSync(statusPath())).toBe(false)
  })

  it('独占创建撞 EEXIST（建目录后外部文件抢先落盘）：重读外部内容，不覆盖', async () => {
    const external = externalStatus()
    // 首查 stat 已判「文件不存在」；createDefault 建目录后外部进程抢先落盘 status.json
    // → wx 创建 EEXIST → 重读既有内容（本次创建不得覆盖它）
    atNext('mkdir', 1, () => writeFileSync(statusPath(), external, 'utf-8'))

    const store = await StatusStore.load(tmpDir)

    expect(store.isLocked('外部/章9.txt')).toBe(true)
    expect(await readFile(statusPath(), 'utf-8')).toBe(external)
  })

  it('独占创建非 EEXIST 故障（EIO）：失败关闭并留痕 status_create_failed', async () => {
    ctl.failCreateWrite = { suffix: '.inkmind/status.json', code: 'EIO', message: '模拟故障: EIO' }

    await expect(StatusStore.load(tmpDir)).rejects.toThrow('模拟故障: EIO')
    expect(logMessages('error').some(message => message.includes('status_create_failed'))).toBe(true)
    expect(existsSync(statusPath())).toBe(false)
  })

  it('创建后复核 stat 失败：失败关闭并留痕 status_create_verify_failed', async () => {
    // 首查 stat（#1）ENOENT → wx 创建成功 → 创建后复核的首个 stat（#2）故障
    armStatFault('.inkmind/status.json', 2, 1)

    await expect(StatusStore.load(tmpDir)).rejects.toThrow('模拟故障: EBUSY')
    expect(logMessages('error').some(message => message.includes('status_create_verify_failed'))).toBe(true)
  })

  it('创建后复核内容与本次写入不符：按读取期间变化拒绝，不发布缓存', async () => {
    // 创建后复核的 readFile（第 1 次）返回与本次写入不同的内容 → 内容 hash 失配
    ctl.readOverride = {
      suffix: '.inkmind/status.json',
      call: 1,
      content: JSON.stringify({ schemaVersion: 3, files: { '篡改/章1.txt': { status: 'locked', updatedAt: '2024-01-01T00:00:00.000Z' } } }),
    }

    await expect(StatusStore.load(tmpDir)).rejects.toThrow('状态文件读取期间发生变化')
    // 磁盘上是本次创建的空结构（复核读到的篡改内容未落盘），缓存未发布
    expect(JSON.parse(await readFile(statusPath(), 'utf-8'))).toEqual({ schemaVersion: 3, files: {}, directories: {} })
    const reloaded = await StatusStore.load(tmpDir)
    expect(reloaded.getAllEntries()).toEqual({ files: {}, directories: {} })
  })
})

describe('备份重建三处复核', () => {
  it('替换前代号推进：失败关闭且不产出备份', async () => {
    const broken = await seedBrokenStatus()
    resetCtl()
    // load：#1 首查 / #2 读前 / #3 读后 → backupAndReplace 首次代号守卫失配
    atNext('stat', 3, () => evictStatusStoreCache(tmpDir))

    await expect(StatusStore.load(tmpDir)).rejects.toThrow('状态存储生命周期已结束')
    expect(existsSync(statusPath() + '.bak')).toBe(false)
    expect(await readFile(statusPath(), 'utf-8')).toBe(broken)
  })

  it('备份写完后代号推进：失败关闭，备份产物保留（取证可用）', async () => {
    const broken = await seedBrokenStatus()
    resetCtl()
    // 第 1 次原子写即 .bak 备份：写完即推进代号
    atNext('atomicWrite', 1, () => evictStatusStoreCache(tmpDir))

    await expect(StatusStore.load(tmpDir)).rejects.toThrow('状态存储生命周期已结束')
    expect(await readFile(statusPath() + '.bak', 'utf-8')).toBe(broken)
    // 损坏原档未被替换
    expect(await readFile(statusPath(), 'utf-8')).toBe(broken)
  })

  it('写前复核 stat 失败：失败关闭并留痕 status_rebuild_precheck_failed', async () => {
    const broken = await seedBrokenStatus()
    resetCtl()
    // #1 首查 / #2 读前 / #3 读后；备份写毕后写前复核的首个 stat 为 #4
    armStatFault('.inkmind/status.json', 4, 1)

    await expect(StatusStore.load(tmpDir)).rejects.toThrow('模拟故障: EBUSY')
    expect(logMessages('error').some(message => message.includes('status_rebuild_precheck_failed'))).toBe(true)
    // 备份已落盘、原档仍损坏（保留取证，未被静默清空）
    expect(await readFile(statusPath() + '.bak', 'utf-8')).toBe(broken)
    expect(await readFile(statusPath(), 'utf-8')).toBe(broken)
  })

  it('写前复核发现文件已被外部改写：拒绝覆盖并留痕 concurrent', async () => {
    const external = externalStatus()
    const broken = await seedBrokenStatus()
    resetCtl()
    // .bak 备份写完后（重建已启动）外部进程改写 status.json：写前复核读到外部内容 → revision 失配
    atNext('atomicWrite', 1, () => writeFileSync(statusPath(), external, 'utf-8'))

    await expect(StatusStore.load(tmpDir)).rejects.toThrow('状态文件已被外部修改，拒绝覆盖')
    expect(logMessages('warn').some(message => message.includes('status_rebuild_rejected_concurrent'))).toBe(true)
    // 外部内容不被覆盖；备份仍是启动重建时读到的损坏原文
    expect(await readFile(statusPath(), 'utf-8')).toBe(external)
    expect(await readFile(statusPath() + '.bak', 'utf-8')).toBe(broken)
  })

  it('写前复核后代号推进：失败关闭，替换尚未落盘', async () => {
    const broken = await seedBrokenStatus()
    resetCtl()
    // 写前复核 readFile（第 2 次）内推进代号：内容一致 → 失配点在替换前的代号守卫
    atNext('readFile', 2, () => evictStatusStoreCache(tmpDir))

    await expect(StatusStore.load(tmpDir)).rejects.toThrow('状态存储生命周期已结束')
    expect(await readFile(statusPath(), 'utf-8')).toBe(broken)
    expect(existsSync(statusPath() + '.bak')).toBe(true)
  })

  it('替换落盘后的复核 stat 失败：失败关闭并留痕 status_rebuild_postcheck_failed', async () => {
    await seedBrokenStatus()
    resetCtl()
    // #1 首查 / #2 读前 / #3 读后 / #4,#5 写前复核 / #6 替换后复核
    armStatFault('.inkmind/status.json', 6, 1)

    await expect(StatusStore.load(tmpDir)).rejects.toThrow('模拟故障: EBUSY')
    expect(logMessages('error').some(message => message.includes('status_rebuild_postcheck_failed'))).toBe(true)
    // 替换已落盘：损坏档已被重建为空结构（复核只决定结果是否可用，不回滚已完成的替换）
    expect(JSON.parse(await readFile(statusPath(), 'utf-8'))).toEqual({ schemaVersion: 3, files: {}, directories: {} })
    // 复核失败不发布缓存：重读得到全新实例
    const reloaded = await StatusStore.load(tmpDir)
    expect(reloaded.getAllEntries()).toEqual({ files: {}, directories: {} })
  })

  it('替换落盘后的复核内容不符：按读取期间变化拒绝，不发布缓存', async () => {
    await seedBrokenStatus()
    resetCtl()
    // 三次读取的次序：#1 loadInner 读损坏档 / #2 写前复核 / #3 替换后复核
    // 第 3 次返回与刚落盘内容不同的正文 → 内容 hash 失配
    ctl.readOverride = {
      suffix: '.inkmind/status.json',
      call: 3,
      content: JSON.stringify({ schemaVersion: 3, files: { '漂移/章1.txt': { status: 'locked', updatedAt: '2024-01-01T00:00:00.000Z' } } }),
    }

    await expect(StatusStore.load(tmpDir)).rejects.toThrow('状态文件读取期间发生变化')
    expect(logMessages('warn').some(message => message.includes('status_rebuild_postcheck_failed'))).toBe(true)
    // 替换已落盘为空结构（复核读到的漂移内容未落盘）
    expect(JSON.parse(await readFile(statusPath(), 'utf-8'))).toEqual({ schemaVersion: 3, files: {}, directories: {} })
    const reloaded = await StatusStore.load(tmpDir)
    expect(reloaded.getAllEntries()).toEqual({ files: {}, directories: {} })
  })

  it('备份原子写失败：失败关闭并留痕 status_backup_failed（损坏原档保留）', async () => {
    const broken = await seedBrokenStatus()
    resetCtl()
    ctl.failAtomicWrite = { suffix: '.bak', code: 'EIO', message: '模拟故障: 备份 EIO' }

    await expect(StatusStore.load(tmpDir)).rejects.toThrow('模拟故障: 备份 EIO')
    expect(logMessages('error').some(message => message.includes('status_backup_failed'))).toBe(true)
    expect(await readFile(statusPath(), 'utf-8')).toBe(broken)
  })
})

describe('save 写前复核', () => {
  it('写前复核 stat 失败：失败关闭并逐出缓存，未落盘变更不被后续 load 读到', async () => {
    const store = await StatusStore.load(tmpDir)
    store.setStatus('正文/章1.txt', 'file', 'locked')
    await store.save(tmpDir)
    resetCtl()
    // 第二次 save 的写前复核首个 stat 故障
    armStatFault('.inkmind/status.json', 1, 1)

    store.setStatus('正文/章2.txt', 'file', 'locked')
    await expect(store.save(tmpDir)).rejects.toThrow('模拟故障: EBUSY')
    expect(logMessages('error').some(message => message.includes('status_save_precheck_failed'))).toBe(true)

    const reloaded = await StatusStore.load(tmpDir)
    expect(reloaded).not.toBe(store)
    // 首次落盘的章1 保留，未落盘的章2 不可见
    expect(reloaded.isLocked('正文/章1.txt')).toBe(true)
    expect(reloaded.isLocked('正文/章2.txt')).toBe(false)
  })
})

describe('syncRename 同路径', () => {
  it('新旧路径相同：恒无迁移且不改动内存条目', async () => {
    const store = await StatusStore.load(tmpDir)
    store.setStatus('正文/章1.txt', 'file', 'locked')

    const result = store.syncRename('正文/章1.txt', '正文/章1.txt')

    expect(result).toEqual({ oldPath: '正文/章1.txt', newPath: '正文/章1.txt', migrated: false })
    expect(store.isLocked('正文/章1.txt')).toBe(true)
  })
})

describe('缓存命中（stat 次数契约）', () => {
  it('首次 load 四次 stat（首查/读前/读后/发布复核），缓存命中时仅再首查一次', async () => {
    await seedValidStatus()

    const first = await StatusStore.load(tmpDir)
    const afterFirst = ctl.statCounts.get(pathKey(statusPath()))
    expect(afterFirst).toBe(4)

    const second = await StatusStore.load(tmpDir)
    expect(second).toBe(first)
    // 缓存命中：只补一次首查 stat，不重读正文（读前/读后/发布复核均省掉）
    expect(ctl.statCounts.get(pathKey(statusPath()))).toBe(5)
  })
})

describe('跨 cwd 代际隔离', () => {
  it('另一 cwd 逐出不影响本 cwd 首次创建（不再误抛生命周期已结束）', async () => {
    const otherDir = await mkdtemp(join(tmpdir(), 'status-store-x2-other-'))
    try {
      // 本 cwd 首查 stat（#1）内逐出另一 cwd：逐出只推进对方代际，本 cwd 创建照常完成
      atNext('stat', 1, () => evictStatusStoreCache(otherDir))

      const store = await StatusStore.load(tmpDir)

      expect(store.getAllEntries()).toEqual({ files: {}, directories: {} })
      expect(existsSync(statusPath())).toBe(true)
    } finally {
      await rmWithRetry(otherDir)
    }
  })

  it('另一 cwd 逐出不影响本 cwd 损坏重建（不再误抛生命周期已结束）', async () => {
    const broken = await seedBrokenStatus()
    const otherDir = await mkdtemp(join(tmpdir(), 'status-store-x2-other-'))
    try {
      // 读后 stat（#3）内逐出另一 cwd：本 cwd 重建照常完成并发布缓存
      atNext('stat', 3, () => evictStatusStoreCache(otherDir))

      const store = await StatusStore.load(tmpDir)

      expect(store.getAllEntries()).toEqual({ files: {}, directories: {} })
      expect(existsSync(statusPath() + '.bak')).toBe(true)
      expect(await readFile(statusPath() + '.bak', 'utf-8')).toBe(broken)
    } finally {
      await rmWithRetry(otherDir)
    }
  })
})
