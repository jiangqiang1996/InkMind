import { describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  REQUIRED_UNPACKED_FILES,
  findAsarEntry,
  findBuiltAppDirs,
  parseAsarHeader,
  platformOfAppDir,
  readAsarHeaderFile,
  verifyAppDir,
} from '../../../scripts/pack/verify-unpack.mjs'
import { archOfAppDir, selectNativeVariants } from '../../../scripts/pack/native-variants.mjs'

const LOCK = JSON.parse(readFileSync(join(process.cwd(), 'package-lock.json'), 'utf8')) as { packages: Record<string, unknown> }
const WIN_X64_VARIANTS = selectNativeVariants(LOCK, 'win', 'x64')

function buildAsarHeader(header: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(header), 'utf8')
  const head = Buffer.alloc(16)
  head.writeUInt32LE(4, 0)
  head.writeUInt32LE(json.length + 8, 4)
  head.writeUInt32LE(json.length + 4, 8)
  head.writeUInt32LE(json.length, 12)
  return Buffer.concat([head, json])
}

const PTC_ENTRY = REQUIRED_UNPACKED_FILES[0].entry

interface AsarTreeNode {
  files?: Record<string, AsarTreeNode>
  size?: number
  unpacked?: boolean
}

function ensureNode(root: AsarTreeNode, segments: string[]): AsarTreeNode {
  let node = root
  for (const segment of segments) {
    node.files ??= {}
    node.files[segment] ??= { files: {} }
    node = node.files[segment]!
  }
  return node
}

function addFile(root: AsarTreeNode, entryPath: string, entry: { size?: number; unpacked?: boolean } = {}): void {
  const segments = entryPath.split('/')
  const parent = ensureNode(root, segments.slice(0, -1))
  parent.files ??= {}
  parent.files[segments.at(-1)!] = { size: 1024, ...entry }
}

function nativeFileFor(variantName: string): string {
  // 各变体包放一个原生载荷文件；真实扩展名覆盖 .node/.dll/.dylib/.so
  return variantName.includes('sharp-libvips')
    ? 'lib/native.dll'
    : variantName.includes('sharp-win32')
      ? 'lib/native.node'
      : 'prebuilt/native.node'
}

function headerWith(
  unpacked: boolean,
  options: { variants?: boolean; omitNativeIn?: string; omitPackage?: string; extraVariant?: string } = {},
): unknown {
  const root: AsarTreeNode = {}
  addFile(root, PTC_ENTRY, unpacked ? { unpacked: true } : {})
  if (options.variants !== false) {
    for (const variant of WIN_X64_VARIANTS) {
      if (variant.name === options.omitPackage) continue
      if (variant.name === options.omitNativeIn) {
        addFile(root, `node_modules/${variant.name}/package.json`)
        continue
      }
      addFile(root, `node_modules/${variant.name}/${nativeFileFor(variant.name)}`)
    }
  }
  if (options.extraVariant) addFile(root, `node_modules/${options.extraVariant}/lib/native.node`)
  return root
}

function makeAppDir(unpacked: boolean, withUnpackedFile: boolean, options: Parameters<typeof headerWith>[1] = {}): string {
  const base = mkdtempSync(join(tmpdir(), 'inkmind-unpack-'))
  const dir = join(base, 'win-unpacked')
  mkdirSync(join(dir, 'resources'), { recursive: true })
  writeFileSync(join(dir, 'resources', 'app.asar'), buildAsarHeader(headerWith(unpacked, options)))
  const unpackedDir = join(dir, 'resources', 'app.asar.unpacked', ...PTC_ENTRY.split('/').slice(0, -1))
  mkdirSync(unpackedDir, { recursive: true })
  if (withUnpackedFile) writeFileSync(join(unpackedDir, PTC_ENTRY.split('/').at(-1)!), 'x')
  return dir
}

function cleanupAppDir(dir: string): void {
  rmSync(join(dir, '..'), { recursive: true, force: true })
}

