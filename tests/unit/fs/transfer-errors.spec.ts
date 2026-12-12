/**
 * transfer 故障注入补充覆盖（-errors，与 transfer-extra.spec.ts 配套，不改动既有 transfer.spec.ts）
 *
 * 三个受控 mock 层（默认全部透传真实实现）：
 * - node:fs/promises.readdir：合成 Dirent 驱动 walkCollect 的目录级排除、目录消失竞态、
 *   符号链接跳过、非常规文件条目跳过分支（真实 readdir 无法确定性产出这些形态）
 * - node:fs.createWriteStream：假流驱动背压 drain、流错误传播与半截包清理
 * - fflate.Zip/Unzip：Zip 侧同步注入压缩故障；Unzip 侧以脚本控制逐文件 ondata
 *   （inflate 报错的 Error/字符串两态、多分块清单合并、解压侧累计超限、start 抛错）
 *
 * 断言一律落在 readArchive/createArchive 的对外契约（拒绝原因、条目内容、半截包清理）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync, strToU8, strFromU8 } from 'fflate'
import { rmWithRetry } from '../../helpers/cleanup'
import { C, setAppConstants } from '../../../src/shared/app-config'

const ctl = vi.hoisted(() => ({
  // node:fs createWriteStream 形态
  streamMode: 'real' as 'real' | 'drain' | 'errorOnWrite',
  // fflate.Zip 故障注入
  zipErrorOnAdd: false,
  zipErrorOnEnd: false,
  zipSyncChunk: false,
  // fflate.Unzip 脚本控制（readArchive 每次调用按构造顺序记 pass 1/2）
  unzipSeq: 0,
  stubOriginalSize: false,
  unzipScript: null as null | ((
    pass: number,
    name: string,
    api: { emit: (err: unknown, data: Uint8Array, final?: boolean) => void; realStart: () => void },
  ) => void),
  // node:fs/promises.readdir 脚本
  readdirScript: null as null | ((dir: string) => { error?: Error; entries?: unknown[] } | undefined),
  // node:fs/promises.rm 一次性失败（清理失败不掩盖原始错误）
  failRmOnce: false,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readdir: (async (dir: Parameters<typeof actual.readdir>[0], opts?: unknown) => {
      const scripted = ctl.readdirScript?.(String(dir))
      if (scripted) {
        if (scripted.error) throw scripted.error
        return scripted.entries
      }
      return (actual.readdir as (...a: unknown[]) => Promise<unknown>)(dir, opts)
    }) as typeof actual.readdir,
    rm: (async (target: Parameters<typeof actual.rm>[0], opts?: unknown) => {
      if (ctl.failRmOnce) {
        ctl.failRmOnce = false
        throw Object.assign(new Error('句柄占用'), { code: 'EBUSY' })
      }
      return (actual.rm as (...a: unknown[]) => Promise<unknown>)(target, opts)
    }) as typeof actual.rm,
  }
})

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const { Writable } = await import('node:stream')
  return {
    ...actual,
    createWriteStream: ((p: unknown, opts?: unknown) => {
      // fs.WriteStream 真实 API 面含 close(cb)（句柄关闭后回调）：createArchive 的半截包清理
      // 路径（destroy 后 close 再 rm）依赖之，假流按同面补齐，防桩缺 API 掩盖清理时序
      const withClose = <W extends InstanceType<typeof Writable>>(w: W): W =>
        Object.assign(w, { close: (cb?: () => void) => { if (cb) setImmediate(cb) } })
      if (ctl.streamMode === 'drain') {
        // HWM=1：任何写入都触发背压，drain 在 write 回调后到达。
        // 假流同时把字节落到目标路径：createArchive 成功路径 rename(tmp→dest) 依赖 tmp 文件真实存在
        return withClose(new Writable({
          highWaterMark: 1,
          write(_chunk, _enc, cb) {
            actual.appendFileSync(p as never, _chunk as never)
            setImmediate(cb)
          },
        }))
      }
      if (ctl.streamMode === 'errorOnWrite') {
        return withClose(new Writable({
          highWaterMark: 1 << 20,
          write(_chunk, _enc, cb) { this.emit('error', new Error('流写入故障')); cb() },
        }))
      }
      return actual.createWriteStream(p as never, opts as never)
    }) as typeof actual.createWriteStream,
  }
})

vi.mock('fflate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fflate')>()

  class ZipWrap extends (actual.Zip as unknown as new (cb: (err: unknown, chunk: Uint8Array | null, final?: boolean) => void) => { add(e: unknown): void; end(): void }) {
    private cbRef: (err: unknown, chunk: Uint8Array | null, final?: boolean) => void
    constructor(cb: (err: unknown, chunk: Uint8Array | null, final?: boolean) => void) {
      super(cb)
      this.cbRef = cb
    }
    add(entry: unknown): void {
      super.add(entry)
      if (ctl.zipErrorOnAdd) this.cbRef(new Error('压缩故障'), null)
      else if (ctl.zipSyncChunk) this.cbRef(null, new Uint8Array([7, 7, 7]))
    }
    end(): void {
      super.end()
      if (ctl.zipErrorOnEnd) this.cbRef(new Error('压缩收尾故障'), null, true)
    }
  }

  class UnzipWrap extends (actual.Unzip as unknown as new () => Record<string, unknown>) {
    private pass: number
    private handler: ((file: unknown) => void) | null = null
    constructor() {
      super()
      this.pass = ++ctl.unzipSeq
    }
    get onfile(): ((file: unknown) => void) | null {
      return this.handler
    }
    set onfile(fn: ((file: unknown) => void) | null) {
      if (!fn) { this.handler = null; return }
      const self = this
      this.handler = (file: unknown) => {
        // 真实 UnzipFile：script 未启用时原样透传
        const real = file as { name: string; originalSize?: number; ondata?: (err: unknown, data: Uint8Array, final?: boolean) => void; start: () => void }
        if (!ctl.unzipScript) { fn(real); return }
        const stub: { name: string; originalSize?: number; ondata?: (err: unknown, data: Uint8Array, final?: boolean) => void; start: () => void } = {
          name: real.name,
          originalSize: ctl.stubOriginalSize ? undefined : real.originalSize,
          start: () => ctl.unzipScript!(self.pass, real.name, {
            emit: (err, data, final) => stub.ondata?.(err, data, final),
            realStart: () => {
              // 消费方把 ondata 挂在 stub 上：委托真实解压前先把回调接回 stub
              real.ondata = (err, data, final) => stub.ondata?.(err, data, final)
              real.start()
            },
          }),
        }
        fn(stub)
      }
    }
  }

  return { ...actual, Zip: ZipWrap, Unzip: UnzipWrap }
})

import { createArchive, buildManifest, readArchive, exportNovelArchive, importNovelArchive } from '../../../src/main/fs/transfer'

let root: string
const originalConstants = C()

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-transfer-err-'))
  ctl.streamMode = 'real'
  ctl.zipErrorOnAdd = false
  ctl.zipErrorOnEnd = false
  ctl.zipSyncChunk = false
  ctl.unzipSeq = 0
  ctl.stubOriginalSize = false
  ctl.unzipScript = null
  ctl.readdirScript = null
  ctl.failRmOnce = false
})

afterEach(async () => {
  setAppConstants(originalConstants)
  await rmWithRetry(root).catch(() => undefined)
})

/** 构造一个真实可解析的小说包（清单 + 单内容条目），脚本模式下解压行为由 ctl.unzipScript 接管 */
async function makeZip(name = 'pack.zip'): Promise<string> {
  const manifest = {
    app: C().transfer.manifestApp, kind: 'novel', formatVersion: C().transfer.formatVersion,
    exportedAt: '', appVersion: '0.1.0', novel: { name: '脚本包', createdAt: null },
  }
  const zipPath = join(root, name)
  await writeFile(zipPath, zipSync({
    [C().transfer.manifestFile]: strToU8(JSON.stringify(manifest)),
    'novel/a.txt': strToU8('内容甲'),
  }))
  return zipPath
}

