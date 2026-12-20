/**
 * rename-ops 直测（src/main/fs/rename-ops.ts）：快照扫描与应用的安全边界
 *
 * 覆盖点（ipc/rename.spec.ts 走 IPC 正常闭环之外的分支）：
 * - 扫描入口守卫：旧名非法 / 载荷非对象 / 非 Error 抛出值 / 配置非法；
 * - 读取防线：超限、非 UTF-8、NUL、无命中跳过；读失败记为 skipped 且标记不完整；
 * - 快照表：过期清理与达上限淘汰最旧（旧 scanId 一律不可再应用）；
 * - 应用防线：文件消失（errno 归一）、全部命中被排除、新旧同名、窗口授权失效、
 *   写入期授权翻转、写入期文件被锁定、历史库不可用（可预防的部分成功）；
 * - 竞态注入（node:fs/promises 部分 mock，默认委托真实实现）：
 *   目录被换成链接、realpath 指向包外、非普通文件、打开前后 inode 变化、读取中增长。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import type * as Fsp from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FileChangeSummary } from '../../../src/shared/types/index.js'
import { rmWithRetry } from '../../helpers/cleanup'
import { C, setAppConstants } from '../../../src/shared/app-config'

const ctl = vi.hoisted(() => ({
  realpath: { path: null as string | null, at: 0, calls: 0, rewriteTo: null as string | null, skipCaller: '' as string | undefined },
  lstat: { path: null as string | null, at: 0, calls: 0, mode: 'ino' as 'ino' | 'file' | 'link' },
  openSizeDelta: { path: null as string | null, delta: 0 },
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof Fsp>()

  /** 伪造 stat 形态（只保留 readText / requireRegularFile 消费的字段） */
  const statShape = (base: Stats, overrides: { ino?: number; size?: number; file?: boolean; link?: boolean }) => ({
    dev: base.dev,
    ino: overrides.ino ?? base.ino,
    size: overrides.size ?? base.size,
    isFile: () => overrides.file ?? base.isFile(),
    isDirectory: () => (overrides.file === undefined ? base.isDirectory() : !overrides.file),
    isSymbolicLink: () => overrides.link ?? false,
  })

  return {
    ...actual,
    realpath: (async (target: Parameters<typeof actual.realpath>[0]) => {
      const rule = ctl.realpath
      if (rule.path !== null && String(target) === rule.path) {
        // skipCaller：调用栈命中该文件时不计数不注入。版本库 assertSafeGitTree 内部会重试，
        // 纯序号注入会随重试次数漂移；按发起方判定才能稳定钉住 rename 层自身的复核点。
        const stack = new Error().stack ?? ''
        if (rule.skipCaller && stack.includes(rule.skipCaller)) return actual.realpath(target)
        rule.calls++
        if (rule.calls === rule.at) {
          if (rule.rewriteTo) return rule.rewriteTo
          throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' })
        }
      }
      return actual.realpath(target)
    }) as typeof actual.realpath,
    lstat: (async (target: Parameters<typeof actual.lstat>[0]) => {
      const base = await actual.lstat(target)
      const rule = ctl.lstat
      if (rule.path !== null && String(target) === rule.path) {
        rule.calls++
        if (rule.calls === rule.at) {
          // 翻转值必须浮点可表示：win32 的 64 位文件索引常超 MAX_SAFE_INTEGER，
          // [2^53,2^54) 区间可表示值间距为 2，base.ino + 1 会被舍入回原值（翻转静默失效）；
          // 减半是指数平移、恒精确且恒不同（ino=0 取 1）
          const flippedIno = base.ino === 0 ? 1 : base.ino / 2
          if (rule.mode === 'file') return statShape(base, { file: true }) as unknown as Stats
          if (rule.mode === 'link') return statShape(base, { link: true }) as unknown as Stats
          return statShape(base, { ino: flippedIno }) as unknown as Stats
        }
      }
      return base
    }) as typeof actual.lstat,
    open: (async (target: Parameters<typeof actual.open>[0], flags?: Parameters<typeof actual.open>[1]) => {
      const handle = await actual.open(target, flags)
      const rule = ctl.openSizeDelta
      if (rule.path === null || String(target) !== rule.path || rule.delta === 0) return handle
      // 读取中增长：stat 报告比实际少 delta 字节（有界缓冲读满后判定 drifted）
      const base = await handle.stat()
      return {
        stat: async () => statShape(base, { size: base.size - rule.delta }) as unknown as Stats,
        read: handle.read.bind(handle),
        close: handle.close.bind(handle),
      } as unknown as FileHandle
    }) as typeof actual.open,
  }
})