describe('打包产物解包校验（verify-unpack）', () => {
  it('asar 头解析：合法头可解析，非法输入返回 null', () => {
    expect(parseAsarHeader(buildAsarHeader({ files: {} }))).not.toBeNull()
    expect(parseAsarHeader(Buffer.alloc(4))).toBeNull()
    expect(parseAsarHeader(Buffer.from('not-a-pickle'))).toBeNull()
  })

  it('asar 头文件读取：只读头即可解析；截断/缺文件返回 null', () => {
    const dir = mkdtempSync(join(tmpdir(), 'inkmind-asar-header-'))
    try {
      const valid = join(dir, 'valid.asar')
      writeFileSync(valid, buildAsarHeader(headerWith(true)))
      expect((readAsarHeaderFile(valid) as { files?: unknown }).files).toBeTruthy()
      const truncated = join(dir, 'truncated.asar')
      writeFileSync(truncated, Buffer.alloc(8))
      expect(readAsarHeaderFile(truncated)).toBeNull()
      expect(readAsarHeaderFile(join(dir, 'missing.asar'))).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('asar 目录树查找：命中返回条目，未命中返回 null', () => {
    const header = parseAsarHeader(buildAsarHeader(headerWith(true))) as { files: Record<string, unknown> }
    expect(findAsarEntry(header, PTC_ENTRY)).not.toBeNull()
    expect(findAsarEntry(header, 'node_modules/@deepseek-ai/dsh-ptc-runtime-node/lib/missing.js')).toBeNull()
  })

  it('运行时入口已解包且文件真实存在 → 校验通过', () => {
    const dir = makeAppDir(true, true)
    try {
      const result = verifyAppDir(dir)
      expect(result.problems.join('；')).toBe('')
      expect(result.ok).toBe(true)
    } finally {
      cleanupAppDir(dir)
    }
  })

  it('运行时入口仍打在 asar 内 → 校验失败并给出中文原因', () => {
    const dir = makeAppDir(false, false)
    try {
      const result = verifyAppDir(dir)
      expect(result.ok).toBe(false)
      expect(result.problems.join('；')).toContain('PTC 工作进程入口未解包')
      expect(result.problems.join('；')).toContain('worker-exit')
    } finally {
      cleanupAppDir(dir)
    }
  })

  it('解包目录存在但入口文件缺失 → 校验失败并给出中文原因', () => {
    const dir = makeAppDir(true, false)
    try {
      const result = verifyAppDir(dir)
      expect(result.ok).toBe(false)
      expect(result.problems.join('；')).toContain('缺失')
    } finally {
      cleanupAppDir(dir)
    }
  })

  it('asar 头标记已解包但 app.asar.unpacked 目录整棵缺失 → 同样失败（不得判通过）', () => {
    const dir = makeAppDir(true, true)
    try {
      rmSync(join(dir, 'resources', 'app.asar.unpacked'), { recursive: true, force: true })
      const result = verifyAppDir(dir)
      expect(result.ok).toBe(false)
      expect(result.problems.join('；')).toContain('缺失')
    } finally {
      cleanupAppDir(dir)
    }
  })

  it('原生依赖变体校验：目标平台变体缺失/缺原生二进制/夹带异架构变体均失败', () => {
    const sharpPkg = WIN_X64_VARIANTS.find(v => v.name === '@img/sharp-win32-x64')!
    expect(sharpPkg).toBeTruthy()
    const missing = makeAppDir(true, true, { omitPackage: sharpPkg.name })
    try {
      const result = verifyAppDir(missing)
      expect(result.ok).toBe(false)
      expect(result.problems.join('；')).toContain(`原生依赖变体未打进产物：${sharpPkg.name}`)
    } finally {
      cleanupAppDir(missing)
    }
    const noBinary = makeAppDir(true, true, { omitNativeIn: sharpPkg.name })
    try {
      const result = verifyAppDir(noBinary)
      expect(result.ok).toBe(false)
      expect(result.problems.join('；')).toContain(`原生依赖变体缺少原生二进制：${sharpPkg.name}`)
    } finally {
      cleanupAppDir(noBinary)
    }
    const extra = makeAppDir(true, true, { extraVariant: '@img/sharp-win32-arm64' })
    try {
      const result = verifyAppDir(extra)
      expect(result.ok).toBe(false)
      expect(result.problems.join('；')).toContain('打包了非目标平台/架构的原生依赖变体：@img/sharp-win32-arm64')
    } finally {
      cleanupAppDir(extra)
    }
  })

  it('原生依赖标记 unpacked 的文件在 app.asar.unpacked 缺失 → 失败', () => {
    const dir = makeAppDir(true, true)
    try {
      // 把目标变体的一个原生文件改标 unpacked 但不落盘
      const asarPath = join(dir, 'resources', 'app.asar')
      const header = headerWith(true) as AsarTreeNode
      const variant = WIN_X64_VARIANTS[0]!
      const filePath = `node_modules/${variant.name}/${nativeFileFor(variant.name)}`
      const segments = filePath.split('/')
      let node: AsarTreeNode = header
      for (const segment of segments) node = node.files![segment]!
      node.unpacked = true
      writeFileSync(asarPath, buildAsarHeader(header))
      const result = verifyAppDir(dir)
      expect(result.ok).toBe(false)
      expect(result.problems.join('；')).toContain(`原生依赖文件未解包落地：${filePath}`)
    } finally {
      cleanupAppDir(dir)
    }
  })

  it('产物目录扫描：能认出含 app.asar 的应用目录', () => {
    const dir = makeAppDir(true, true)
    try {
      expect(findBuiltAppDirs(join(dir, '..'))).toContain(dir)
      expect(findBuiltAppDirs(join(dir, 'no-such-dir'))).toEqual([])
    } finally {
      cleanupAppDir(dir)
    }
  })

  it('平台归属：win/mac/linux 输出目录可识别，未知目录保留', () => {
    expect(platformOfAppDir('/tmp/dist/win-unpacked')).toBe('win')
    expect(platformOfAppDir('C:\\dist\\win-arm64-unpacked')).toBe('win')
    expect(platformOfAppDir('/tmp/dist/mac')).toBe('mac')
    expect(platformOfAppDir('/tmp/dist/mac-arm64/墨灵.app')).toBe('mac')
    expect(platformOfAppDir('/tmp/dist/linux-unpacked')).toBe('linux')
    expect(platformOfAppDir('/tmp/dist/custom-output')).toBeNull()
  })

  it('架构推断：win/linux/mac 输出目录 x64 与 arm64 可识别', () => {
    expect(archOfAppDir('/tmp/dist/win-unpacked')).toBe('x64')
    expect(archOfAppDir('/tmp/dist/win-arm64-unpacked')).toBe('arm64')
    expect(archOfAppDir('/tmp/dist/linux-unpacked')).toBe('x64')
    expect(archOfAppDir('/tmp/dist/linux-arm64-unpacked')).toBe('arm64')
    expect(archOfAppDir('/tmp/dist/mac/墨灵.app')).toBe('x64')
    expect(archOfAppDir('/tmp/dist/mac-arm64/墨灵.app')).toBe('arm64')
    expect(archOfAppDir('/tmp/dist/custom-output')).toBeNull()
  })

  it('按平台过滤：本次构建只校验自己的产物', () => {
    const root = mkdtempSync(join(tmpdir(), 'inkmind-unpack-filter-'))
    try {
      const winDir = join(root, 'win-unpacked')
      const macDir = join(root, 'mac', '墨灵.app')
      for (const dir of [winDir, macDir]) {
        mkdirSync(join(dir, 'resources'), { recursive: true })
        writeFileSync(join(dir, 'resources', 'app.asar'), buildAsarHeader(headerWith(true)))
      }
      expect(findBuiltAppDirs(root, ['win'])).toEqual([winDir])
      expect(findBuiltAppDirs(root, ['mac'])).toEqual([macDir])
      expect(findBuiltAppDirs(root).sort()).toEqual([winDir, macDir].sort())
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
