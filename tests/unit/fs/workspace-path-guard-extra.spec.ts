/**
 * workspace-path-guard 补充覆盖（-extra）
 *
 * 覆盖两类既有 spec 未触达的分支：
 * - canonical 围栏的「路径无法访问 / 真实身份异常」防线：lstat 非 ENOENT 故障、
 *   非普通文件条目、根真实路径解析失败/非目录、配置目录真实路径解析失败、
 *   逐段真实路径投影越界（真实路径含非规范段时投影复核再拦一层）；
 * - 同路径写锁：并发串行不交错、锁内重入不自死锁、任务失败后锁正常释放。
 *
 * 注入方式：node:fs 的 lstatSync/realpathSync 按路径与调用序号受控（默认委托真实实现），
 * 复现「守卫放行后条目被换成链接/非普通文件」「根被换成不可解析身份」等真实形态；
 * 其余 API 保持真实。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import type * as NodeFs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'
import {
  assertCanonicalWorkspacePath,
  evictWorkspaceRealPath,
  isInkmindPathSegment,
  withWorkspaceMutationLock,
  withWorkspaceMutationLocks,
} from '../../../src/main/fs/workspace-path-guard'
import { INKMIND_DIR } from '../../../src/shared/protocol'

const ctl = vi.hoisted(() => ({
  /** lstatSync 故障：命中后缀的调用抛指定 code（默认委托真实实现） */
  lstatFault: null as null | { suffix: string; code: string; message: string },
  /** lstatSync 伪装：命中后缀的第 from 次起返回「既非文件也非目录」的非常规条目形态 */
  lstatAsIrregular: null as null | { suffix: string; from: number },
  /** realpathSync.native 故障：命中后缀抛指定 code */
  realpathFault: null as null | { suffix: string; code: string; message: string },
  /** realpathSync 改写：命中后缀的第 nth 次解析返回 to */
  realpathRewrite: null as null | { suffix: string; nth: number; to: string },
  realpathCounts: new Map<string, number>(),
  lstatCounts: new Map<string, number>(),
}))

const actualFs = await vi.importActual<typeof NodeFs>('node:fs')

function pathKey(value: unknown): string {
  return String(value).replace(/\\/g, '/')
}

function errno(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException
  err.code = code
  return err
}

vi.mock('node:fs', async (importOriginal) => {
  const mod = await importOriginal<typeof NodeFs>()
  const lstatSync = ((target: Parameters<typeof mod.lstatSync>[0], opts?: unknown) => {
    const key = pathKey(target)
    ctl.lstatCounts.set(key, (ctl.lstatCounts.get(key) ?? 0) + 1)
    const fault = ctl.lstatFault
    if (fault && key.endsWith(fault.suffix)) throw errno(fault.code, fault.message)
    const info = mod.lstatSync(target, opts as never)
    const irregular = ctl.lstatAsIrregular
    if (irregular && key.endsWith(irregular.suffix)) {
      const seen = ctl.lstatCounts.get(key) ?? 0
      if (seen >= irregular.from) {
        // 非常规条目（设备/FIFO 形态）：既非链接也非文件也非目录
        return { ...info, isSymbolicLink: () => false, isFile: () => false, isDirectory: () => false } as ReturnType<typeof mod.lstatSync>
      }
    }
    return info
  }) as typeof mod.lstatSync
  const realpathNative = ((target: Parameters<typeof mod.realpathSync.native>[0], opts?: unknown) => {
    const key = pathKey(target)
    const fault = ctl.realpathFault
    if (fault && key.endsWith(fault.suffix)) throw errno(fault.code, fault.message)
    const rule = ctl.realpathRewrite
    if (rule && key.endsWith(rule.suffix)) {
      const seen = (ctl.realpathCounts.get(key) ?? 0) + 1
      ctl.realpathCounts.set(key, seen)
      if (seen === rule.nth) return rule.to
    }
    return mod.realpathSync.native(target, opts as never)
  }) as typeof mod.realpathSync.native
  const realpathSync = ((target: Parameters<typeof mod.realpathSync>[0], opts?: unknown) =>
    realpathNative(target, opts as never)) as unknown as typeof mod.realpathSync
  realpathSync.native = realpathNative
  return { ...mod, lstatSync, realpathSync }
})