const manifestName = () => C().transfer.manifestFile

describe('createArchive 流与压缩故障', () => {
  it('背压路径：write 返回 false 时等待 drain 后继续，最终正常收尾', async () => {
    ctl.streamMode = 'drain'
    ctl.zipSyncChunk = true
    const dest = join(root, 'drain.zip')
    const result = await createArchive(dest, buildManifest('novel', '0.1.0'), [])
    expect(result.fileCount).toBe(1) // 仅清单
  })

  it('流写入错误：多源打包在下一条目前被拦截，错误原样上抛', async () => {
    ctl.streamMode = 'errorOnWrite'
    ctl.zipSyncChunk = true
    const diskFile = join(root, 'a.txt')
    await writeFile(diskFile, '内容', 'utf-8')
    const dest = join(root, 'stream-err.zip')
    await expect(createArchive(dest, buildManifest('novel', '0.1.0'), [{ name: 'novel/a.txt', abs: diskFile }]))
      .rejects.toThrow('流写入故障')
    expect(existsSync(dest)).toBe(false)
  })

  it('流写入错误（单清单包）：收尾复核阶段拦截', async () => {
    ctl.streamMode = 'errorOnWrite'
    ctl.zipSyncChunk = true
    const dest = join(root, 'stream-err2.zip')
    await expect(createArchive(dest, buildManifest('novel', '0.1.0'), [])).rejects.toThrow('流写入故障')
    expect(existsSync(dest)).toBe(false)
  })

  it('压缩回调报错：下一条目前抛错', async () => {
    ctl.zipErrorOnAdd = true
    const diskFile = join(root, 'b.txt')
    await writeFile(diskFile, '内容', 'utf-8')
    const dest = join(root, 'zip-err.zip')
    // 清理为尽力而为（Windows 上 destroy 后句柄释放竞态可使 rm 失败被吞）：只断言原始错误上抛
    await expect(createArchive(dest, buildManifest('novel', '0.1.0'), [{ name: 'novel/b.txt', abs: diskFile }]))
      .rejects.toThrow('压缩故障')
  })

  it('压缩收尾报错：end 后终检抛错', async () => {
    ctl.zipErrorOnEnd = true
    const dest = join(root, 'zip-end-err.zip')
    await expect(createArchive(dest, buildManifest('novel', '0.1.0'), [])).rejects.toThrow('压缩收尾故障')
  })

  it('压缩故障时半截包清理失败不掩盖原始错误（rm 被 EBUSY 拒绝）', async () => {
    ctl.zipErrorOnAdd = true
    ctl.failRmOnce = true
    const diskFile = join(root, 'c.txt')
    await writeFile(diskFile, '内容', 'utf-8')
    const dest = join(root, 'zip-rmfail.zip')
    await expect(createArchive(dest, buildManifest('novel', '0.1.0'), [{ name: 'novel/c.txt', abs: diskFile }]))
      .rejects.toThrow('压缩故障')
  })

  it('导入失败时半截目录清理失败不掩盖原始错误', async () => {
    const manifest = {
      app: C().transfer.manifestApp, kind: 'novel', formatVersion: C().transfer.formatVersion,
      exportedAt: '', appVersion: '0.1.0', novel: { name: '清理书', createdAt: null },
    }
    const zipPath = join(root, 'rmfail.zip')
    await writeFile(zipPath, zipSync({
      [C().transfer.manifestFile]: strToU8(JSON.stringify(manifest)),
      '杂项/b.txt': strToU8('越界'),
    }))
    ctl.failRmOnce = true
    const importRoot = join(root, 'imp')
    await mkdir(importRoot, { recursive: true })
    await expect(importNovelArchive(zipPath, importRoot)).rejects.toThrow('存在小说目录之外的条目')
  })
})

