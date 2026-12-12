// 宿主读围栏（security.ts）补充覆盖：把 IO 故障逐条注入并钉住错误分类
//
// 真实文件系统只会自然产生「不存在」与「被符号链接挡住」两类失败，其余分类
// （读失败、句柄打开失败、读取期间被改、不是有效文本、句柄关闭失败、真实路径越界）
// 只有把 lstat / open / readdir / realpath 换成可编排的桩才走得到。
// 每条用例断言「错误分类 + 中文原因」，因为调用方按 code 分流、作者按原因定位。
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  listDirectoryEntries,
  readHostText,
  resolveDirectoryBoundary,
} from '../../../src/main/pipeline/security.js'

/** fs 故障注入点：null 表示走真实实现 */
const hooks = vi.hoisted(() => ({
  lstat: null as null | ((path: string) => Promise<unknown>),
  realpath: null as null | ((path: string) => Promise<string>),
  open: null as null | ((path: string, flags: string) => Promise<unknown>),
  readdir: null as null | ((path: string) => Promise<unknown>),
}))

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const wrap = <T>(name: 'lstat' | 'realpath' | 'open' | 'readdir', fallback: T): T =>
    ((...args: unknown[]) => {
      const hook = hooks[name] as ((...rest: unknown[]) => unknown) | null
      if (hook) return hook(...args)
      return (fallback as (...rest: unknown[]) => unknown)(...args)
    }) as T
  return {
    ...actual,
    lstat: wrap<typeof actual.lstat>('lstat', actual.lstat),
    realpath: wrap<typeof actual.realpath>('realpath', actual.realpath),
    open: wrap<typeof actual.open>('open', actual.open),
    readdir: wrap<typeof actual.readdir>('readdir', actual.readdir as never),
  }
})

/** 伪造的 stat 结果（只提供宿主读盘真正取用的字段） */
const statInfo = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  isFile: () => true,
  isDirectory: () => false,
  isSymbolicLink: () => false,
  size: 8,
  dev: 11,
  ino: 22,
  mtimeMs: 1_000,
  ...over,
})

interface FakeHandleOptions {
  /** 第 n 次 stat 的返回值（默认恒定） */
  stats?: (call: number) => Record<string, unknown>
  content?: string
  statError?: unknown
  readError?: unknown
  closeError?: boolean
}

/** 伪造的文件句柄：逐个注入 stat 漂移、读内容与关闭失败 */
const fakeHandle = (options: FakeHandleOptions = {}): Record<string, (...args: unknown[]) => Promise<unknown>> => {
  let calls = 0
  let readOffset = 0
  return {
    stat: async () => {
      calls += 1
      if (options.statError) throw options.statError
      return options.stats ? options.stats(calls) : statInfo()
    },
    read: async (buffer: unknown, offset: unknown, length: unknown) => {
      if (options.readError) throw options.readError
      const target = buffer as Buffer
      const source = Buffer.from(options.content ?? '宿主读到的内容', 'utf8')
      const bytesRead = source.copy(target, Number(offset), readOffset, Math.min(Number(length), source.length - readOffset))
      readOffset += bytesRead
      return { bytesRead, buffer: target }
    },
    close: async () => {
      if (options.closeError) throw new Error('句柄关闭失败')
    },
  }
}

const errnoError = (code: string): Error => Object.assign(new Error(code), { code })

let cwd: string

beforeEach(async () => {
  hooks.lstat = null
  hooks.realpath = null
  hooks.open = null
  hooks.readdir = null
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-sec-io-'))
  await mkdir(join(cwd, '正文'), { recursive: true })
  await writeFile(join(cwd, '正文', '0001-开端.txt'), '章纲内容', 'utf-8')
})

afterEach(async () => {
  hooks.lstat = null
  hooks.realpath = null
  hooks.open = null
  hooks.readdir = null
  await rm(cwd, { recursive: true, force: true })
})

describe('目录边界的 IO 故障', () => {
  it('目录不可 stat（非 ENOENT）即归 read', async () => {
    hooks.lstat = () => Promise.reject(errnoError('EACCES'))
    await expect(resolveDirectoryBoundary(cwd, '正文', '正文目录')).rejects.toMatchObject({
      code: 'read', message: '正文目录读取失败',
    })
  })

  it('目录可 stat 但 realpath 失败即归 boundary（拒绝把身份不明的目录当工作项源）', async () => {
    hooks.realpath = () => Promise.reject(errnoError('ELOOP'))
    await expect(resolveDirectoryBoundary(cwd, '正文', '正文目录')).rejects.toMatchObject({
      code: 'boundary', message: '正文目录未通过工作空间安全校验',
    })
  })
})