let root: string
let rawRoot: string

beforeEach(async () => {
  rawRoot = await mkdtemp(join(tmpdir(), 'inkmind-path-guard-x-'))
  // 围栏内部一律用真实形态路径：win32 的 8.3 短名会让 resolve（词法侧）与 realpath（真实侧）
  // 形态不一致，把短名差异误判成越界；清理仍用 mkdtemp 原路径（rmWithRetry 安全区校验口径）
  root = actualFs.realpathSync.native(rawRoot)
  evictWorkspaceRealPath(root)
  ctl.lstatFault = null
  ctl.lstatAsIrregular = null
  ctl.realpathFault = null
  ctl.realpathRewrite = null
  ctl.realpathCounts.clear()
  ctl.lstatCounts.clear()
})

afterEach(async () => {
  ctl.lstatFault = null
  ctl.lstatAsIrregular = null
  ctl.realpathFault = null
  ctl.realpathRewrite = null
  await rmWithRetry(rawRoot).catch(() => undefined)
})

describe('isInkmindPathSegment', () => {
  it('win32/darwin 口径按小写与尾随点空格归一，其余平台严格相等', () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
    try {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
      expect(isInkmindPathSegment('.inkmind')).toBe(true)
      expect(isInkmindPathSegment('.InkMind')).toBe(true)
      expect(isInkmindPathSegment(`${INKMIND_DIR}.`)).toBe(true)
      expect(isInkmindPathSegment('正文')).toBe(false)

      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
      expect(isInkmindPathSegment('.inkmind')).toBe(true)
      expect(isInkmindPathSegment('.InkMind')).toBe(false)

      // darwin 默认文件系统同样大小写不敏感（APFS 缺省）：`.InkMind` 与 `.inkmind` 是同一目录，
      // 工具层的 .inkmind 读写黑名单委托本函数，故这里必须与 win32 同口径归一
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
      expect(isInkmindPathSegment('.inkmind')).toBe(true)
      expect(isInkmindPathSegment('.InkMind')).toBe(true)
      expect(isInkmindPathSegment(`${INKMIND_DIR}.`)).toBe(true)
    } finally {
      Object.defineProperty(process, 'platform', descriptor)
    }
  })
})

