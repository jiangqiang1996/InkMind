// 原生依赖变体契约（scripts/pack/native-variants.mjs + electron-builder.yml 平台过滤）：
// 变体清单由 package-lock 的 optional + os/cpu/libc 声明自动推导，禁止手写名单；
// electron-builder 的平台 files 排除规则必须与选择口径一致：目标平台架构变体保留、其它全部排除。
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { minimatch } from 'minimatch'
import {
  NATIVE_BINARY_PATTERN,
  allNativeVariantNames,
  selectNativeVariants,
} from '../../../scripts/pack/native-variants.mjs'

interface BuilderPlatformConfig {
  files?: string[]
}

const APP_ROOT = process.cwd()
const LOCK = JSON.parse(readFileSync(join(APP_ROOT, 'package-lock.json'), 'utf8')) as { packages: Record<string, unknown> }
const BUILDER = parseYaml(readFileSync(join(APP_ROOT, 'electron-builder.yml'), 'utf8')) as Record<string, BuilderPlatformConfig>

const namesOf = (platform: 'win' | 'mac' | 'linux', arch: 'x64' | 'arm64') =>
  selectNativeVariants(LOCK, platform, arch).map(item => item.name).sort()

describe('原生依赖变体选择（package-lock 唯一真源）', () => {
  it('win x64 / arm64：koffi + sharp + node-addon-require-builtin；win 无 sharp-libvips 与 node-addon-system 变体', () => {
    expect(namesOf('win', 'x64')).toEqual([
      '@img/sharp-win32-x64',
      '@koromix/koffi-win32-x64',
      'node-addon-require-builtin-win32-x64-msvc',
    ])
    expect(namesOf('win', 'arm64')).toEqual([
      '@img/sharp-win32-arm64',
      '@koromix/koffi-win32-arm64',
      'node-addon-require-builtin-win32-arm64-msvc',
    ])
  })

  it('mac arm64：五族变体齐全且仅选目标架构', () => {
    expect(namesOf('mac', 'arm64')).toEqual([
      '@deepseek-ai/node-addon-system-darwin-arm64',
      '@img/sharp-darwin-arm64',
      '@img/sharp-libvips-darwin-arm64',
      '@koromix/koffi-darwin-arm64',
      'node-addon-require-builtin-darwin-arm64',
    ])
  })

  it('linux x64 / arm64：只选 glibc 变体（排除 musl / 其它 CPU）', () => {
    expect(namesOf('linux', 'x64')).toEqual([
      '@deepseek-ai/node-addon-system-linux-x64',
      '@img/sharp-libvips-linux-x64',
      '@img/sharp-linux-x64',
      '@koromix/koffi-linux-x64',
      'node-addon-require-builtin-linux-x64-gnu',
    ])
    expect(namesOf('linux', 'arm64')).toEqual([
      '@deepseek-ai/node-addon-system-linux-arm64',
      '@img/sharp-libvips-linux-arm64',
      '@img/sharp-linux-arm64',
      '@koromix/koffi-linux-arm64',
      'node-addon-require-builtin-linux-arm64-gnu',
    ])
  })

  it('所有选中变体都带 resolved 与 integrity（可下载校验）；原生二进制扩展名口径覆盖各平台', () => {
    for (const platform of ['win', 'mac', 'linux'] as const) {
      for (const arch of ['x64', 'arm64'] as const) {
        const selected = selectNativeVariants(LOCK, platform, arch)
        expect(selected.length).toBeGreaterThan(0)
        for (const item of selected) {
          expect(item.version, item.name).toBeTruthy()
          expect(item.resolved, item.name).toMatch(/^https:\/\//)
          expect(item.integrity, item.name).toMatch(/^sha512-/)
        }
      }
    }
    for (const file of ['a/node.node', 'b/lib.dylib', 'c/libvips.dll', 'd/libvips.so.42']) {
      expect(NATIVE_BINARY_PATTERN.test(file), file).toBe(true)
    }
    expect(NATIVE_BINARY_PATTERN.test('lib/readme.md')).toBe(false)
  })

  it('未知平台/架构明确报错（不静默返回空清单）', () => {
    expect(() => selectNativeVariants(LOCK, 'freebsd' as never, 'x64')).toThrow('未知平台')
    expect(() => selectNativeVariants(LOCK, 'win', 'ia32' as never)).toThrow('未知架构')
  })
})

describe('electron-builder.yml 原生变体过滤契约', () => {
  const allVariants = allNativeVariantNames(LOCK)

  for (const platform of ['win', 'mac', 'linux'] as const) {
    for (const arch of ['x64', 'arm64'] as const) {
      it(`${platform}-${arch}：仅保留目标变体，排除全部其它平台/架构副本`, () => {
        const patterns = (BUILDER[platform]?.files ?? [])
          .filter(pattern => pattern.startsWith('!node_modules/'))
          .map(pattern => pattern.slice(1).replaceAll('${arch}', arch))
        expect(patterns.length).toBeGreaterThan(0)
        const selected = new Set(selectNativeVariants(LOCK, platform, arch).map(item => item.name))
        for (const name of allVariants) {
          const relative = `node_modules/${name}/lib/native.node`
          const excluded = patterns.some(pattern => minimatch(relative, pattern, { dot: true }))
          expect(excluded, `${platform}-${arch} 变体 ${name} 排除状态错误`).toBe(!selected.has(name))
        }
        // 基础包（非变体包）不得被变体排除规则误伤
        for (const base of [
          'node_modules/sharp/package.json',
          'node_modules/koffi/package.json',
          'node_modules/node-addon-require-builtin/package.json',
          'node_modules/@deepseek-ai/node-addon-system/package.json',
        ]) {
          expect(patterns.some(pattern => minimatch(base, pattern, { dot: true })), base).toBe(false)
        }
      })
    }
  }
})