describe('配置目录边界', () => {
  it('直接枚举 .inkmind 拒绝，根目录枚举跳过配置目录', async () => {
    await mkdir(join(cwd, '.inkmind', 'local'), { recursive: true })
    await writeFile(join(cwd, '.inkmind', 'local', 'auth.json'), '{}', 'utf-8')
    await writeFile(join(cwd, '普通.md'), '正文', 'utf-8')
    await expect(resolveDirectoryBoundary(cwd, '.inkmind', '配置目录')).rejects.toMatchObject({ code: 'boundary' })
    const entries = await listDirectoryEntries(cwd, '.', undefined, '工作空间')
    expect(entries).toContain('普通.md')
    expect(entries.some(entry => entry.split('/').includes('.inkmind'))).toBe(false)
  })
})

describe('目录枚举条目上限', () => {
  it('超过 maxEntries 时提前止损，不继续收集整棵目录', async () => {
    await writeFile(join(cwd, '正文', '0002-第二章.txt'), '第二章', 'utf-8')
    await expect(listDirectoryEntries(cwd, '正文', undefined, '正文目录', { maxEntries: 1 })).rejects.toMatchObject({
      code: 'read', message: '正文目录超过条目上限',
    })
  })
})

describe('目录枚举途中目录消失或不可读', () => {
  it('递归途中子目录消失即跳过该层（并发删除不炸整次枚举）', async () => {
    hooks.readdir = path => (path.endsWith('0001-开端.txt')
      ? Promise.reject(errnoError('ENOENT'))
      : Promise.reject(errnoError('ENOENT')))
    await expect(listDirectoryEntries(cwd, '正文', undefined, '正文目录')).resolves.toEqual([])
  })

  it('递归途中子目录不可读即归 read（不静默少枚举一层）', async () => {
    hooks.readdir = () => Promise.reject(errnoError('EACCES'))
    await expect(listDirectoryEntries(cwd, '正文', undefined, '正文目录')).rejects.toMatchObject({
      code: 'read', message: '正文目录读取失败',
    })
  })
})