describe('readArchive 解压故障注入', () => {
  it('第一遍清单 inflate 报 Error：归一「导出包无法解析」', async () => {
    const zipPath = await makeZip()
    ctl.unzipScript = (pass, _name, api) => {
      if (pass === 1) api.emit(new Error('inflate 崩溃'), new Uint8Array(0), false)
      else api.realStart()
    }
    await expect(readArchive(zipPath, 'novel')).rejects.toThrow('导出包无法解析：inflate 崩溃')
  })

  it('第一遍清单 inflate 报字符串错误码：包装为 Error 后同样归一', async () => {
    const zipPath = await makeZip()
    ctl.unzipScript = (pass, _name, api) => {
      if (pass === 1) api.emit('字符串错误码', new Uint8Array(0), false)
      else api.realStart()
    }
    await expect(readArchive(zipPath, 'novel')).rejects.toThrow('导出包无法解析：字符串错误码')
  })

  it('清单分多块到达：合并后仍可解析，内容条目照常收集', async () => {
    const zipPath = await makeZip()
    const manifestJson = JSON.stringify({
      app: C().transfer.manifestApp, kind: 'novel', formatVersion: C().transfer.formatVersion,
      exportedAt: '', appVersion: '0.1.0', novel: { name: '脚本包', createdAt: null },
    })
    const bytes = strToU8(manifestJson)
    const half = Math.floor(bytes.length / 2)
    ctl.unzipScript = (pass, name, api) => {
      if (pass === 1 && name === manifestName()) {
        api.emit(null, bytes.slice(0, half), false)
        api.emit(null, bytes.slice(half), true)
      } else {
        api.realStart()
      }
    }
    const result = await readArchive(zipPath, 'novel')
    expect(result.manifest.novel?.name).toBe('脚本包')
    expect(strFromU8(result.entries.get('novel/a.txt')!)).toBe('内容甲')
  })

  it('第一遍 push 同步抛错：归一「导出包无法解析」', async () => {
    const zipPath = await makeZip()
    ctl.unzipScript = (pass, _name, api) => {
      if (pass === 1) throw new Error('一遍崩溃')
      api.realStart()
    }
    await expect(readArchive(zipPath, 'novel')).rejects.toThrow('导出包无法解析：一遍崩溃')
  })

  it('第二遍 push 同步抛错：同样归一「导出包无法解析」', async () => {
    const zipPath = await makeZip()
    ctl.unzipScript = (pass, _name, api) => {
      if (pass === 2) throw new Error('二遍崩溃')
      api.realStart()
    }
    await expect(readArchive(zipPath, 'novel')).rejects.toThrow('导出包无法解析：二遍崩溃')
  })

  it('第二遍内容条目 inflate 报 Error：guardError 原样上抛', async () => {
    const zipPath = await makeZip()
    ctl.unzipScript = (pass, name, api) => {
      if (pass === 2 && name === 'novel/a.txt') api.emit(new Error('内容解压故障'), new Uint8Array(0), false)
      else api.realStart()
    }
    await expect(readArchive(zipPath, 'novel')).rejects.toThrow('内容解压故障')
  })

  it('第二遍内容条目 inflate 报字符串错误码：包装后上抛', async () => {
    const zipPath = await makeZip()
    ctl.unzipScript = (pass, name, api) => {
      if (pass === 2 && name === 'novel/a.txt') api.emit('串错误', new Uint8Array(0), false)
      else api.realStart()
    }
    await expect(readArchive(zipPath, 'novel')).rejects.toThrow('串错误')
  })

  it('guardError 已置位时后续 ondata 错误不覆盖首个错误', async () => {
    const zipPath = await makeZip()
    ctl.unzipScript = (pass, name, api) => {
      if (pass === 2 && name === 'novel/a.txt') {
        api.emit(new Error('首个错误'), new Uint8Array(0), false)
        api.emit(new Error('后续错误'), new Uint8Array(0), false)
      } else {
        api.realStart()
      }
    }
    await expect(readArchive(zipPath, 'novel')).rejects.toThrow('首个错误')
  })

  it('流式包（originalSize 缺省）走解压侧累计：超过 maxTotalUncompressedBytes 拒绝', async () => {
    const zipPath = await makeZip()
    setAppConstants({ ...originalConstants, transfer: { ...originalConstants.transfer, maxTotalUncompressedBytes: 10 } })
    ctl.stubOriginalSize = true
    ctl.unzipScript = (pass, name, api) => {
      if (pass === 2 && name === 'novel/a.txt') {
        // 三块各 6 字节：第一块通过（非 final 不入账），第二块累计超限置 guardError，第三块不覆盖
        api.emit(null, new Uint8Array(6), false)
        api.emit(null, new Uint8Array(6), false)
        api.emit(null, new Uint8Array(6), true)
      } else {
        api.realStart()
      }
    }
    await expect(readArchive(zipPath, 'novel')).rejects.toThrow('导出包解压后体积超过上限')
  })

  it('originalSize 缺省且体积合规：条目按解压实际字节正常收集', async () => {
    const zipPath = await makeZip()
    ctl.stubOriginalSize = true
    ctl.unzipScript = (pass, name, api) => {
      if (pass === 2 && name === 'novel/a.txt') api.emit(null, strToU8('流式内容'), true)
      else api.realStart()
    }
    const result = await readArchive(zipPath, 'novel')
    expect(strFromU8(result.entries.get('novel/a.txt')!)).toBe('流式内容')
  })
})

