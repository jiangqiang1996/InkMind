/**
 * transfer 导入防线补充（-extra3，与既有 transfer/transfer-extra/transfer-errors 配套）
 *
 * 覆盖点（读包两遍扫描的 fail-closed 分支，均以真实 zip 字节驱动）：
 * - 条目名守卫：Windows 保留设备名拒绝（含扩展名与目录段形态）、反斜杠归一；
 * - 清单唯一性：zip 容器允许重复条目名，第二个清单条目必须判包无效；
 * - 清单体积上限：中央目录声明值超限在解压前拒绝；流式包（无中央目录尺寸）按实际解压字节累计兜底，
 *   超限后的后续分块直接丢弃；
 * - 第二遍限额：条目数超限判定失败后，其余条目在 onfile 直接跳过（不做解压）；
 * - sanitizeFileName：保留设备名与清洗后为空一律回退调用方兜底名。
 *
 * 流式分块清单用 Unzip 包装脚本注入（真实流式包无中央目录尺寸、分块到达；fflate 对
 * 同一实例只回调一次 ondata，分块序列需脚本还原）；其余用例走真实 fflate 解压。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Zip, ZipDeflate, strToU8, zipSync } from 'fflate'
import type * as Fflate from 'fflate'
import { rmWithRetry } from '../../helpers/cleanup'
import { C, setAppConstants } from '../../../src/shared/app-config'
import { assertSafeEntryName, readArchive, sanitizeFileName } from '../../../src/main/fs/transfer'

const ctl = vi.hoisted(() => ({
  // 非 null 时：第一遍扫描（首个 Unzip 实例）的清单条目按该分块序列回调 ondata
  manifestChunks: null as string[] | null,
  unzipSeq: 0,
}))

vi.mock('fflate', async (importOriginal) => {
  const actual = await importOriginal<typeof Fflate>()

  class UnzipWrap extends (actual.Unzip as unknown as new () => Record<string, unknown>) {
    private readonly pass: number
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
      const chunks = ctl.manifestChunks
      const pass = this.pass
      this.handler = (file: unknown) => {
        const real = file as { name: string; originalSize?: number; ondata?: (err: unknown, data: Uint8Array, final?: boolean) => void; start: () => void }
        if (!chunks || pass !== 1 || real.name !== C().transfer.manifestFile) { fn(real); return }
        // 流式清单：无中央目录尺寸，数据分块到达（原始解压回调由脚本还原）
        const stub: typeof real = {
          name: real.name,
          originalSize: undefined,
          ondata: undefined,
          start: () => {
            for (const chunk of chunks) stub.ondata?.(null, strToU8(chunk), false)
          },
        }
        fn(stub)
      }
    }
  }

  return { ...actual, Unzip: UnzipWrap }
})

let root: string
const originalConstants = C()

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'inkmind-transfer-extra3-'))
  ctl.manifestChunks = null
  ctl.unzipSeq = 0
})

afterEach(async () => {
  setAppConstants(originalConstants)
  await rmWithRetry(root)
})

/** 合法小说清单（形状与 createArchive 落盘一致） */
function manifestText(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    app: C().transfer.manifestApp,
    kind: 'novel',
    formatVersion: C().transfer.formatVersion,
    exportedAt: '',
    appVersion: '0.1.0',
    novel: { name: '分块包', createdAt: null },
    ...extra,
  })
}

/** 流式写包（无中央目录尺寸：originalSize 为 undefined 的流式形态） */
async function writeStreamingZip(name: string, entries: Array<{ name: string; data: string }>): Promise<string> {
  const parts: Uint8Array[] = []
  const zip = new Zip((err, chunk) => {
    if (err) throw err
    if (chunk) parts.push(chunk)
  })
  for (const entry of entries) {
    const file = new ZipDeflate(entry.name)
    zip.add(file)
    file.push(strToU8(entry.data), true)
  }
  zip.end()
  const zipPath = join(root, name)
  await writeFile(zipPath, Buffer.concat(parts.map(part => Buffer.from(part))))
  return zipPath
}

describe('assertSafeEntryName 保留设备名守卫', () => {
  it('保留设备名条目拒绝（大小写不敏感、扩展名无关、目录段同样命中）', () => {
    const reserved = C().validation.windowsReservedNames[0]
    expect(() => assertSafeEntryName(`${reserved}.txt`)).toThrow('导出包含 Windows 保留设备名条目，已拒绝导入')
    expect(() => assertSafeEntryName(`novel/${reserved.toLowerCase()}`)).toThrow('导出包含 Windows 保留设备名条目，已拒绝导入')
    // 同名单段但非保留名：正常归一为 POSIX 分隔符后放行
    expect(assertSafeEntryName('novel\\a.txt')).toBe('novel/a.txt')
  })
})