import { RenameOperations } from '../../../src/main/fs/rename-ops.js'
import { getVersionRepository } from '../../../src/main/agent/version-repository.js'
import { StatusStore } from '../../../src/main/fs/status-store.js'

const NAME = '阿青'
const FILE = '正文/a.txt'
const originalConstants = C()

let root: string
let cwd: string
let outside: string
/** 真实路径形态（apply 以 realpath(scope.cwd) 为基准拼条目绝对路径，注入规则须同形态匹配） */
let cwdReal: string
let fileReal: string

beforeEach(async () => {
  // 工作目录一律取真实形态：win32 的 8.3 短名会让 realpathSync（守卫侧）与 resolve（词法侧）
  // 形态不一致，把路径守卫的短名差异误当业务分支；清理仍用 mkdtemp 原路径（rmWithRetry 安全区校验口径）
  root = await mkdtemp(join(tmpdir(), 'inkmind-rename-ops-'))
  const rootReal = await realpath(root)
  cwd = join(rootReal, 'novel')
  outside = join(rootReal, 'outside')
  await mkdir(join(cwd, '正文'), { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(join(cwd, FILE), `${NAME}遇见${NAME}`, 'utf-8')
  cwdReal = await realpath(cwd)
  fileReal = await realpath(join(cwd, FILE))
  resetCtl()
})

afterEach(async () => {
  setAppConstants(originalConstants)
  resetCtl()
  await rmWithRetry(root)
})

function resetCtl(): void {
  ctl.realpath = { path: null, at: 0, calls: 0, rewriteTo: null, skipCaller: '' }
  ctl.lstat = { path: null, at: 0, calls: 0, mode: 'ino' }
  ctl.openSizeDelta = { path: null, delta: 0 }
}
/** 每个用例独立实例：快照表隔离，避免跨用例互相消费 scanId */
function newOps(): RenameOperations {
  return new RenameOperations()
}

function scope() {
  return { cwd, novelId: 'novel-x', senderId: 1 }
}

const allow = (): boolean => true
const noNotify = (): void => undefined

async function scanOrThrow(instance: RenameOperations, data: unknown = { oldName: NAME }) {
  const result = await instance.scan(scope(), data)
  if (!result.success) throw new Error(result.reason)
  return result
}

describe('扫描入口守卫', () => {
  it('旧名非法 / 载荷非对象 / 非 Error 抛出值一律归一为中文拒绝原因', async () => {
    const instance = newOps()
    await expect(instance.scan(scope(), { oldName: '   ' })).resolves.toEqual({ success: false, reason: C().rename.messages.invalidInput })
    await expect(instance.scan(scope(), { oldName: 42 })).resolves.toEqual({ success: false, reason: C().rename.messages.invalidInput })
    await expect(instance.scan(scope(), null)).resolves.toEqual({ success: false, reason: C().rename.messages.invalidInput })
    await expect(instance.scan(scope(), ['阿青'])).resolves.toEqual({ success: false, reason: C().rename.messages.invalidInput })
    // 取值器抛非 Error 值：detail 退回场景兜底文案（不把任意抛出值当展示文案）
    const throwing = { get oldName(): string { throw '磁盘炸了' } }
    await expect(instance.scan(scope(), throwing)).resolves.toEqual({ success: false, reason: C().rename.messages.invalidInput })
  })

  it('扫描配置非法（上限非正整数）：拒绝扫描', async () => {
    setAppConstants({ ...originalConstants, rename: { ...originalConstants.rename, maxHits: 0 } })
    await expect(newOps().scan(scope(), { oldName: NAME })).resolves.toEqual({ success: false, reason: C().rename.messages.configInvalid })
  })
})

describe('扫描读取防线', () => {
  it('锁定文件不参与扫描：命中数为 0，skipped 给出锁定原因', async () => {
    await mkdir(join(cwd, '.inkmind'), { recursive: true })
    await writeFile(join(cwd, '.inkmind', 'status.json'), JSON.stringify({
      schemaVersion: 3,
      files: { [FILE]: { status: 'locked', updatedAt: new Date().toISOString() } },
      directories: {},
    }), 'utf-8')
    const preview = await scanOrThrow(newOps())
    expect(preview.hits).toHaveLength(0)
    expect(preview.skipped).toContainEqual({ filePath: FILE, reason: C().rename.messages.lockedScan })
  })

  it('锁定台账读取失败按未锁定继续扫描（apply 仍会二次执法）', async () => {
    const spy = vi.spyOn(StatusStore, 'loadForRead').mockRejectedValueOnce(new Error('权限不足'))
    try {
      const preview = await scanOrThrow(newOps())
      expect(preview.hits).toHaveLength(2)
    } finally {
      spy.mockRestore()
    }
  })

  it('无命中文件静默跳过；总字节超限即截断且不再继续扫描', async () => {
    await writeFile(join(cwd, '正文', 'no-hit.txt'), '其他内容', 'utf-8')
    const preview = await scanOrThrow(newOps())
    expect(preview.truncated).toBe(false)
    // 正文含两处旧名：同文件两条命中
    expect(new Set(preview.hits.map(hit => hit.filePath))).toEqual(new Set([FILE]))
    expect(preview.hits).toHaveLength(2)

    setAppConstants({ ...originalConstants, rename: { ...originalConstants.rename, maxTotalBytes: 1 } })
    await expect(newOps().scan(scope(), { oldName: NAME }))
      .resolves.toMatchObject({ success: true, truncated: true, hits: [] })
  })

  it('超出扫描大小上限的文件跳过并标记不完整', async () => {
    setAppConstants({ ...originalConstants, search: { ...originalConstants.search, maxFileSize: 4 } })
    const result = await newOps().scan(scope(), { oldName: NAME })
    expect(result).toMatchObject({ success: true, truncated: true, hits: [] })
    if (!result.success) throw new Error(result.reason)
    expect(result.skipped).toEqual([{ filePath: FILE, reason: C().rename.messages.oversize }])
  })

  it('非 UTF-8 文本与含 NUL 文本跳过（二进制伪装不参与替换），其余文件照常命中', async () => {
    await writeFile(join(cwd, '正文', 'binary.txt'), Buffer.from([0xff, 0xfe, 0x41]))
    // 文件名不得使用 Windows 保留设备名（NUL.txt 会被词法守卫视为非法条目），用合法文件名承载 NUL 字节
    await writeFile(join(cwd, '正文', 'nul-content.txt'), `${NAME}\0尾部`, 'utf-8')
    const result = await newOps().scan(scope(), { oldName: NAME })
    expect(result).toMatchObject({ success: true, truncated: true })
    if (!result.success) throw new Error(result.reason)
    expect(result.skipped.map(item => item.filePath).sort()).toEqual(['正文/binary.txt', '正文/nul-content.txt'])
    expect(result.skipped.every(item => item.reason === C().rename.messages.nonText)).toBe(true)
    expect(new Set(result.hits.map(hit => hit.filePath))).toEqual(new Set([FILE]))
  })
})

describe('快照表生命周期', () => {
  it('过期快照在下次扫描时清理：旧 scanId 不可再应用，新快照不受影响', async () => {
    setAppConstants({ ...originalConstants, rename: { ...originalConstants.rename, snapshotTtlMs: 1 } })
    const instance = newOps()
    const expired = await scanOrThrow(instance)
    const { promise, resolve } = Promise.withResolvers<void>()
    setTimeout(resolve, 10)
    await promise
    setAppConstants(originalConstants)
    const fresh = await scanOrThrow(instance)

    await expect(instance.apply(scope(), { scanId: expired.scanId, newName: '阿红', confirmed: true }, allow, noNotify))
      .resolves.toEqual({ success: false, reason: C().rename.messages.invalidSnapshot })
    await expect(instance.apply(scope(), { scanId: fresh.scanId, newName: '阿红', confirmed: true }, allow, noNotify))
      .resolves.toMatchObject({ success: true })
  })

  it('快照数达上限淘汰最旧：仅最新 scanId 可应用', async () => {
    setAppConstants({ ...originalConstants, rename: { ...originalConstants.rename, maxSnapshots: 1 } })
    const instance = newOps()
    const first = await scanOrThrow(instance)
    const second = await scanOrThrow(instance)

    await expect(instance.apply(scope(), { scanId: first.scanId, newName: '阿红', confirmed: true }, allow, noNotify))
      .resolves.toEqual({ success: false, reason: C().rename.messages.invalidSnapshot })
    await expect(instance.apply(scope(), { scanId: second.scanId, newName: '阿红', confirmed: true }, allow, noNotify))
      .resolves.toMatchObject({ success: true })
  })
})

describe('应用基础闭环', () => {
  it('确认后逐文件改写并写入版本历史、推送变更摘要', async () => {
    const instance = newOps()
    const preview = await scanOrThrow(instance)
    const changes: FileChangeSummary[] = []

    const result = await instance.apply(scope(), { scanId: preview.scanId, newName: '阿红', confirmed: true }, allow, change => changes.push(change))

    expect(result).toMatchObject({ success: true, count: 1, replacements: preview.hits.length })
    expect(await readFile(join(cwd, FILE), 'utf-8')).toBe('阿红遇见阿红')
    expect(changes).toHaveLength(1)
    const repository = getVersionRepository(cwdReal, 'novel-x')
    expect((await repository.listVersions()).items).toHaveLength(1)
  })
})

describe('应用逐文件跳过原因', () => {
  it('扫描后文件被删除：errno 归一为 entryOpErrors 文案而非原生英文', async () => {
    const instance = newOps()
    const preview = await scanOrThrow(instance)
    await rm(join(cwd, FILE))

    const result = await instance.apply(scope(), { scanId: preview.scanId, newName: '阿红', confirmed: true }, allow, noNotify)

    expect(result).toMatchObject({ success: true, count: 0, results: [{ filePath: FILE, status: 'skipped', reason: C().uiMessages.entryOpErrors.ENOENT }] })
  })

  it('全部命中被排除 / 新旧同名：分别以 excluded 与 unchanged 跳过且不写盘', async () => {
    const instance = newOps()
    const preview = await scanOrThrow(instance)
    const allHitIds = preview.hits.map(hit => hit.id)

    const excluded = await instance.apply(scope(), { scanId: preview.scanId, newName: '阿红', confirmed: true, excludedHitIds: allHitIds }, allow, noNotify)
    expect(excluded).toMatchObject({ success: true, count: 0, results: [{ status: 'skipped', reason: C().rename.messages.excluded }] })

    const sameName = await scanOrThrow(instance)
    const unchanged = await instance.apply(scope(), { scanId: sameName.scanId, newName: NAME, confirmed: true }, allow, noNotify)
    expect(unchanged).toMatchObject({ success: true, count: 0, results: [{ status: 'skipped', reason: C().rename.messages.unchanged }] })
    expect(await readFile(join(cwd, FILE), 'utf-8')).toBe(`${NAME}遇见${NAME}`)
  })

  it('目录被换成根内链接（扫描后替换为链接）：条目路径守卫拦截，链接目标不被改写', async () => {
    const instance = newOps()
    const preview = await scanOrThrow(instance)
    await mkdir(join(cwd, '副本'), { recursive: true })
    await writeFile(join(cwd, '副本', 'a.txt'), `${NAME}副本文件`, 'utf-8')
    await rename(join(cwd, '正文'), join(cwd, '正文原件'))
    await symlink(join(cwd, '副本'), join(cwd, '正文'), 'junction')

    const result = await instance.apply(scope(), { scanId: preview.scanId, newName: '阿红', confirmed: true }, allow, noNotify)

    // 链接段一律经 canonical 条目路径守卫归一为「路径越界」（与根外链接同口径）：
    // 守卫是单一真源，根内/根外链接的区分由守卫内部的真实路径包含性承担，对外只呈现「拒绝」
    expect(result).toMatchObject({ success: true, count: 0, results: [{ filePath: FILE, status: 'skipped', reason: '路径越界' }] })
    expect(await readFile(join(cwd, '副本', 'a.txt'), 'utf-8')).toBe(`${NAME}副本文件`)
    expect(await readFile(join(cwd, '正文原件', 'a.txt'), 'utf-8')).toBe(`${NAME}遇见${NAME}`)
  })

  it('目录被换成根外链接：条目路径守卫先行拦截（路径越界），外部文件不被改写', async () => {
    const instance = newOps()
    const preview = await scanOrThrow(instance)
    await writeFile(join(outside, 'a.txt'), `${NAME}外部文件`, 'utf-8')
    await rename(join(cwd, '正文'), join(cwd, '正文原件'))
    await symlink(outside, join(cwd, '正文'), 'junction')

    const result = await instance.apply(scope(), { scanId: preview.scanId, newName: '阿红', confirmed: true }, allow, noNotify)

    expect(result).toMatchObject({ success: true, count: 0, results: [{ filePath: FILE, status: 'skipped', reason: '路径越界' }] })
    expect(await readFile(join(outside, 'a.txt'), 'utf-8')).toBe(`${NAME}外部文件`)
  })

  it('realpath 指向包外（链接替换竞态）：按不安全路径跳过', async () => {
    const instance = newOps()
    const preview = await scanOrThrow(instance)
    ctl.realpath = { path: fileReal, at: 1, calls: 0, rewriteTo: join(outside, 'a.txt'), skipCaller: '' }

    const result = await instance.apply(scope(), { scanId: preview.scanId, newName: '阿红', confirmed: true }, allow, noNotify)

    expect(result).toMatchObject({ success: true, count: 0, results: [{ status: 'skipped', reason: C().rename.messages.unsafePath }] })
    expect(await readFile(join(cwd, FILE), 'utf-8')).toBe(`${NAME}遇见${NAME}`)
  })

  it('路径在扫描后被换成目录（非普通文件）：打开后的 stat 拦截', async () => {
    const instance = newOps()
    const preview = await scanOrThrow(instance)
    await rm(join(cwd, FILE))
    await mkdir(join(cwd, FILE), { recursive: true })
    // 逐段检查按目录形态会直接判 unsafePath：此处伪造「仍为普通文件」以驱动打开后的 isFile 复核
    ctl.lstat = { path: fileReal, at: 1, calls: 0, mode: 'file' }

    const result = await instance.apply(scope(), { scanId: preview.scanId, newName: '阿红', confirmed: true }, allow, noNotify)

    expect(result).toMatchObject({ success: true, count: 0, results: [{ status: 'skipped', reason: C().rename.messages.unsafePath }] })
  })

  it('打开前后 inode 变化：按不安全路径跳过（打开前复核与收尾复核两处）', async () => {
    for (const at of [3, 5]) {
      const instance = newOps()
      const preview = await scanOrThrow(instance)
      ctl.lstat = { path: fileReal, at, calls: 0, mode: 'ino' }

      const result = await instance.apply(scope(), { scanId: preview.scanId, newName: '阿红', confirmed: true }, allow, noNotify)

      expect(result).toMatchObject({ success: true, count: 0, results: [{ status: 'skipped', reason: C().rename.messages.unsafePath }] })
      expect(await readFile(join(cwd, FILE), 'utf-8')).toBe(`${NAME}遇见${NAME}`)
      resetCtl()
    }
  })

  it('读取中文件增长：拒绝截断文本后继续改名（drifted）', async () => {
    const instance = newOps()
    const preview = await scanOrThrow(instance)
    ctl.openSizeDelta = { path: fileReal, delta: 1 }

    const result = await instance.apply(scope(), { scanId: preview.scanId, newName: '阿红', confirmed: true }, allow, noNotify)

    expect(result).toMatchObject({ success: true, count: 0, results: [{ status: 'skipped', reason: C().rename.messages.drifted }] })
    expect(await readFile(join(cwd, FILE), 'utf-8')).toBe(`${NAME}遇见${NAME}`)
  })
})

describe('应用窗口授权与历史库防线', () => {
  it('窗口授权在写入前失效（realpath 复核失败）：按未授权跳过', async () => {
    const instance = newOps()
    const preview = await scanOrThrow(instance)
    // 应用入口的 realpath(cwd) 照常放行，逐文件复核时失败 → 授权复核不通过。
    // skipCaller 排除版本库 assertSafeGitTree：它内部重试，纯序号注入会随重试次数漂移。
    ctl.realpath = { path: cwd, at: 2, calls: 0, rewriteTo: null, skipCaller: 'version-repository.ts' }

    const result = await instance.apply(scope(), { scanId: preview.scanId, newName: '阿红', confirmed: true }, allow, noNotify)

    expect(result).toMatchObject({ success: true, count: 0, results: [{ status: 'skipped', reason: C().rename.messages.unauthorized }] })
    expect(await readFile(join(cwd, FILE), 'utf-8')).toBe(`${NAME}遇见${NAME}`)
  })

  it('工作空间根真实路径在应用入口不可解析：整批拒绝且零写入（canonical 前置 fail-closed）', async () => {
    const instance = newOps()
    const preview = await scanOrThrow(instance)
    // 入口取 canonical 根失败 → 无法确立基准，整批拒绝（早于逐文件跳过，更强）
    ctl.realpath = { path: cwd, at: 1, calls: 0, rewriteTo: null, skipCaller: '' }

    const result = await instance.apply(scope(), { scanId: preview.scanId, newName: '阿红', confirmed: true }, allow, noNotify)

    expect(result.success).toBe(false)
    // 整批拒绝面只回 reason，不带逐文件结果（成功面才有 results/count）
    expect('results' in result).toBe(false)
    expect(await readFile(join(cwd, FILE), 'utf-8')).toBe(`${NAME}遇见${NAME}`)
  })

  it('写入前授权翻转（isAuthorized 变 false）：放弃写入并按未授权跳过', async () => {
    const instance = newOps()
    const preview = await scanOrThrow(instance)
    let calls = 0
    const flaky = (): boolean => ++calls <= 2

    const result = await instance.apply(scope(), { scanId: preview.scanId, newName: '阿红', confirmed: true }, flaky, noNotify)

    expect(result).toMatchObject({ success: true, count: 0, results: [{ status: 'skipped', reason: C().rename.messages.unauthorized }] })
    expect(await readFile(join(cwd, FILE), 'utf-8')).toBe(`${NAME}遇见${NAME}`)
  })

  it('写入期文件被锁定：写入失败后复核锁定状态，报告 locked 而非写入失败', async () => {
    const instance = newOps()
    const preview = await scanOrThrow(instance)
    const repository = getVersionRepository(cwdReal, 'novel-x')
    vi.spyOn(repository, 'write').mockImplementationOnce(async () => {
      const store = await StatusStore.load(cwd)
      store.setStatus(FILE, 'file', 'locked')
      await store.save(cwd)
      throw new Error('模拟写入失败')
    })

    const result = await instance.apply(scope(), { scanId: preview.scanId, newName: '阿红', confirmed: true }, allow, noNotify)

    expect(result).toMatchObject({ success: true, count: 0, results: [{ status: 'skipped', reason: C().rename.messages.locked }] })
    expect(await readFile(join(cwd, FILE), 'utf-8')).toBe(`${NAME}遇见${NAME}`)
  })

  it('历史库不可用：应用前拒绝，避免可预防的部分成功', async () => {
    const instance = newOps()
    const preview = await scanOrThrow(instance)
    const repository = getVersionRepository(cwdReal, 'novel-x')
    vi.spyOn(repository, 'initialize').mockRejectedValueOnce(new Error('模拟历史库不可用'))

    const result = await instance.apply(scope(), { scanId: preview.scanId, newName: '阿红', confirmed: true }, allow, noNotify)

    expect(result.success).toBe(false)
    if (result.success) throw new Error('应拒绝应用')
    expect(result.reason.startsWith(C().rename.messages.historyUnavailable)).toBe(true)
    expect(await readFile(join(cwd, FILE), 'utf-8')).toBe(`${NAME}遇见${NAME}`)
  })
})

// ── 扫描命中上限与跨行定位 ──

describe('扫描命中统计', () => {
  it('命中数达上限即标记不完整并停止扫描（多读一个命中作哨兵）', async () => {
    // 夹具正文含两处旧名，上限为 1：第一条入列后仍能判定「后续还有命中」→ 截断
    setAppConstants({ ...originalConstants, rename: { ...originalConstants.rename, maxHits: 1 } })
    const result = await newOps().scan(scope(), { oldName: NAME })
    expect(result).toMatchObject({ success: true, truncated: true })
    if (!result.success) throw new Error(result.reason)
    expect(result.hits).toHaveLength(1)
  })

  it('跨行命中按真实换行推进行号与列号', async () => {
    await writeFile(join(cwd, FILE), `序章${NAME}\n正文${NAME}结束`, 'utf-8')
    const result = await newOps().scan(scope(), { oldName: NAME })
    if (!result.success) throw new Error(result.reason)
    const hits = result.hits.filter(hit => hit.filePath === FILE)
    expect(hits.map(hit => ({ line: hit.line, column: hit.column }))).toEqual([
      { line: 1, column: 3 },
      { line: 2, column: 3 },
    ])
  })
})

// ── 应用入口的快照归属与确认门（整批拒绝面，不产生写入）──

describe('应用入口快照归属与确认门', () => {
  it('快照跨窗口重放（senderId 不一致）/ 入口授权已失效：整批按未授权拒绝', async () => {
    const instance = newOps()
    const preview = await scanOrThrow(instance)
    const data = { scanId: preview.scanId, newName: '阿红', confirmed: true }

    // 快照按窗口隔离：另一窗口的 senderId 不得消费本窗口的 scanId
    await expect(instance.apply({ ...scope(), senderId: 2 }, data, allow, noNotify))
      .resolves.toEqual({ success: false, reason: C().rename.messages.unauthorized })
    await expect(instance.apply(scope(), data, () => false, noNotify))
      .resolves.toEqual({ success: false, reason: C().rename.messages.unauthorized })
    expect(await readFile(join(cwd, FILE), 'utf-8')).toBe(`${NAME}遇见${NAME}`)
  })

  it('快照标记不完整（扫描被截断）：整批按不完整拒绝，要求重新扫描', async () => {
    const instance = newOps()
    setAppConstants({ ...originalConstants, rename: { ...originalConstants.rename, maxTotalBytes: 1 } })
    const preview = await scanOrThrow(instance)
    expect(preview.truncated).toBe(true)
    setAppConstants(originalConstants)

    await expect(instance.apply(scope(), { scanId: preview.scanId, newName: '阿红', confirmed: true }, allow, noNotify))
      .resolves.toEqual({ success: false, reason: C().rename.messages.truncated })
    expect(await readFile(join(cwd, FILE), 'utf-8')).toBe(`${NAME}遇见${NAME}`)
  })

  it('未显式确认 / 排除项非法（非数组、含未知命中 id）：整批拒绝且不写盘', async () => {
    const instance = newOps()
    const preview = await scanOrThrow(instance)

    await expect(instance.apply(scope(), { scanId: preview.scanId, newName: '阿红' }, allow, noNotify))
      .resolves.toEqual({ success: false, reason: C().rename.messages.unconfirmed })
    await expect(instance.apply(scope(), { scanId: preview.scanId, newName: '阿红', confirmed: true, excludedHitIds: '首个命中' }, allow, noNotify))
      .resolves.toEqual({ success: false, reason: C().rename.messages.invalidSelection })
    await expect(instance.apply(scope(), { scanId: preview.scanId, newName: '阿红', confirmed: true, excludedHitIds: ['不存在的命中'] }, allow, noNotify))
      .resolves.toEqual({ success: false, reason: C().rename.messages.invalidSelection })
    expect(await readFile(join(cwd, FILE), 'utf-8')).toBe(`${NAME}遇见${NAME}`)
  })
})

// ── 逐文件写前复核：车道守卫、锁定、漂移 ──

describe('应用逐文件写前复核', () => {
  it('扫描后文件被锁定：写前复核即按 locked 跳过（不再进入读取与写入）', async () => {
    const instance = newOps()
    const preview = await scanOrThrow(instance)
    const store = await StatusStore.load(cwd)
    store.setStatus(FILE, 'file', 'locked')
    await store.save(cwd)

    const result = await instance.apply(scope(), { scanId: preview.scanId, newName: '阿红', confirmed: true }, allow, noNotify)

    expect(result).toMatchObject({ success: true, count: 0, results: [{ filePath: FILE, status: 'skipped', reason: C().rename.messages.locked }] })
    expect(await readFile(join(cwd, FILE), 'utf-8')).toBe(`${NAME}遇见${NAME}`)
  })

  it('台账损坏：写前复核 fail-closed 跳过文件且不重建台账', async () => {
    const instance = newOps()
    const preview = await scanOrThrow(instance)
    await mkdir(join(cwd, '.inkmind'), { recursive: true })
    const statusPath = join(cwd, '.inkmind', 'status.json')
    await writeFile(statusPath, '{broken', 'utf-8')

    const result = await instance.apply(scope(), { scanId: preview.scanId, newName: '阿红', confirmed: true }, allow, noNotify)

    expect(result).toMatchObject({
      success: true,
      count: 0,
      results: [{ filePath: FILE, status: 'skipped', reason: '状态文件损坏，无法确认文件锁定状态，已拒绝写入' }],
    })
    expect(await readFile(join(cwd, FILE), 'utf-8')).toBe(`${NAME}遇见${NAME}`)
    expect(await readFile(statusPath, 'utf-8')).toBe('{broken')
  })

  it('扫描后正文被改动：写前复核哈希漂移，按 drifted 跳过', async () => {
    const instance = newOps()
    const preview = await scanOrThrow(instance)
    await writeFile(join(cwd, FILE), `${NAME}遇见${NAME}（已改）`, 'utf-8')

    const result = await instance.apply(scope(), { scanId: preview.scanId, newName: '阿红', confirmed: true }, allow, noNotify)

    expect(result).toMatchObject({ success: true, count: 0, results: [{ filePath: FILE, status: 'skipped', reason: C().rename.messages.drifted }] })
    expect(await readFile(join(cwd, FILE), 'utf-8')).toBe(`${NAME}遇见${NAME}（已改）`)
  })

  it('扫描后文件被换成链接：逐段 lstat 复核按不安全路径跳过', async () => {
    const instance = newOps()
    const preview = await scanOrThrow(instance)
    // 竞态注入：守卫放行后条目在写前复核窗口内被换成链接
    ctl.lstat = { path: fileReal, at: 1, calls: 0, mode: 'link' }

    const result = await instance.apply(scope(), { scanId: preview.scanId, newName: '阿红', confirmed: true }, allow, noNotify)

    expect(result).toMatchObject({ success: true, count: 0, results: [{ filePath: FILE, status: 'skipped', reason: C().rename.messages.unsafePath }] })
    expect(await readFile(join(cwd, FILE), 'utf-8')).toBe(`${NAME}遇见${NAME}`)
  })
})

// ── 写入期结果分流：正文已写但历史未落、写入后漂移、通知失败 ──

describe('写入期结果分流', () => {
  it('正文已写入但版本历史未落：记 writtenWithoutHistory 并保留原因为前缀', async () => {
    const instance = newOps()
    const preview = await scanOrThrow(instance)
    const repository = getVersionRepository(cwdReal, 'novel-x')
    // 复刻 version-repository.write 的真实次序：正文先落盘，历史记录随后失败
    vi.spyOn(repository, 'write').mockImplementationOnce(async input => {
      await writeFile(join(cwd, FILE), String(input.content), 'utf-8')
      throw new Error(`${C().uiMessages.writeOkHistoryFailed}：模拟历史落盘失败`)
    })

    const result = await instance.apply(scope(), { scanId: preview.scanId, newName: '阿红', confirmed: true }, allow, noNotify)

    if (!result.success) throw new Error(result.reason)
    expect(result.count).toBe(1)
    expect(result.replacements).toBe(preview.hits.length)
    expect(result.results).toEqual([{
      filePath: FILE,
      status: 'writtenWithoutHistory',
      replacements: preview.hits.length,
      reason: `${C().rename.messages.historyFailed}：${C().uiMessages.writeOkHistoryFailed}：模拟历史落盘失败`,
    }])
    // 写入面已生效（用户正文不被回滚），只是历史缺席
    expect(await readFile(join(cwd, FILE), 'utf-8')).toBe('阿红遇见阿红')
  })

  it('写入失败后正文再被改动：复核哈希漂移，报告 drifted 而非写入失败', async () => {
    const instance = newOps()
    const preview = await scanOrThrow(instance)
    const repository = getVersionRepository(cwdReal, 'novel-x')
    vi.spyOn(repository, 'write').mockImplementationOnce(async () => {
      // 写入窗口内被外部改写：收尾复核必须以盘上现内容判定漂移
      await writeFile(join(cwd, FILE), `${NAME}遇见${NAME}（并发改写）`, 'utf-8')
      throw new Error('模拟写入失败')
    })

    const result = await instance.apply(scope(), { scanId: preview.scanId, newName: '阿红', confirmed: true }, allow, noNotify)

    expect(result).toMatchObject({ success: true, count: 0, results: [{ filePath: FILE, status: 'skipped', reason: C().rename.messages.drifted }] })
    expect(await readFile(join(cwd, FILE), 'utf-8')).toBe(`${NAME}遇见${NAME}（并发改写）`)
  })

  it('变更摘要推送失败：写入照常记为 written，失败原因落在 reason 不丢结果', async () => {
    const instance = newOps()
    const preview = await scanOrThrow(instance)

    const result = await instance.apply(
      scope(),
      { scanId: preview.scanId, newName: '阿红', confirmed: true },
      allow,
      () => { throw new Error('模拟渲染层推送失败') },
    )

    expect(result).toMatchObject({
      success: true,
      count: 1,
      results: [{ filePath: FILE, status: 'written', replacements: preview.hits.length, reason: C().rename.messages.notificationFailed }],
    })
    expect(await readFile(join(cwd, FILE), 'utf-8')).toBe('阿红遇见阿红')
  })
})