describe('walkCollect 目录遍历防御分支（合成 Dirent）', () => {
  /** 合成 Dirent：仅实现 walkCollect 消费的四个成员 */
  const dirent = (name: string, kind: 'file' | 'dir' | 'link' | 'other') => ({
    name,
    isFile: () => kind === 'file',
    isDirectory: () => kind === 'dir',
    isSymbolicLink: () => kind === 'link',
  })

  it('排除目录整体跳过、目录消失竞态留痕续跑、符号链接与非常规条目不参与导出', async () => {
    // 排除规则临时指向 'x/y'：入口名 'x\\y'（Windows join 归一后 relDir='x/y'）驱动目录级排除分支
    setAppConstants({ ...originalConstants, transfer: { ...originalConstants.transfer, novelExcludeRelative: ['x/y'] } })
    const novelPath = join(root, '小说')
    await mkdir(join(novelPath, '正文'), { recursive: true })
    await writeFile(join(novelPath, '正文', 'a.txt'), '内容甲', 'utf-8')

    ctl.readdirScript = (dir) => {
      if (dir === novelPath) {
        return {
          entries: [
            dirent('正文', 'dir'),
            dirent('x\\y', 'dir'),        // 弹栈时 relDir 归一为 'x/y' → 命中排除，整体跳过
            dirent('消失', 'dir'),        // readdir 抛 ENOENT → 留痕跳过不中断
            dirent('lnk.md', 'link'),     // 符号链接 → 跳过留痕
            dirent('pipe', 'other'),      // 非常规文件（管道等）→ 跳过
            dirent(`${C().paths.atomicWriteTmpPrefix}半截.json`, 'file'), // 原子写临时文件 → 跳过
          ],
        }
      }
      if (dir === join(novelPath, '消失')) {
        return { error: Object.assign(new Error('目录已消失'), { code: 'ENOENT' }) }
      }
      return undefined // 其余（正文）透传真实 readdir
    }

    const zipPath = join(root, 'walk.zip')
    const result = await exportNovelArchive(novelPath, zipPath, { name: '小说', createdAt: null }, '0.1.0')
    // 清单 + 正文/a.txt：其余合成条目全部被防御分支拦下
    expect(result.fileCount).toBe(2)
    const { entries } = await readArchive(zipPath, 'novel')
    expect([...entries.keys()]).toEqual(['novel/正文/a.txt'])
    expect(strFromU8(entries.get('novel/正文/a.txt')!)).toBe('内容甲')
  })
})
