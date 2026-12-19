import { describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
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

function headerWith(unpacked: boolean): unknown {
  const [nodeModules, scope, pkg, lib, file] = PTC_ENTRY.split('/')
  return {
    files: {
      [nodeModules]: {
        files: {
          [scope]: {
            files: {
              [pkg]: {
                files: {
                  [lib]: { files: { [file]: { size: 1024, ...(unpacked ? { unpacked: true } : {}) } } },
                },
              },
            },
          },
        },
      },
    },
  }
}

function makeAppDir(unpacked: boolean, withUnpackedFile: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), 'inkmind-unpack-'))
  mkdirSync(join(dir, 'resources'), { recursive: true })
  writeFileSync(join(dir, 'resources', 'app.asar'), buildAsarHeader(headerWith(unpacked)))
  const unpackedDir = join(dir, 'resources', 'app.asar.unpacked', ...PTC_ENTRY.split('/').slice(0, -1))
  mkdirSync(unpackedDir, { recursive: true })
  if (withUnpackedFile) writeFileSync(join(unpackedDir, PTC_ENTRY.split('/').at(-1)!), 'x')
  return dir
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
      rmSync(dir, { recursive: true, force: true })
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
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('解包目录存在但入口文件缺失 → 校验失败并给出中文原因', () => {
    const dir = makeAppDir(true, false)
    try {
      const result = verifyAppDir(dir)
      expect(result.ok).toBe(false)
      expect(result.problems.join('；')).toContain('缺失')
    } finally {
      rmSync(dir, { recursive: true, force: true })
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
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('产物目录扫描：能认出含 app.asar 的应用目录', () => {
    const dir = makeAppDir(true, true)
    try {
      expect(findBuiltAppDirs(dir)).toContain(dir)
      expect(findBuiltAppDirs(join(dir, 'no-such-dir'))).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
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