describe('sanitizeFileName 兜底', () => {
  it('保留设备名回退兜底名；清洗后为空同样回退；普通名原样保留', () => {
    const reserved = C().validation.windowsReservedNames[0]
    expect(sanitizeFileName(`${reserved}.zip`, 'fallback-id')).toBe('fallback-id')
    expect(sanitizeFileName('   ', 'fallback-id')).toBe('fallback-id')
    expect(sanitizeFileName('书名', 'fallback-id')).toBe('书名')
  })
})

describe('readArchive 清单防线', () => {
  it('清单之后的路径遍历条目在第一遍即被拒绝（第二遍永不触及该条目）', async () => {
    const zipPath = await writeStreamingZip('traversal.zip', [
      { name: C().transfer.manifestFile, data: manifestText() },
      { name: '../escape.txt', data: '越界内容' },
      { name: 'novel/a.txt', data: '内容甲' },
    ])

    await expect(readArchive(zipPath, 'novel')).rejects.toThrow('导出包含路径遍历条目，已拒绝导入')
  })

  it('重复清单条目拒绝导入（生效清单与第二遍剔除依据必须一致）', async () => {
    const zipPath = await writeStreamingZip('dup-manifest.zip', [
      { name: C().transfer.manifestFile, data: manifestText() },
      { name: C().transfer.manifestFile, data: manifestText({ kind: 'novel' }) },
    ])
    await expect(readArchive(zipPath, 'novel')).rejects.toThrow('导出包含重复清单条目，已拒绝导入')
  })

  it('清单中央目录声明体积超限：解压前即拒绝', async () => {
    setAppConstants({ ...originalConstants, transfer: { ...originalConstants.transfer, maxManifestBytes: 1 } })
    const zipPath = join(root, 'declared-oversize.zip')
    await writeFile(zipPath, zipSync({ [C().transfer.manifestFile]: strToU8(manifestText()) }))

    await expect(readArchive(zipPath, 'novel')).rejects.toThrow('导出包清单超过大小上限，已拒绝导入')
  })

  it('流式清单无声明尺寸：按实际分块累计拦截，超限后的分块直接丢弃', async () => {
    const max = 10
    setAppConstants({ ...originalConstants, transfer: { ...originalConstants.transfer, maxManifestBytes: max } })
    // 首块未超限 → 第二块累计超限 → 第三块到达时已判定失败，直接丢弃
    ctl.manifestChunks = ['A'.repeat(max - 2), 'B'.repeat(4), 'C'.repeat(4)]
    const zipPath = await writeStreamingZip('stream-oversize.zip', [
      { name: C().transfer.manifestFile, data: manifestText() },
      { name: 'novel/a.txt', data: '内容甲' },
    ])

    await expect(readArchive(zipPath, 'novel')).rejects.toThrow('导出包清单超过大小上限，已拒绝导入')
  })
})

describe('readArchive 第二遍限额', () => {
  it('条目数超限判定后其余条目直接跳过（不再解压）', async () => {
    setAppConstants({ ...originalConstants, transfer: { ...originalConstants.transfer, maxEntries: 0 } })
    const zipPath = await writeStreamingZip('too-many-entries.zip', [
      { name: C().transfer.manifestFile, data: manifestText() },
      { name: 'novel/a.txt', data: '内容甲' },
      { name: 'novel/b.txt', data: '内容乙' },
    ])

    await expect(readArchive(zipPath, 'novel')).rejects.toThrow('导出包条目数超过上限，已拒绝导入')
  })

  it('限额内的流式包正常读入：内容条目按守卫归一后的路径键返回', async () => {
    const zipPath = await writeStreamingZip('ok.zip', [
      { name: C().transfer.manifestFile, data: manifestText() },
      { name: 'novel/a.txt', data: '内容甲' },
    ])
    const result = await readArchive(zipPath, 'novel')
    expect(result.manifest.kind).toBe('novel')
    expect([...result.entries.keys()]).toEqual(['novel/a.txt'])
    expect(Buffer.from(result.entries.get('novel/a.txt')!).toString('utf-8')).toBe('内容甲')
  })
})