describe('canonical 围栏的故障与身份异常', () => {
  it('lstat 非 ENOENT 故障（EACCES）：按路径无法访问失败关闭并保留 cause', () => {
    ctl.lstatFault = { suffix: '设计', code: 'EACCES', message: 'EACCES: permission denied' }

    let caught: Error | null = null
    try {
      assertCanonicalWorkspacePath(root, '设计/总纲.md', { allowMissing: true })
    } catch (error) {
      caught = error as Error
    }
    expect(caught?.message).toContain('路径无法访问：')
    expect((caught?.cause as NodeJS.ErrnoException)?.code).toBe('EACCES')
  })

  it('非常规条目（既非文件也非目录）：按「路径不是普通文件或目录」拒绝', async () => {
    await mkdir(join(root, '素材'), { recursive: true })
    // 真实存在的条目在守卫看来是设备/FIFO 形态（既非链接也非文件也非目录）
    await writeFile(join(root, '素材', '设备节点'), '占位', 'utf-8')
    ctl.lstatAsIrregular = { suffix: '设备节点', from: 1 }

    expect(() => assertCanonicalWorkspacePath(root, '素材/设备节点', { kind: 'any' }))
      .toThrow('路径不是普通文件或目录')
    // 非常规条目不得被当作普通文件放行
    ctl.lstatAsIrregular = { suffix: '设备节点', from: 1 }
    expect(() => assertCanonicalWorkspacePath(root, '素材/设备节点', { kind: 'file' }))
      .toThrow('路径不是普通文件')
  })

  it('根是符号链接且守卫期间真实身份失效：按「工作空间根目录不是目录」拒绝', async () => {
    // 根由链接承载：解析期身份合法（真实目标是目录），随后的根身份复核发现已失效
    const target = join(root, '真实根')
    await mkdir(target, { recursive: true })
    const linkedRoot = join(root, '链接根')
    await symlink(target, linkedRoot, 'junction')
    evictWorkspaceRealPath(linkedRoot)
    // 根真实目标的第 1 次 lstat（解析期）通过，第 2 次（根身份复核）返回非目录形态
    ctl.lstatAsIrregular = { suffix: '真实根', from: 2 }

    expect(() => assertCanonicalWorkspacePath(linkedRoot, 'a.txt', { allowMissing: true }))
      .toThrow('工作空间根目录不是目录')
  })

  it('根的真实路径不可解析：按「工作空间根目录无法解析真实路径」失败关闭', () => {
    ctl.realpathFault = { suffix: pathKey(root), code: 'EPERM', message: 'EPERM: operation not permitted' }

    let caught: Error | null = null
    try {
      assertCanonicalWorkspacePath(root, 'a.txt', { allowMissing: true })
    } catch (error) {
      caught = error as Error
    }
    expect(caught?.message).toBe('工作空间根目录无法解析真实路径')
    expect((caught?.cause as NodeJS.ErrnoException)?.code).toBe('EPERM')
  })

  it('根真实身份不是目录：按「工作空间根目录不是目录」拒绝', async () => {
    // 根指向一个文件（符号链接形态）：词法上仍是目录入口，真实身份必须复核
    const fileTarget = join(root, 'root-file.txt')
    await writeFile(fileTarget, '占位', 'utf-8')
    const linkedRoot = join(root, 'linked-root')
    await symlink(fileTarget, linkedRoot, 'file')

    let caught: Error | null = null
    try {
      assertCanonicalWorkspacePath(linkedRoot, 'a.txt', { allowMissing: true })
    } catch (error) {
      caught = error as Error
    }
    expect(caught?.message).toBe('工作空间根目录不是目录')
  })

  it('配置目录真实路径不可解析：按未命中配置目录处理（不误拦工作空间内条目）', async () => {
    await mkdir(join(root, INKMIND_DIR), { recursive: true })
    await mkdir(join(root, '设计'), { recursive: true })
    // 只让 .inkmind 的真实路径解析失败：条目本身在工作空间内，应放行
    ctl.realpathFault = { suffix: pathKey(join(root, INKMIND_DIR)), code: 'EPERM', message: 'EPERM' }

    const result = assertCanonicalWorkspacePath(root, '设计/总纲.md', { allowMissing: true })
    expect(result.relativePath).toBe('设计/总纲.md')
    expect(result.exists).toBe(false)
  })

  it('最近存在祖先的真实身份落到根外：按路径越界拒绝（不按词法放行）', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'inkmind-guard-outside-'))
    try {
      await mkdir(join(root, '设计'), { recursive: true })
      // 逐段 lstat 判定为普通目录，随后其真实路径解析到根外（守卫与解析之间被换成链接）
      ctl.realpathRewrite = { suffix: '设计', nth: 1, to: outside }

      let caught: Error | null = null
      try {
        assertCanonicalWorkspacePath(root, '设计/总纲.md', { allowMissing: true })
      } catch (error) {
        caught = error as Error
      }
      expect(caught?.message).toBe('路径越界')
    } finally {
      await rmWithRetry(outside)
    }
  })

  it('根链接在守卫期间被改指向：按根真实身份与初始解析不一致拒绝', async () => {
    const first = await mkdtemp(join(tmpdir(), 'inkmind-guard-root-a-'))
    const second = await mkdtemp(join(tmpdir(), 'inkmind-guard-root-b-'))
    const linkedRoot = join(root, '可改指向根')
    try {
      await symlink(first, linkedRoot, 'junction')
      evictWorkspaceRealPath(linkedRoot)
      // 根真实身份第 1 次解析（缓存锚点）取 first，第 2 次（逐段复核）取 second：
      // 链接在守卫期间被改指向，词法路径仍是同一目录
      ctl.realpathRewrite = { suffix: '可改指向根', nth: 2, to: second }

      expect(() => assertCanonicalWorkspacePath(linkedRoot, 'a.txt', { allowMissing: true }))
        .toThrow('路径越界')
    } finally {
      await rmWithRetry(first)
      await rmWithRetry(second)
    }
  })
})