describe('单文件读取的 IO 故障分类', () => {
  it('目标不可 stat（非 ENOENT）即归 read', async () => {
    hooks.lstat = () => Promise.reject(errnoError('ENOTDIR'))
    await expect(readHostText(cwd, '正文/0001-开端.txt')).rejects.toMatchObject({
      code: 'read', message: '声明输入读取失败',
    })
  })

  it('realpath 失败即归 boundary', async () => {
    hooks.realpath = () => Promise.reject(errnoError('ELOOP'))
    await expect(readHostText(cwd, '正文/0001-开端.txt', { label: '章节清单' })).rejects.toMatchObject({
      code: 'boundary', message: '章节清单未通过工作空间安全校验',
    })
  })

  it('真实路径落在工作空间之外即归 boundary（打开前先复核包含性）', async () => {
    const root = realpathSync(cwd)
    hooks.realpath = path => Promise.resolve(path === cwd ? root : join(root, '..', '工作空间之外', '窃取.txt'))
    await expect(readHostText(cwd, '正文/0001-开端.txt')).rejects.toMatchObject({
      code: 'boundary', message: '声明输入未通过工作空间安全校验',
    })
  })

  it('打开句柄时目标已消失即归 missing', async () => {
    hooks.open = () => Promise.reject(errnoError('ENOENT'))
    await expect(readHostText(cwd, '正文/0001-开端.txt')).rejects.toMatchObject({
      code: 'missing', message: '声明输入不存在或已被移动',
    })
  })

  it('打开句柄失败（非 ENOENT）即归 read', async () => {
    hooks.open = () => Promise.reject(errnoError('EPERM'))
    await expect(readHostText(cwd, '正文/0001-开端.txt')).rejects.toMatchObject({
      code: 'read', message: '声明输入读取失败',
    })
  })

  it('打开后目标被换成别的实体（dev/ino 变了）即归 boundary', async () => {
    hooks.lstat = () => Promise.resolve(statInfo())
    hooks.open = () => Promise.resolve(fakeHandle({ stats: () => statInfo({ dev: 99, ino: 99 }) }))
    await expect(readHostText(cwd, '正文/0001-开端.txt')).rejects.toMatchObject({
      code: 'boundary', message: '声明输入未通过工作空间安全校验',
    })
  })

  it('打开后句柄尺寸超上限即拒绝（lstat→open 窗口内被追加不能绕过体积闸门）', async () => {
    hooks.lstat = () => Promise.resolve(statInfo({ size: 8 }))
    hooks.open = () => Promise.resolve(fakeHandle({ stats: () => statInfo({ size: 9999 }) }))
    await expect(readHostText(cwd, '正文/0001-开端.txt', { maxBytes: 100 })).rejects.toMatchObject({
      code: 'read', message: '声明输入超过单文件读取上限',
    })
  })

  it('读取期间持续增长超过上限时有界拒绝，不读取无界内容', async () => {
    hooks.lstat = () => Promise.resolve(statInfo({ size: 8 }))
    hooks.open = () => Promise.resolve(fakeHandle({ content: 'x'.repeat(101) }))
    await expect(readHostText(cwd, '正文/0001-开端.txt', { maxBytes: 100 })).rejects.toMatchObject({
      code: 'read', message: '声明输入超过单文件读取上限',
    })
  })

  it('打开后父目录被替换为外部链接时，真实路径复核拒绝', async () => {
    const root = realpathSync(cwd)
    let fileRealpathCalls = 0
    hooks.realpath = path => {
      if (path === cwd) return Promise.resolve(root)
      fileRealpathCalls += 1
      return Promise.resolve(fileRealpathCalls === 1 ? join(root, '正文', '0001-开端.txt') : join(root, '..', '外部', '0001-开端.txt'))
    }
    await expect(readHostText(cwd, '正文/0001-开端.txt')).rejects.toMatchObject({ code: 'boundary' })
  })

  it('读取期间内容发生变化即归 read（不注入半份文本）', async () => {
    hooks.lstat = () => Promise.resolve(statInfo({ size: 8, mtimeMs: 1_000 }))
    hooks.open = () => Promise.resolve(fakeHandle({
      stats: call => statInfo({ size: call === 1 ? 8 : 16, mtimeMs: 1_000 }),
    }))
    await expect(readHostText(cwd, '正文/0001-开端.txt')).rejects.toMatchObject({
      code: 'read', message: '声明输入读取期间发生变化',
    })
  })

  it('内容含 NUL 即归 read（不是有效文本）', async () => {
    hooks.lstat = () => Promise.resolve(statInfo())
    hooks.open = () => Promise.resolve(fakeHandle({ content: '前半\0后半' }))
    await expect(readHostText(cwd, '正文/0001-开端.txt')).rejects.toMatchObject({
      code: 'read', message: '声明输入不是有效文本',
    })
  })

  it('句柄 stat 抛未分类异常即归 read（异常类型不可外泄给调用方）', async () => {
    hooks.lstat = () => Promise.resolve(statInfo())
    hooks.open = () => Promise.resolve(fakeHandle({ statError: new TypeError('底层句柄异常') }))
    await expect(readHostText(cwd, '正文/0001-开端.txt')).rejects.toMatchObject({
      code: 'read', message: '声明输入读取失败',
    })
  })

  it('读到的正文被原样返回（成功路径不受注入影响）', async () => {
    hooks.lstat = () => Promise.resolve(statInfo())
    hooks.open = () => Promise.resolve(fakeHandle({ content: '注入的稳定内容' }))
    await expect(readHostText(cwd, '正文/0001-开端.txt')).resolves.toBe('注入的稳定内容')
  })

  it('读完关闭句柄失败仍判 read（成功也判失败：句柄泄漏不可当成功放过）', async () => {
    hooks.lstat = () => Promise.resolve(statInfo())
    hooks.open = () => Promise.resolve(fakeHandle({ closeError: true }))
    await expect(readHostText(cwd, '正文/0001-开端.txt')).rejects.toMatchObject({
      code: 'read', message: '声明输入读取失败',
    })
  })

  it('失败途中关闭句柄也失败时，保留原始失败原因（不被关闭异常顶掉）', async () => {
    hooks.lstat = () => Promise.resolve(statInfo())
    hooks.open = () => Promise.resolve(fakeHandle({ content: '含\0的内容', closeError: true }))
    await expect(readHostText(cwd, '正文/0001-开端.txt')).rejects.toMatchObject({
      code: 'read', message: '声明输入不是有效文本',
    })
  })
})

describe('工作空间根路径复核', () => {
  it('每次读取都按当时的真实根裁决（符号链接工作空间被替换后不沿用旧身份）', async () => {
    let rootCalls = 0
    hooks.realpath = path => {
      if (path === cwd) rootCalls += 1
      return Promise.resolve(realpathSync(path))
    }
    await readHostText(cwd, '正文/0001-开端.txt')
    await readHostText(cwd, '正文/0001-开端.txt')
    expect(rootCalls).toBe(2)
  })
})
