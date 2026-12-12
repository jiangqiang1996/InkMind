// 打包构建缓存契约（scripts/pack/build-cache.mjs）：
// 缓存命中只能建立在「构建输入内容 + out/ 产物内容」同时一致之上；
// 任何源文件/注入配置变化、缓存文件损坏或版本漂移都必须按未命中处理（宁重建、不复用陈旧产物）。
import { describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BUILD_CACHE_FILE,
  BUILD_CACHE_VERSION,
  hashBuildInputs,
  hashTree,
  isBuildCacheHit,
  readBuildCache,
  writeBuildCache,
} from '../../../scripts/pack/build-cache.mjs'

async function withTempDir<T>(task: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'inkmind-pack-cache-'))
  try {
    return await task(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

describe('打包构建指纹', () => {
  it('同一份输入稳定、内容或路径变化即改变指纹', async () => {
    await withTempDir(async root => {
      await mkdir(join(root, 'src'), { recursive: true })
      await writeFile(join(root, 'src', 'a.ts'), 'export const a = 1\n', 'utf8')
      await writeFile(join(root, 'src', 'b.ts'), 'export const b = 2\n', 'utf8')
      const paths = ['src']

      const first = await hashBuildInputs(root, paths)
      expect(await hashBuildInputs(root, paths)).toBe(first)

      await writeFile(join(root, 'src', 'b.ts'), 'export const b = 3\n', 'utf8')
      const changed = await hashBuildInputs(root, paths)
      expect(changed).not.toBe(first)

      await writeFile(join(root, 'src', 'b.ts'), 'export const b = 2\n', 'utf8')
      expect(await hashBuildInputs(root, paths)).toBe(first)

      await writeFile(join(root, 'src', 'c.ts'), 'export const c = 4\n', 'utf8')
      expect(await hashBuildInputs(root, paths)).not.toBe(first)
    })
  })

  it('缺失项与后来出现的文件产生不同指纹（可选输入不能漏判）', async () => {
    await withTempDir(async root => {
      const paths = ['src', '.build-config']
      const missing = await hashBuildInputs(root, paths)
      expect(await hashBuildInputs(root, paths)).toBe(missing)
      await writeFile(join(root, '.build-config'), 'FLAG=1\n', 'utf8')
      expect(await hashBuildInputs(root, paths)).not.toBe(missing)
    })
  })

  it('环境标记参与指纹（构建期环境差异必须区分缓存）', async () => {
    await withTempDir(async root => {
      await writeFile(join(root, 'package.json'), '{}\n', 'utf8')
      const normal = await hashBuildInputs(root, ['package.json'], 'release-channel:0')
      const offline = await hashBuildInputs(root, ['package.json'], 'release-channel:1')
      expect(offline).not.toBe(normal)
    })
  })

  it('目录树指纹与文件顺序无关，且能区分 out/ 产物变化', async () => {
    await withTempDir(async root => {
      await mkdir(join(root, 'out', 'assets'), { recursive: true })
      await writeFile(join(root, 'out', 'index.html'), '<html></html>', 'utf8')
      await writeFile(join(root, 'out', 'assets', 'app.js'), 'console.log(1)', 'utf8')
      const first = await hashTree(root, 'out')
      expect(await hashTree(root, 'out')).toBe(first)
      await writeFile(join(root, 'out', 'assets', 'app.js'), 'console.log(2)', 'utf8')
      expect(await hashTree(root, 'out')).not.toBe(first)
    })
  })
})

describe('构建缓存命中判定', () => {
  const fingerprint = 'a'.repeat(64)
  const out = 'b'.repeat(64)

  it('版本/构建输入/out 产物三者同时一致才命中', () => {
    expect(isBuildCacheHit({ version: BUILD_CACHE_VERSION, buildFingerprint: fingerprint, outFingerprint: out }, fingerprint, out)).toBe(true)
    expect(isBuildCacheHit({ version: BUILD_CACHE_VERSION + 1, buildFingerprint: fingerprint, outFingerprint: out }, fingerprint, out)).toBe(false)
    expect(isBuildCacheHit({ version: BUILD_CACHE_VERSION, buildFingerprint: 'c'.repeat(64), outFingerprint: out }, fingerprint, out)).toBe(false)
    expect(isBuildCacheHit({ version: BUILD_CACHE_VERSION, buildFingerprint: fingerprint, outFingerprint: 'd'.repeat(64) }, fingerprint, out)).toBe(false)
    expect(isBuildCacheHit(null, fingerprint, out)).toBe(false)
    expect(isBuildCacheHit({ version: BUILD_CACHE_VERSION, buildFingerprint: fingerprint }, fingerprint, out)).toBe(false)
  })

  it('outFingerprint 缺省 = 只预检构建输入（两段式短路：miss 路径不白算 out 全量哈希）', () => {
    // 预检通过不代表最终命中：调用方仍须补算 out 指纹做二次确认
    expect(isBuildCacheHit({ version: BUILD_CACHE_VERSION, buildFingerprint: fingerprint, outFingerprint: out }, fingerprint, undefined)).toBe(true)
    // 构建输入不匹配 / 缓存缺失 / 版本不符：预检即否
    expect(isBuildCacheHit({ version: BUILD_CACHE_VERSION, buildFingerprint: 'c'.repeat(64), outFingerprint: out }, fingerprint, undefined)).toBe(false)
    expect(isBuildCacheHit(null, fingerprint, undefined)).toBe(false)
    expect(isBuildCacheHit({ version: BUILD_CACHE_VERSION + 1, buildFingerprint: fingerprint, outFingerprint: out }, fingerprint, undefined)).toBe(false)
    // 预检通过但 out 指纹二次确认失败 → 未命中（out 已变）
    const cache = { version: BUILD_CACHE_VERSION, buildFingerprint: fingerprint, outFingerprint: out }
    expect(isBuildCacheHit(cache, fingerprint, 'd'.repeat(64))).toBe(false)
  })

  it('缓存文件往返；缺失/损坏按未命中处理', async () => {
    await withTempDir(async staging => {
      expect(await readBuildCache(staging)).toBeNull()
      const payload = { version: BUILD_CACHE_VERSION, buildFingerprint: fingerprint, outFingerprint: out }
      expect(await writeBuildCache(staging, payload)).toBe(true)
      expect(await readBuildCache(staging)).toEqual(payload)

      await writeFile(join(staging, BUILD_CACHE_FILE), '{ not json', 'utf8')
      expect(await readBuildCache(staging)).toBeNull()
    })
  })
})