describe('canonical 围栏的路径与类型判定', () => {
  it('目标类型与要求不符：目录按 file 判、文件按 directory 判、链接一律拒绝', async () => {
    await mkdir(join(root, '设计'), { recursive: true })
    await writeFile(join(root, '正文.txt'), '正文', 'utf-8')
    await symlink(join(root, '正文.txt'), join(root, '别名.txt'), 'file')

    // 目录按 file 判：不是普通文件
    expect(() => assertCanonicalWorkspacePath(root, '设计', { kind: 'file' })).toThrow('路径不是普通文件')
    // 文件按 directory 判：不是普通目录
    expect(() => assertCanonicalWorkspacePath(root, '正文.txt', { kind: 'directory' })).toThrow('路径不是普通目录')
    // 链接一律拒绝（任何 kind）
    expect(() => assertCanonicalWorkspacePath(root, '别名.txt', { kind: 'file' })).toThrow('路径包含链接，已拒绝')
    expect(() => assertCanonicalWorkspacePath(root, '别名.txt', { kind: 'any' })).toThrow('路径包含链接，已拒绝')
    // 类型匹配时正常放行
    expect(assertCanonicalWorkspacePath(root, '正文.txt', { kind: 'file' }).isFile).toBe(true)
  })

  it('工作空间根不存在 / 根是文件：分别按缺目录与类型非法失败关闭', () => {
    const missingRoot = join(root, '不存在的根')
    expect(() => assertCanonicalWorkspacePath(missingRoot, 'a.txt', { allowMissing: true }))
      .toThrow('工作空间根目录不存在')

    const fileRoot = join(root, '根是文件.txt')
    writeFileSync(fileRoot, '占位', 'utf-8')
    expect(() => assertCanonicalWorkspacePath(fileRoot, 'a.txt', { allowMissing: true }))
      .toThrow('工作空间根目录不是目录')
  })

  it('词法越界与根自身：按路径越界拒绝（allowRoot 显式放行才通过）', () => {
    expect(() => assertCanonicalWorkspacePath(root, '../逃逸.md', { allowMissing: true })).toThrow('路径越界')
    expect(() => assertCanonicalWorkspacePath(root, '.', { allowMissing: true })).toThrow('路径越界')
    expect(assertCanonicalWorkspacePath(root, '.', { allowRoot: true, allowMissing: true }).relativePath).toBe('')
  })

  it('父级段是普通文件：按「路径父级不是目录」拒绝', async () => {
    await writeFile(join(root, '正文.txt'), '正文', 'utf-8')
    expect(() => assertCanonicalWorkspacePath(root, '正文.txt/子.md', { allowMissing: true }))
      .toThrow('路径父级不是目录')
  })

  it('目标不存在且未放行缺失：按「路径不存在」拒绝并带绝对路径', () => {
    expect(() => assertCanonicalWorkspacePath(root, '设计/总纲.md'))
      .toThrow(`路径不存在：${join(root, '设计', '总纲.md')}`)
  })

  it('根在守卫期间消失（缓存命中后根被删除）：按缺目录失败关闭', async () => {
    const inner = join(root, '临时根')
    await mkdir(inner, { recursive: true })
    // 首次调用填充根真实路径缓存
    expect(assertCanonicalWorkspacePath(inner, 'a.txt', { allowMissing: true }).realRoot).toBe(actualFs.realpathSync.native(inner))

    await rm(inner, { recursive: true, force: true })
    expect(() => assertCanonicalWorkspacePath(inner, 'a.txt', { allowMissing: true }))
      .toThrow('工作空间根目录不存在')
  })

  it('最近存在祖先的真实路径解析失败：按「路径真实位置无法解析」失败关闭并保留 cause', async () => {
    await mkdir(join(root, '设计'), { recursive: true })
    ctl.realpathFault = { suffix: '设计', code: 'EPERM', message: 'EPERM: operation not permitted' }

    let caught: Error | null = null
    try {
      assertCanonicalWorkspacePath(root, '设计/总纲.md', { allowMissing: true })
    } catch (error) {
      caught = error as Error
    }
    expect(caught?.message).toContain('路径真实位置无法解析')
    expect((caught?.cause as NodeJS.ErrnoException)?.code).toBe('EPERM')
  })

  it('配置目录判定：词法命中与真实身份命中两条路径都拒绝', async () => {
    await mkdir(join(root, '.inkmind'), { recursive: true })
    await mkdir(join(root, '设计'), { recursive: true })
    // 词法段命中：直接拒绝（配置目录不可读写）
    expect(() => assertCanonicalWorkspacePath(root, '.inkmind/settings.yaml', { blockConfig: true }))
      .toThrow('.inkmind 为应用配置目录，不可写入、删除或移动')
    // 真实身份命中：词法与逐段 lstat 均无异常（无链接段），但目标真实身份落在配置目录内
    const outside = join(root, '设计', '越界感.md')
    await writeFile(outside, '占位', 'utf-8')
    ctl.realpathRewrite = { suffix: '越界感.md', nth: 1, to: join(root, '.inkmind', 'secret.json') }
    expect(() => assertCanonicalWorkspacePath(root, '设计/越界感.md', { blockConfig: true }))
      .toThrow('.inkmind 为应用配置目录，不可写入、删除或移动')
    // 自定义文案口径：调用方注入的提示优先
    ctl.realpathRewrite = null
    expect(() => assertCanonicalWorkspacePath(root, '.inkmind/settings.yaml', {
      blockConfig: true,
      configMessage: '自定义配置目录拒绝文案',
    })).toThrow('自定义配置目录拒绝文案')
    // blockConfig=false 时配置目录按普通目录放行（调用方显式声明可写）
    expect(assertCanonicalWorkspacePath(root, '.inkmind', { kind: 'directory', blockConfig: false }).isDirectory).toBe(true)
  })

  it.runIf(process.platform === 'win32' || process.platform === 'darwin')('大小写变体指向已存在文件：存在判定为 true 且照常执行 kind 校验', async () => {
    await writeFile(join(root, 'CaseFile.txt'), 'x', 'utf-8')

    const result = assertCanonicalWorkspacePath(root, 'casefile.TXT', { kind: 'file' })
    expect(result.exists).toBe(true)
    expect(result.isFile).toBe(true)
    expect(() => assertCanonicalWorkspacePath(root, 'casefile.TXT', { kind: 'directory' }))
      .toThrow('路径不是普通目录')
  })
})

describe('同路径写锁', () => {
  it('同键并发写操作严格串行（不交错），全部完成后键从队列移除', async () => {
    const order: string[] = []
    const task = (label: string, delay: number) => withWorkspaceMutationLock(root, '正文/章1.txt', async () => {
      order.push(`${label}:进入`)
      await new Promise(resolve => setTimeout(resolve, delay))
      order.push(`${label}:退出`)
    })

    await Promise.all([task('甲', 30), task('乙', 1), task('丙', 1)])

    // 串行语义：每个任务进入到退出之间不夹入其它任务
    expect(order).toEqual(['甲:进入', '甲:退出', '乙:进入', '乙:退出', '丙:进入', '丙:退出'])
  })

  it('锁内重入同键不取第二把锁（不死锁），退出后锁完整释放', async () => {
    const trace: string[] = []
    await withWorkspaceMutationLock(root, '正文/章1.txt', async () => {
      trace.push('外层进入')
      // 内层对同键再次取锁：AsyncLocalStorage 识别为已持有，直接执行
      await withWorkspaceMutationLock(root, '正文/章1.txt', async () => {
        trace.push('内层进入')
      })
      trace.push('外层退出')
    })

    expect(trace).toEqual(['外层进入', '内层进入', '外层退出'])
    // 锁已释放：后续独立取锁立即完成（未被残留占用）
    await withWorkspaceMutationLock(root, '正文/章1.txt', async () => {
      trace.push('再次进入')
    })
    expect(trace).toContain('再次进入')
  })

  it('多键锁内部分重入：已持有的键跳过、其余键照常获取', async () => {
    const trace: string[] = []
    await withWorkspaceMutationLocks(root, ['a.txt', 'b.txt'], async () => {
      trace.push('外层进入')
      // 内层含已持有的 a.txt 与未持有的 c.txt：a.txt 跳过、c.txt 正常获取
      await withWorkspaceMutationLocks(root, ['a.txt', 'c.txt'], async () => {
        trace.push('内层进入')
      })
      trace.push('外层退出')
    })

    expect(trace).toEqual(['外层进入', '内层进入', '外层退出'])
  })

  it('任务抛错：锁在 finally 中释放（后续取锁不被阻塞）', async () => {
    await expect(withWorkspaceMutationLock(root, '正文/章1.txt', async () => {
      throw new Error('任务失败')
    })).rejects.toThrow('任务失败')

    let reached = false
    await withWorkspaceMutationLock(root, '正文/章1.txt', async () => { reached = true })
    expect(reached).toBe(true)
  })

  it('持锁任务派生的游离续体在释放后重入同键：必须重新排队，不得凭失效上下文绕过锁', async () => {
    let releaseDetached!: () => void
    const detachedGate = new Promise<void>(resolve => { releaseDetached = resolve })
    let markQueued!: () => void
    const queued = new Promise<void>(resolve => { markQueued = resolve })
    let markDetachedEntered!: () => void
    const detachedEntered = new Promise<void>(resolve => { markDetachedEntered = resolve })
    let detachedDone: Promise<void> = Promise.resolve()
    await withWorkspaceMutationLock(root, '正文/章1.txt', async () => {
      detachedDone = (async () => {
        await detachedGate
        markQueued()
        await withWorkspaceMutationLock(root, '正文/章1.txt', async () => { markDetachedEntered() })
      })()
    })
    let markHolderEntered!: () => void
    const holderEntered = new Promise<void>(resolve => { markHolderEntered = resolve })
    let releaseHolder!: () => void
    const holder = withWorkspaceMutationLock(root, '正文/章1.txt', async () => {
      markHolderEntered()
      await new Promise<void>(resolve => { releaseHolder = resolve })
    })
    await holderEntered
    let enteredWhileHeld = false
    void detachedEntered.then(() => { enteredWhileHeld = true })
    releaseDetached()
    await queued
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(enteredWhileHeld).toBe(false)
    releaseHolder()
    await Promise.all([holder, detachedDone])
    await detachedEntered
    expect(enteredWhileHeld).toBe(true)
  })

  it('锁键按 win32 大小写归一：同一条目的不同大小写形态互斥', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    try {
      const order: string[] = []
      const task = (label: string, path: string) => withWorkspaceMutationLock(root, path, async () => {
        order.push(`${label}:进入`)
        await new Promise(resolve => setTimeout(resolve, 5))
        order.push(`${label}:退出`)
      })
      await Promise.all([task('甲', '正文/章1.txt'), task('乙', '正文/章1.TXT')])
      expect(order).toEqual(['甲:进入', '甲:退出', '乙:进入', '乙:退出'])
    } finally {
      Object.defineProperty(process, 'platform', descriptor)
    }
  })
})

describe('根真实路径缓存', () => {
  it('evictWorkspaceRealPath 后根被换成链接：按新身份重新解析', async () => {
    await mkdir(join(root, '原根'), { recursive: true })
    const inner = join(root, '内层')
    await mkdir(inner, { recursive: true })
    const first = assertCanonicalWorkspacePath(inner, 'a.txt', { allowMissing: true })
    expect(first.realRoot).toBe(actualFs.realpathSync.native(inner))

    // 根目录换成指向别处的链接：清缓存后按新身份解析
    const replacement = join(root, '替换根')
    await mkdir(replacement, { recursive: true })
    await rm(inner, { recursive: true, force: true })
    await symlink(replacement, inner, 'junction')
    evictWorkspaceRealPath(inner)

    const second = assertCanonicalWorkspacePath(inner, 'a.txt', { allowMissing: true })
    expect(second.realRoot).toBe(actualFs.realpathSync.native(replacement))
    expect(second.realRoot).not.toBe(first.realRoot)
  })
})
